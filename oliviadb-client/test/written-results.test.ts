// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#356 and #322: what each operation of a transaction did and where, and whether the
// answer is a replay (network-api.md `TxnResult`: `results[]` with `op` and `path`, `replayed`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, type CanPut } from "../src/dsl.ts";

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
const coll = { type: shelf, path: Path.root("Shelf") } as unknown as CanPut<unknown, { id: string; count: number }>;

function db(answer: unknown) {
  const fetch: typeof globalThis.fetch = async () =>
    new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  return new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
}

test("the answer has the path of each operation and the replay flag", async () => {
  const w = await db({
    version: 5,
    replayed: true,
    results: [{ op: "insert", path: "Account/A1/Posting/7" }, { op: "update", path: "Account/A1" }, { op: "check" }],
  }).put(coll, { id: "a", count: 1 });
  assert.deepEqual(w.paths, ["Account/A1/Posting/7", "Account/A1", undefined]);
  assert.deepEqual(w.ops, ["insert", "update", "check"]);
  assert.equal(w.replayed, true);
  assert.equal(w.path, undefined);
});

test("the one operation of a write names its path, and a write without a key has no replay flag", async () => {
  const w = await db({ version: 5, results: [{ op: "insert", path: "Shelf/a" }] }).put(coll, { id: "a", count: 1 });
  assert.equal(w.path, "Shelf/a");
  assert.equal(w.replayed, undefined);
});
