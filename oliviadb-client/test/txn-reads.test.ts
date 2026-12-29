// SPDX-License-Identifier: Apache-2.0
// Spec sdk-dsl.md 3 (`t.read`, `txnResult`) and schema.md 6.4 (`lookup: true`). The server's answers are written
// from the spec. OliviaDB/oliviadb#351, #322.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ConflictError,
  InvalidRequestError,
  NotSupportedError,
  OliviaDbClient,
  PreconditionFailedError,
  StaleRecordError,
} from "../src/index.ts";
import { Db, Path, V, type CanDelete, type CanGet } from "../src/dsl.ts";

const fields = { count: { name: "count", conv: V.int, required: true } };
const shelf = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [],
  key: {},
  twin: false,
  fields,
  decl: fields,
  writable: [],
  children: {},
};
const at = { type: shelf, path: Path.root("Shelf").key("a") } as unknown as CanGet<unknown> & CanDelete<unknown>;

// What the server lists (`GET /v1/capabilities`), as far as these tests care.
const CAPABLE = ["txn.idempotency", "txn.idempotency-lookup"];

function fixture(...txn: [number, unknown][]) {
  return fixtureOf(CAPABLE, ...txn);
}

function fixtureOf(features: string[], ...txn: [number, unknown][]) {
  const sent: Record<string, unknown>[] = [];
  let version = 6;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    let status = 200;
    let answer: unknown;
    if (u.endsWith("/v1/txn")) {
      sent.push(JSON.parse(init!.body as string) as Record<string, unknown>);
      [status, answer] = txn.shift() ?? assert.fail(`one more txn than expected: ${init!.body as string}`);
    } else if (u.endsWith("/v1/capabilities")) {
      answer = { features };
    } else {
      // Each read finds the node one version newer: somebody else keeps writing it.
      answer = {
        type: "Shelf",
        path: "Shelf/a",
        layout: "sha256:00",
        version: ++version,
        key: {},
        fields: { count: 1 },
      };
    }
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  };
  return {
    db: new Db(
      new OliviaDbClient({
        baseUrl: "http://127.0.0.1:1",
        apiKey: "k",
        fetch, // answers `/v1/capabilities` itself: no `txn.id`, so no transaction handle is added
        retries: 0,
        retryForMs: 0,
      }),
    ),
    sent,
  };
}

const problem = (type: string) => ({
  type: `https://olivia-db.com/problems/${type}`,
  retryable: type === "in-progress",
});

test("a read adds its condition, and the run that is refused is run again", async () => {
  const { db, sent } = fixture(
    [412, problem("precondition-failed")],
    [200, { version: 9, results: [{ op: "delete" }] }],
  );
  await db.txn(async (t) => {
    const { version } = await t.read(at);
    assert.equal(typeof version, "bigint");
    t.delete(at);
  });
  const ops = sent.map((b) => (b.ops as Record<string, unknown>[])[0]);
  assert.deepEqual(ops[0], { op: "unchanged", path: "Shelf/a", since: 7 });
  assert.equal(ops[1].since, 8);
});

test("the aggregate guard names its scope", async () => {
  const { db, sent } = fixture([200, { version: 9, results: [] }]);
  await db.txn((t) => t.unchangedSinceAggregate(at, 7n));
  assert.deepEqual((sent[0].ops as unknown[])[0], { op: "unchanged", path: "Shelf/a", since: 7, scope: "aggregate" });
});

test("the number of runs after a refused read is a setting", async () => {
  for (const [retries, runs] of [
    [0, 1],
    [2, 3],
  ]) {
    const refused: [number, unknown] = [412, problem("precondition-failed")];
    const { db, sent } = fixture(refused, refused, refused);
    let n = 0;
    await assert.rejects(
      db.txn(
        async (t) => {
          n++;
          await t.read(at);
        },
        { retries },
      ),
      PreconditionFailedError,
    );
    assert.deepEqual([n, sent.length], [runs, runs]);
  }
});

test("a read nobody awaited is refused and nothing is sent", async () => {
  const { db, sent } = fixture();
  await assert.rejects(
    db.txn((t) => {
      t.read(at).catch(() => {}); // not awaited
    }),
    /still running/,
  );
  assert.equal(sent.length, 0);
});

test("a version the run did not read is refused without a second run", async () => {
  // OliviaDB/oliviadb#351: it is as stale in the next run, and the function has side effects.
  const { db, sent } = fixture([412, { ...problem("precondition-failed"), reason: "changed", op_index: 0 }]);
  let runs = 0;
  await assert.rejects(
    db.txn(async (t) => {
      runs++;
      t.unchangedSince(at, 3n);
      await t.read(at);
    }),
    StaleRecordError,
  );
  assert.equal(runs, 1);
  assert.equal(sent.length, 1);
});

test("a server without the lookup is not supported whatever it answers", async () => {
  // OliviaDB/oliviadb#1193. What a 0.6.13 server (recorded from the release binary) and a 0.6.5 server
  // answer, and what each lists: no `txn.idempotency-lookup`.
  for (const detail of ['unknown member "lookup" of a transaction (it takes: ops, idempotency_key)', "ops: an array"]) {
    const old = fixtureOf(["txn.idempotency", "txn.returning"], [422, { ...problem("invalid-request"), detail }]);
    await assert.rejects(
      old.db.txnResult("k"),
      (e) => e instanceof NotSupportedError && e.message.includes("txn.idempotency-lookup"),
    );
  }
});

test("a refusal of a server with the lookup stands", async () => {
  const { db } = fixture([
    422,
    { ...problem("invalid-request"), detail: "idempotency_key: the profile keeps no result" },
  ]);
  await assert.rejects(db.txnResult("k"), (e) => e instanceof InvalidRequestError && !(e instanceof NotSupportedError));
});

test("the result of a key is asked for without writing", async () => {
  const { db, sent } = fixture(
    [200, { version: 8, results: [{ op: "delete" }], replayed: true }],
    [404, problem("not-found")],
    [409, problem("in-progress")],
  );
  assert.equal((await db.txnResult("pay-1"))?.replayed, true);
  assert.equal(await db.txnResult("pay-2"), null);
  await assert.rejects(db.txnResult("pay-3"), (e) => e instanceof ConflictError && e.retryable);
  assert.deepEqual(sent[0], { idempotency_key: "pay-1", lookup: true });
  await assert.rejects(db.txnResult(""), /1 to 255/);
});
