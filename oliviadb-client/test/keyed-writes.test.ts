// SPDX-License-Identifier: Apache-2.0
// Spec schema.md 6.4: the key of a one-node write is the header `Idempotency-Key`, and a write under a key
// that got no answer may be sent again. OliviaDB/oliviadb#322. The server's answers are written from the spec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, type CanDelete } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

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
const at = { type: shelf, path: Path.root("Shelf").key("a") } as unknown as CanDelete<unknown>;

function fixture(...answers: [number, unknown][]) {
  const sent: { method: string; key: string | null }[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    sent.push({ method: init!.method!, key: new Headers(init!.headers).get("idempotency-key") });
    const [status, answer] = answers.shift() ?? assert.fail("one more request than expected");
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  };
  const client = new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 });
  return { db: new Db(client), sent };
}

const DONE: [number, unknown] = [200, { version: 9, deleted: 1, replayed: true }];
const UNKNOWN: [number, unknown] = [504, { type: "https://olivia-db.com/problems/outcome-unknown" }];

test("a keyed write is sent again under its key after an unknown outcome", async () => {
  const { db, sent } = fixture(UNKNOWN, DONE);
  assert.equal((await db.delete(at, { idempotencyKey: "del-1" })).replayed, true);
  assert.deepEqual(sent, [
    { method: "DELETE", key: "del-1" },
    { method: "DELETE", key: "del-1" },
  ]);
});

test("a write without a key sends none; a key that cannot be a header is refused", async () => {
  const { db, sent } = fixture([200, { version: 9 }]);
  await db.delete(at);
  await assert.rejects(db.delete(at, { idempotencyKey: "" }), /1 to 255/);
  await assert.rejects(db.delete(at, { idempotencyKey: "Ω" }), /ASCII/);
  assert.deepEqual(sent, [{ method: "DELETE", key: null }]);
});
