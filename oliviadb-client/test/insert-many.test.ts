// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#117: `insertMany` sends chunks of inserts, one transaction (`POST /v1/txn`)
// each, and tells the outcome of every node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, type CanInsert } from "../src/dsl.ts";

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

function fixture(failFirstPath?: string) {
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
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  return { db, sent, peak: () => peak };
}

const coll = { type: shelf, path: Path.root("Shelf") } as unknown as CanInsert<unknown, { id: string; count: number }>;
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `k${i}`, count: i }));

test("insertMany: one transaction per chunk, an outcome for every node", async () => {
  const { db, sent } = fixture();
  const r = await db.insertMany(coll, items(25), { chunk: 10 });
  assert.deepEqual(
    sent.map((t) => t.ops.length),
    [10, 10, 5],
  );
  assert.deepEqual(sent[0].ops[3], { op: "insert", path: "Shelf/k3", fields: { count: 3 } });
  assert.equal(r.allInserted, true);
  assert.equal(r.inserted, 25);
});

test("insertMany in order: the first failed chunk stops the rest", async () => {
  const { db, sent } = fixture("Shelf/k10");
  const r = await db.insertMany(coll, items(25), { chunk: 10 });
  assert.equal(sent.length, 2);
  assert.equal(r.inserted, 10);
  assert.equal(r.items[10].sent, true);
  assert.ok(r.items[10].error instanceof Error);
  assert.equal(r.items[20].sent, false);
});

test("insertMany with concurrency: chunks overlap and every one is attempted", async () => {
  const { db, sent, peak } = fixture("Shelf/k10");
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
