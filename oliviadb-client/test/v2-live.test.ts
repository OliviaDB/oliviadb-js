// SPDX-License-Identifier: Apache-2.0
// The version 2 handle against a server this test starts (OLIVIADB_SERVER_BIN); skipped without it. Every SDK runs
// the same scenarios against the same schema (test/fixtures/v2.olv). Expected answers are those of spec
// native-protocol.md 4.10 and 4.11.
import type { OliviaDbError } from "../src/index.ts";
import { InvalidRequestError } from "../src/index.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConditionFailedError, IdempotencyConflictError, OliviaDbClient, StaleRecordError } from "../src/index.ts";
import {
  CollPath,
  Db,
  Path,
  SumField,
  V,
  month,
  type CanDelete,
  type CanList,
  type CanWatch,
  type Group,
  type WatchStream,
} from "../src/dsl.ts";
import { NativeClient, ReconnectingNativeClient } from "../src/native.ts";
import { Db2, W, idempotencyKey, type Condition, type NodeKey } from "../src/v2.ts";
import type { CanDelete as Deletes, CanInsert, CanUpdate } from "../src/v2.ts";

const bin = process.env.OLIVIADB_SERVER_BIN;
const skip = bin ? false : "OLIVIADB_SERVER_BIN is not set";

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });
const listens = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const c = createConnection(port, "127.0.0.1", () => {
      c.destroy();
      done(true);
    }).on("error", () => done(false));
  });

interface Server {
  port: number;
  nativePort: number;
  restart(): Promise<void>;
}

