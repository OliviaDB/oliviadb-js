// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#117: `insertMany` sends chunks of inserts, one transaction (`POST /v1/txn`)
// each, and tells the outcome of every node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, type CanInsert } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

const shelf = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: { count: { name: "count", conv: V.int, required: true } },
  writable: ["count"],
  children: {},
  decl: { count: { name: "count", conv: V.int, required: true } },
} as never;

function fixture(failFirstPath?: string, scopeAggregate = false) {
  const sent: { ops: { path: string }[] }[] = [];
  let live = 0;
  let peak = 0;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init?.body as string) as { ops: { path: string }[] };
    sent.push(body);
    live++;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 30));
    live--;
    if (scopeAggregate && new Set(body.ops.map((o) => o.path.split("/").slice(0, 2).join("/"))).size > 1) {
      return new Response(JSON.stringify({ type: "forbidden", title: "forbidden", status: 403, retryable: false }), {
        status: 403,
        headers: { "content-type": "application/problem+json" },
      });
    }
    if (body.ops[0].path === failFirstPath) {
      return new Response(JSON.stringify({ type: "conflict", title: "exists", status: 409, retryable: false }), {
        status: 409,
        headers: { "content-type": "application/problem+json" },
      });
    }
    return new Response(JSON.stringify({ results: body.ops.map(() => ({ op: "insert" })), version: 5 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const db = new Db(
    new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 }),
  );
  return { db, sent, peak: () => peak };
}

// The children of one record: one transaction may hold them (the default `txn scope aggregate`).
const coll = { type: shelf, path: Path.root("Shelf").key("s1").child("Item") } as unknown as CanInsert<
  unknown,
  { id: string; count: number }
>;
const roots = { type: shelf, path: Path.root("Shelf") } as unknown as CanInsert<unknown, { id: string; count: number }>;
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `k${i}`, count: i }));

test("insertMany: one transaction per chunk, an outcome for every node", async () => {
  const { db, sent } = fixture();
  const r = await db.insertMany(coll, items(25), { chunk: 10 });
  assert.deepEqual(
    sent.map((t) => t.ops.length),
    [10, 10, 5],
  );
  assert.deepEqual(sent[0].ops[3], { op: "insert", path: "Shelf/s1/Item/k3", fields: { count: 3 } });
  assert.equal(r.allInserted, true);
  assert.equal(r.inserted, 25);
});

// OliviaDB/oliviadb#269: the default `txn scope aggregate` refuses a transaction of two aggregate
// records (403, nothing applied): root inserts in chunks of 100 were all refused.
test("insertMany under txn scope aggregate: a chunk of several roots is sent by root", async () => {
  const { db, sent } = fixture(undefined, true);
  const r = await db.insertMany(roots, items(5), { chunk: 100 });
  assert.deepEqual(
    sent.map((t) => t.ops.map((o) => o.path)),
    [[0, 1, 2, 3, 4].map((i) => `Shelf/k${i}`), ...[0, 1, 2, 3, 4].map((i) => [`Shelf/k${i}`])],
  );
  assert.equal(r.allInserted, true);
  assert.equal(r.inserted, 5);
  // The later chunks of the same call are cut by root at once.
  const again = fixture(undefined, true);
  const r2 = await again.db.insertMany(roots, items(6), { chunk: 2 });
  assert.deepEqual(
    again.sent.map((t) => t.ops.length),
    [2, 1, 1, 1, 1, 1, 1],
  );
  assert.equal(r2.inserted, 6);
});

// OliviaDB/oliviadb#1122: the server limits a request body to 1 MiB (413 `body-too-large`,
// nothing applied). 20 nodes of 90 KB are 1.8 MB: halved, all are stored.
test("insertMany: a chunk above the request size limit is halved", async () => {
  const sent: number[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const n = (JSON.parse(init?.body as string) as { ops: unknown[] }).ops.length;
    sent.push(n);
    const large = n * 90_000 > 1 << 20;
    const body = large
      ? { type: "https://olivia-db.com/problems/body-too-large", title: "too large", status: 413, retryable: false }
      : { results: Array.from({ length: n }, () => ({ op: "insert" })), version: 1 };
    return new Response(JSON.stringify(body), {
      status: large ? 413 : 200,
      headers: { "content-type": large ? "application/problem+json" : "application/json" },
    });
  };
  const db = new Db(
    new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 }),
  );
  const r = await db.insertMany(coll, items(20), { chunk: 100 });
  assert.deepEqual(sent, [20, 10, 10]);
  assert.equal(r.inserted, 20);
});

test("insertMany in order: the first failed chunk stops the rest", async () => {
  const { db, sent } = fixture("Shelf/s1/Item/k10");
  const r = await db.insertMany(coll, items(25), { chunk: 10 });
  assert.equal(sent.length, 2);
  assert.equal(r.inserted, 10);
  assert.equal(r.items[10].sent, true);
  assert.ok(r.items[10].error instanceof Error);
  assert.equal(r.items[20].sent, false);
});

test("insertMany with concurrency: chunks overlap and every one is attempted", async () => {
  const { db, sent, peak } = fixture("Shelf/s1/Item/k10");
  const r = await db.insertMany(coll, items(40), { chunk: 10, concurrency: 4 });
  assert.equal(sent.length, 4);
  assert.equal(r.inserted, 30);
  assert.ok(peak() > 1);
});

test("insertMany of nothing sends nothing", async () => {
  const { db, sent } = fixture();
  assert.deepEqual((await db.insertMany(coll, [])).items, []);
  assert.equal(sent.length, 0);
});
