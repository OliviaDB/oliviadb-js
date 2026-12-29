// SPDX-License-Identifier: Apache-2.0
// `Db2.insertMany` (spec sdk-dsl.md 3.9): how the rows are cut, and a repeat under an idempotency key after the
// connection is lost behind each transaction in turn: every row is stored once.
import assert from "node:assert/strict";
import { createServer, request, type Server as HttpServer } from "node:http";
import { after, before, test } from "node:test";

import { LOAD_BYTES, cutKeyed } from "../src/batching.ts";
import { IdempotencyConflictError, OliviaDbClient } from "../src/index.ts";
import { Db2, type CanInsert, type InsertedMany, type NodeKey } from "../src/v2.ts";
import { ModelServer, skip } from "./model-server.ts";

const SCHEMA = `schema load version 1

aggregate Customer {
  key id: string(8)
  1 name: string(40)

  child Account [no: string(8)] unique {
    1 balance: int64
  }
  child Entry [seq: uint64 auto per_parent] unique {
    1 balance: int64
  }
}

profile app for service "app" {
  idempotency keep 1h
  get Customer/{id}/**
  insert Customer
  insert Customer/{id}/Account
  insert Customer/{id}/Entry
}
`;

const key = (tpath: string, wire: Record<string, unknown>) =>
  ({ tpath, wire, names: Object.keys(wire) }) as unknown as NodeKey & CanInsert;
const customer = (id: string) => key("Customer", { id });
const account = (no: string) => key("Customer/Account", { no });
const ENTRY = { tpath: "Customer/Entry", names: ["seq"] } as unknown as { tpath: string; names: string[] } & CanInsert;
const fields = (d: { balance: number }) => ({ balance: d.balance });

/** A proxy that loses the answer of the `at`-th transaction, which the server has done, and every request after. */
async function cut(url: string, at: number): Promise<{ url: string; proxy: HttpServer }> {
  let seen = 0;
  let dead = false;
  const proxy = createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (d: Buffer) => body.push(d));
    req.on("end", () => {
      if (dead) return void req.socket.destroy();
      const up = request(url + req.url, { method: req.method, headers: req.headers }, (answer) => {
        const data: Buffer[] = [];
        answer.on("data", (d: Buffer) => data.push(d));
        answer.on("end", () => {
          if (req.url === "/v1/txn" && ++seen === at) {
            dead = true;
            return void req.socket.destroy();
          }
          res.writeHead(answer.statusCode!, { "content-type": answer.headers["content-type"] ?? "" });
          res.end(Buffer.concat(data));
        });
      });
      up.end(Buffer.concat(body));
    });
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const { port } = proxy.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, proxy };
}

// No waiting for a server that is gone: the cut is for good.
const db = (url: string) => new Db2(new OliviaDbClient({ baseUrl: url, apiKey: "k-rw", retries: 0, retryForMs: 0 }));

test("the rows are cut by root, rows and bytes", () => {
  const ops = (paths: string[], size = 1) =>
    paths.map((path) => ({ op: "insert", path, fields: { v: "x".repeat(size) } }));
  assert.deepEqual(cutKeyed(ops(["C/1/A/1", "C/1/A/2", "C/1/A/3", "C/2/A/1"]), 2), [
    [0, 2],
    [2, 3],
    [3, 4],
  ]);
  // A root the server names is a record of its own.
  assert.deepEqual(cutKeyed(ops(["C/+", "C/+"]), 10), [
    [0, 1],
    [1, 2],
  ]);
  assert.equal(cutKeyed(ops(["C/1/A/1", "C/1/A/2", "C/1/A/3"], LOAD_BYTES / 2), 10).length, 3);
  assert.deepEqual(cutKeyed(ops(["C/1/A/1"], 2 * LOAD_BYTES), 10), [[0, 1]]);
});

let server: ModelServer;
before(async () => {
  if (!skip) server = await ModelServer.start(SCHEMA);
});
after(async () => server?.close());

async function stored(root: string, child: string): Promise<number> {
  const r = await fetch(`${server.url}/v1/aggregates/Customer/${root}?fetch=${child}`, {
    headers: { authorization: "Bearer k-rw" },
  });
  const node = (await r.json()) as { children?: Record<string, unknown[]> };
  return node.children?.[child]?.length ?? 0;
}