async function withDb(f: (db: Db2, client: OliviaDbClient, server: Server) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "oliviadb-v2-live-"));
  copyFileSync(new URL("fixtures/v2.olv", import.meta.url), path.join(dir, "v2.olv"));
  const port = await freePort();
  const nativePort = await freePort();
  writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({
      listen: `127.0.0.1:${port}`,
      native_listen: `127.0.0.1:${nativePort}`,
      // A stream paused for half a second is ended (`stream-paused`), so a scenario meets it.
      native_limits: { credit_timeout_ms: 500 },
      dir: "data",
      schema: "v2.olv",
      api_keys: [
        // SHA-256 of "sdk-key"
        {
          sha256: "cc677751b8441e282621773a9be4622b11cd5bcffce54caabdd19f60e07d556c",
          tenant: "sdk",
          principal: "sdk-agent",
          scopes: ["read", "write"],
        },
      ],
    }),
  );
  let server: ReturnType<typeof spawn> | undefined;
  const stop = async () => {
    if (!server) return;
    const gone = new Promise((r) => server!.once("exit", r));
    server.kill("SIGKILL");
    await gone;
    server = undefined;
  };
  const start = async () => {
    server = spawn(bin!, ["--config", "config.json"], { cwd: dir, stdio: "ignore" });
    const t0 = Date.now();
    while (!(await listens(port))) {
      assert.ok(Date.now() - t0 < 60_000, "the server did not listen");
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const client = new OliviaDbClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "sdk-key" });
  try {
    await start();
    await f(new Db2(client), client, {
      port,
      nativePort,
      restart: async () => {
        await stop();
        await start();
      },
    });
  } finally {
    client.close();
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

type ShelfKey = NodeKey & CanInsert & CanUpdate & Deletes;
const shelf = (id: string): ShelfKey => ({ tpath: "Shelf", wire: { id: W.string.encode(id) } }) as unknown as ShelfKey;
type Draft = { label?: string; count?: number; opened?: string };
const fields = (d: Draft): Record<string, unknown> => ({ ...d });
const node = {
  fromWire(n: unknown): [string, number] {
    const f = (n as { fields: { label: string; count: number } }).fields;
    return [f.label, Number(f.count)];
  },
};

const mark = (id: string): NodeKey & CanInsert =>
  ({ tpath: "Shelf/Mark", wire: { id: W.string.encode(id) } }) as unknown as NodeKey & CanInsert;

// Spec sdk-dsl.md 3: a child added after `read` does not refuse the commit; `unchangedSinceAggregate` does.
test("read guards the node and not what is under it", { skip }, () =>
  withDb(async (db) => {
    const k = shelf("s9");
    await db.insert({ label: "a", count: 1 }, fields, [k]);
    const under = (id: string) => db.insert({ label: "m" }, fields, [k, mark(id)]);

    await db.transaction(async (t) => {
      await t.read(node, k);
      await under("m1");
    });

    await assert.rejects(
      db.transaction(async (t) => {
        const v = await t.peek(node, k);
        t.unchangedSinceAggregate([k], v.version);
        await under("m2");
      }),
      StaleRecordError,
    );
  }),
);

// Scenario "conditions" (OliviaDB/oliviadb#321).
test("a refused condition is the condition that was given", { skip }, () =>
  withDb(async (db) => {
    const k = shelf("s1");
    const first = (await db.insert({ label: "a", count: 1 }, fields, [k])).written.version;

    const open: Condition = { name: "open", cond: { label: "zzz" } };
    const other: Condition = { name: "other", cond: { label: "a" } };
    let e = await db.update({ count: 2 }, fields, [k], { where: [other, open] }).catch((x: unknown) => x);
    assert.ok(e instanceof ConditionFailedError);
    assert.ok(e.failed(open) && !e.failed(other));
    assert.deepEqual([e.conditionName, e.phase], ["open", "where"]);

    // a condition with no name is found the same way; `after` is checked on the written values
    const small: Condition = { cond: { count: { le: 5 } } };
    e = await db.update({ count: 9 }, fields, [k], { after: [small] }).catch((x: unknown) => x);
    assert.ok(e instanceof ConditionFailedError && e.failed(small));
    assert.equal(e.phase, "after");
    assert.deepEqual(await db.get(node, k), ["a", 1], "a refused write changes nothing");

    // ifVersion: the node changed since `first`
    await db.update({ count: 2 }, fields, [k]);
    e = await db.update({ count: 3 }, fields, [k], { ifVersion: first }).catch((x: unknown) => x);
    assert.ok(e instanceof StaleRecordError, String(e));
  }),
);

// Scenario "keys" (OliviaDB/oliviadb#322).
test("a repeated key answers the stored result", { skip }, () =>
  withDb(async (db) => {
    const Op = { Post: "POST" } as const;
    const key = idempotencyKey(Op.Post, "r1");
    assert.equal(key, "post:r1");
    const send = (label: string) =>
      db.insert({ label, count: 1 }, fields, [shelf("s2")], { idempotencyKey: key }).then((r) => r.written);
    const a = await send("a");
    assert.equal(a.replayed, false);
    const b = await send("a");
    assert.deepEqual([b.replayed, b.version.toString()], [true, a.version.toString()]);
    await assert.rejects(send("b"), IdempotencyConflictError);
  }),
);

// Scenario "as_of" (OliviaDB/oliviadb#325; spec native-protocol.md 4.10).
test("a delete of one node under a key is applied once, over HTTP and the native protocol", { skip }, () =>
  withDb(async (_db, client, server) => {
    const native = await NativeClient.connectTcp("127.0.0.1", server.nativePort, "token", "sdk-key");
    const shelf = {
      type: "Shelf",
      layout: "sha256:00",
      numbered: [],
      key: {},
      twin: false,
      fields: {},
      decl: {},
      writable: [],
      children: {},
    };
    for (const [id, db] of [
      ["k1", new Db(client)],
      ["k2", new Db(native)],
    ] as const) {
      await client.request("POST", "/v1/txn", {
        ops: [{ op: "insert", path: `Shelf/${id}`, fields: { label: "x", count: 1 } }],
      });
      const at = { type: shelf, path: Path.root("Shelf").key(id) } as unknown as CanDelete<unknown>;
      const first = await db.delete(at, { idempotencyKey: `del-${id}` });
      assert.equal(first.replayed, false, id);
      const again = await db.delete(at, { idempotencyKey: `del-${id}` });
      assert.deepEqual([again.replayed, again.version], [true, first.version], id);
    }
    native.close();
  }),
);

test("a read as of a version or a moment shows the state then", { skip }, () =>
  withDb(async (db) => {
    const k = shelf("s3");
    const v1 = (await db.insert({ label: "a", count: 1 }, fields, [k])).written.version;
    // a moment after the first commit and before the second: the server's clock is this machine's
    await new Promise((r) => setTimeout(r, 20));
    const between = new Date();
    await new Promise((r) => setTimeout(r, 20));
    await db.update({ count: 2 }, fields, [k]);
    assert.equal((await db.getAsOf(node, v1, k))[1], 1);
    assert.equal((await db.getAsOf(node, between, k))[1], 1);
    assert.equal((await db.getAsOf(node, new Date(), k))[1], 2, "as of now: the newest");
    assert.equal((await db.get(node, k))[1], 2);
  }),
);

// Scenario "group_by" (OliviaDB/oliviadb#324; spec native-protocol.md 4.6 and 4.7).
test("a listing is grouped by fields and dates in one walk", { skip }, () =>
  withDb(async (v2, client) => {
    const rows = [
      ["g1", "a", 1, "2026-01-10"],
      ["g2", "a", 2, "2026-01-20"],
      ["g3", "b", 4, "2026-02-01"],
      ["g4", "b", 8, "2026-03-01"],
    ] as const;
    for (const [id, label, count, opened] of rows) await v2.insert({ label, count, opened }, fields, [shelf(id)]);

    const count = new SumField<unknown, number, bigint>("count", V.int, "int");
    const opened = { name: "opened", conv: V.str };
    const def = (name: string, conv: unknown) => ({ name, conv, required: false });
    const all = { label: def("label", V.str), count: def("count", V.int), opened: def("opened", V.str) };
    const model = {
      type: "Shelf",
      layout: "sha256:00",
      numbered: [],
      key: { id: { name: "id", conv: V.str, required: true } },
      twin: false,
      fields: all,
      writable: [],
      children: {},
      decl: all,
    } as never;
    const coll = new CollPath(Path.root("Shelf"), model) as unknown as CanList<unknown>;
    const db = new Db(client);
    const show = (g: Group<bigint>[], key: string) => g.map((x) => [x.key[key], x.count, x.sum]);

    const byLabel = [
      ["a", 2n, 3n],
      ["b", 2n, 12n],
    ];
    assert.deepEqual(show(await db.groupBy(coll, ["label"], { sum: count }), "label"), byLabel);
    // a page of one node: the groups of the pages are merged
    assert.deepEqual(show(await db.groupBy(coll, ["label"], { sum: count, limit: 1 }), "label"), byLabel);
    assert.deepEqual(show(await db.groupBy(coll, [month(opened)], { sum: count }), "month(opened)"), [
      ["2026-01-01", 2n, 3n],
      ["2026-02-01", 1n, 4n],
      ["2026-03-01", 1n, 8n],
    ]);
    // two comparisons of one field are a range: 2 <= count < 8
    const range = await db.groupBy(coll, ["label"], { sum: count, where: { count: { ge: 2, lt: 8 } } as never });
    assert.deepEqual(show(range, "label"), [
      ["a", 1n, 2n],
      ["b", 1n, 4n],
    ]);
  }),
);

// Scenario "chars" (OliviaDB/oliviadb#647; spec schema.md 4.17): the server takes and refuses the texts that
// `checkLimit` takes and refuses (test/v2-db.test.ts).
test("the server counts a chars limit in code points", { skip }, () =>
  withDb(async (db) => {
    const [smile, e, thumb] = ["\u{1F600}", "e\u0301", "\u{1F44D}\u{1F3FD}"];
    const nick = (n: { nick: string }): Record<string, unknown> => ({ label: "l", count: 1, ...n });
    for (const [i, ok] of [smile.repeat(4), e + e, thumb + thumb, "abcd"].entries())
      await db.insert({ nick: ok }, nick, [shelf(`n${i}`)]);
    for (const bad of [smile.repeat(5), e + e + "e", "abcde"]) {
      const x = await db.insert({ nick: bad }, nick, [shelf("no")]).catch((y: unknown) => y);
      assert.ok(x instanceof InvalidRequestError && x.problem.field === "nick", String(x));
    }
  }),
);

// Scenario "reads": batch get, lookup, text search, vector search and the single writes (spec native-protocol.md 4,
// 4.1; the operations of the network API the handle serves).
test("the handle reads by batch, index and search and writes one node", { skip }, () =>
  withDb(async (db) => {
    const rows = [
      ["r1", "red apple", 1],
      ["r2", "green pear", 2],
      ["r3", "red pear", 3],
    ] as const;
    for (const [id, label, count] of rows) await db.insert({ label, count }, fields, [shelf(id)]);
    await db.update({ count: 9 }, fields, [shelf("r1")]);
    const label = { fromWire: (n: unknown) => (n as { fields: { label: string } }).fields.label };

    const batch = await db.getMany(node, [[shelf("r1")], [shelf("none")], [shelf("r2")]]);
    assert.deepEqual(batch.items[0].value, ["red apple", 9]);
    assert.equal(batch.items[1].error?.status, 404);
    assert.equal(batch.items[2].path, "Shelf/r2");

    const hits = await db.lookup(label, "shelf_by_label", ["red pear"]);
    assert.deepEqual(
      hits.map((h) => [h.path, h.root]),
      [["Shelf/r3", "red pear"]],
    );

    const found = await db.search(label, "Shelf", "apple", { limit: 5 });
    assert.deepEqual(
      found.map((h) => h.value),
      ["red apple"],
    );

    // a vector index follows the writes: ask until it has applied them
    let nearest: { value: string }[] = [];
    for (let i = 0; i < 200 && nearest.length === 0; i++) {
      await new Promise((done) => setTimeout(done, 50));
      nearest = await db.vectorSearch(label, "shelf_text", "green pear", { limit: 1 }).catch(() => []);
    }
    assert.equal(nearest[0]?.value, "green pear");

    await db.delete([shelf("r1")]);
    await assert.rejects(db.get(node, shelf("r1")), (x: unknown) => (x as OliviaDbError).status === 404);
  }),
);

// ---- change streams (spec sdk-dsl.md 8; OliviaDB/oliviadb#333, #354). Every SDK runs these. ----

const shelfFields = {
  label: { name: "label", conv: V.str, required: true },
  count: { name: "count", conv: V.int, required: true },
};
const shelves = {
  path: Path.root("Shelf"),
  watchTypes: () => ({
    Shelf: [
      "shelf",
      {
        type: "Shelf",
        layout: "sha256:00",
        numbered: [
          [1, "label", "string(40)"],
          [2, "count", "int32"],
        ],
        key: {},
        twin: false,
        fields: shelfFields,
        children: {},
      },
    ],
  }),
} as unknown as CanWatch<unknown>;
const paths = (a: number, b: number): string[] =>
  Array.from({ length: b - a }, (_, i) => `Shelf/c${String(a + i).padStart(3, "0")}`);

async function take(stream: WatchStream<unknown>, n: number, pauseMs = 0): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
    const r = await stream.next();
    assert.ok(!r.done, "the stream ended");
    out.push(r.value.path);
  }
  return out;
}

