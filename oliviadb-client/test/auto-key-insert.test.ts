// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#560: a type whose last key part is `auto per_parent` is inserted at `.../+`
// and the new node does not carry that part (spec/schema.md 4.11; docs/network-api.md, "Writes":
// the path of an insert ends with `+`, the answer's path has the value).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, type CanInsert } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

const posting = {
  type: "Account/Posting",
  layout: "sha256:00",
  numbered: [],
  key: { seq: { name: "seq", conv: V.int, required: true } },
  twin: false,
  fields: { amount: { name: "amount", conv: V.int, required: true } },
  writable: ["amount"],
  children: {},
  decl: { amount: { name: "amount", conv: V.int, required: true } },
  autoKey: true,
} as never;

test("an insert goes to + and sends no key value", async () => {
  const sent: { url: string; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    return new Response(JSON.stringify({ version: 5, path: "Account/A1/Posting/7" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const db = new Db(
    new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 }),
  );
  const coll = {
    type: posting,
    path: Path.root("Account").key("A1").child("Posting"),
  } as unknown as CanInsert<unknown, { amount: number }>;
  const w = await db.insert(coll, { amount: 3 });
  assert.equal(sent[0].url.endsWith("/Account/A1/Posting/+"), true, sent[0].url);
  assert.deepEqual(sent[0].body, { fields: { amount: 3 } });
  assert.equal(w.path, "Account/A1/Posting/7");
});