const roots = async (...ids: string[]) => {
  for (const id of ids) await db(server.url).insert({ name: "n" }, (d) => d, [customer(id)]);
};

test("a repeat stores every row once", { skip, timeout: 120_000 }, async () => {
  for (const child of ["Account", "Entry"]) {
    for (let at = 1; at <= 6; at++) {
      const ids = [0, 1, 2].map((r) => `${child[0]}${at}-${r}`);
      await roots(...ids);
      const drafts = [0, 1, 2, 3, 4].map((balance) => ({ balance }));
      const load = async (d: Db2): Promise<InsertedMany[]> => {
        const name = `${child}${at}`;
        if (child === "Entry") {
          const out: InsertedMany[] = [];
          for (const id of ids)
            out.push(
              await d.insertManyAuto(drafts, fields, ENTRY, [customer(id)], {
                chunk: 3,
                idempotencyKey: `${name}-${id}`,
              }),
            );
          return out;
        }
        const rows = ids.flatMap((id) => drafts.map((x, n) => [x, [customer(id), account(`a${n}`)]] as const));
        return [await d.insertMany(rows, fields, { chunk: 3, idempotencyKey: name })];
      };
      const { url, proxy } = await cut(server.url, at);
      const first = (await load(db(url))).flatMap((r) => r.transactions.map((p) => p.state));
      proxy.closeAllConnections();
      proxy.close();
      assert.ok(first.includes("unknown"), first.join());
      const again = await load(db(server.url));
      assert.ok(
        again.every((r) => r.allInserted),
        `${child} ${at}`,
      );
      const states = again.flatMap((r) => r.transactions.map((p) => p.state));
      assert.deepEqual(states.slice(0, at), Array(at).fill("replayed"), `${child} ${at}`);
      assert.ok(!states.includes("refused"));
      for (const id of ids) assert.equal(await stored(id, child), 5);
    }
  }
});

test("other rows under the key are a conflict; without a key the rows are split", { skip }, async () => {
  await roots("O1", "S1", "S2");
  const rows = [0, 1, 2, 3].map((n) => [{ balance: n }, [customer("O1"), account(`a${n}`)]] as const);
  const d = db(server.url);
  assert.ok((await d.insertMany(rows, fields, { chunk: 2, idempotencyKey: "other" })).allInserted);
  const more = rows.map(([x, keys]) => [{ balance: x.balance + 1 }, keys] as const);
  for (const [changed, chunk] of [
    [more, 2],
    [rows, 3],
  ] as const) {
    const answer = await d.insertMany(changed, fields, { chunk, idempotencyKey: "other" });
    assert.equal(answer.transactions[0].state, "refused");
    assert.ok(answer.transactions[0].error instanceof IdempotencyConflictError);
    assert.equal(answer.inserted, 0);
  }
  assert.equal(await stored("O1", "Account"), 4);
  const two = await d.insertMany(
    ["S1", "S2"].map((id) => [{ balance: 1 }, [customer(id), account("a")]] as const),
    fields,
  );
  assert.deepEqual(
    two.transactions.map((p) => [p.first, p.last, p.state]),
    [
      [0, 0, "committed"],
      [1, 1, "committed"],
    ],
  );
  await assert.rejects(d.insertMany([rows[0]], fields, { idempotencyKey: "k".repeat(254) }), RangeError);
});

test("a transaction too large stops a keyed load and says how to go on", { skip }, async () => {
  const small = await ModelServer.start(SCHEMA, "app", { txn_limits: { max_bytes: 4000 } });
  try {
    const d = db(small.url);
    await d.insert({ name: "n" }, (x) => x, [customer("B1")]);
    const rows = Array.from({ length: 400 }, (_, n) => [{ balance: n }, [customer("B1"), account(`a${n}`)]] as const);
    const answer = await d.insertMany(rows, fields, { chunk: 1000, idempotencyKey: "big" });
    assert.deepEqual([answer.inserted, answer.transactions.map((p) => p.state)], [0, ["refused"]]);
    assert.match(answer.advice ?? "", /0 rows are committed.*a chunk under 400/);
    assert.ok((await d.insertMany(rows, fields, { chunk: 1000 })).allInserted);
  } finally {
    await small.close();
  }
});