async function scenario(db: Db2, stream: Db2, server: Server): Promise<void> {
  const put = async (i: number) => {
    await db.insert({ label: "x", count: i }, fields, [shelf(`c${String(i).padStart(3, "0")}`)]);
  };
  const open = (from: string) => stream.changes(shelves, { from, buffer: 4, pollMs: 20 });
  // A write made after the call resolved is on the stream; a slow reader gets each once, in order.
  let s = await open("now");
  for (let i = 0; i < 30; i++) await put(i);
  assert.deepEqual(await take(s, 10, 3), paths(0, 10));
  const at = s.position!;
  await s.close();
  s = await open(at);
  assert.deepEqual(await take(s, 20), paths(10, 30));
  // Longer than credit_timeout_ms (500 ms) without reading: resumed by the SDK.
  for (let i = 30; i < 40; i++) await put(i);
  assert.deepEqual(await take(s, 1), paths(30, 31));
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(await take(s, 9), paths(31, 40));
  // The server is restarted under the stream.
  await server.restart();
  for (let i = 40; i < 45; i++) await put(i);
  assert.deepEqual(await take(s, 5), paths(40, 45));
  await s.close();
  // More opened and closed than a principal may hold open (8).
  for (let i = 0; i < 20; i++) await (await open("now")).close();
  // `close` and the signal end a `next` that waits.
  const waiting = await stream.changes(shelves, { pollMs: 30_000 });
  const pending = waiting.next();
  setTimeout(() => void waiting.close(), 100);
  assert.equal((await pending).done, true);
  const ac = new AbortController();
  const aborted = await stream.changes(shelves, { pollMs: 30_000, signal: ac.signal });
  const rejected = assert.rejects(aborted.next(), /enough/);
  setTimeout(() => ac.abort(new Error("enough")), 100);
  await rejected;
}

test("a change stream over HTTP loses nothing whatever the pace of its reader", { skip }, async () => {
  await withDb(async (db, client, server) => {
    await scenario(db, new Db2(client), server);
  });
});

test("a change stream over the native protocol loses nothing whatever the pace of its reader", { skip }, async () => {
  await withDb(async (db, _client, server) => {
    const native = ReconnectingNativeClient.tcp([`127.0.0.1:${server.nativePort}`], "token", "sdk-key");
    try {
      await scenario(db, new Db2(native), server);
    } finally {
      native.close();
    }
  });
});
