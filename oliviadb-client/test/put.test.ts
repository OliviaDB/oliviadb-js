// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#115: `put` is the `put` op of `POST /v1/txn` (docs/network-api.md, "Writes":
// an update when the node exists, an insert when not). The answer's `results[i].op` says which
// it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, type CanPut } from "../src/dsl.ts";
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

function fixture(did: string[]) {
  const sent: { url: string; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const results = did.map((op) => ({ op, path: "Shelf/a" }));
    return new Response(JSON.stringify({ results, version: 5 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    db: new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 })),
    sent,
  };
}

const coll = { type: shelf, path: Path.root("Shelf") } as unknown as CanPut<unknown, { id: string; count: number }>;

test("db.put sends one put op and reports what the server did", async () => {
  for (const did of ["insert", "update"]) {
    const { db, sent } = fixture([did]);
    const w = await db.put(coll, { id: "a", count: 3 });
    assert.equal(sent[0].url.endsWith("/v1/txn"), true);
    assert.deepEqual(sent[0].body, { ops: [{ op: "put", path: "Shelf/a", fields: { count: 3 } }] });
    assert.equal(w.op, did);
    assert.deepEqual(w.ops, [did]);
  }
});

// OliviaDB/oliviadb#256: a put of a node that exists writes the whole node, so an optional field
// given as `null` or `undefined`, or left out, is cleared (sent as null, as the Python client does);
// before, it was left out of the body and the old value stayed.
const person = {
  type: "Person",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: {},
  writable: [],
  children: {},
  decl: {
    name: { name: "name", conv: V.str, required: true },
    phone: { name: "phone", conv: V.str, required: false, optional: true },
    note: { name: "note", conv: V.str, required: false, optional: true },
  },
} as never;
const people = { type: person, path: Path.root("Person") } as unknown as CanPut<
  unknown,
  { id: string; name: string; phone?: string | null; note?: string | null }
>;

test("db.put clears an optional field that is null, undefined or left out", async () => {
  const { db, sent } = fixture(["update"]);
  await db.put(people, { id: "a", name: "Ann", phone: undefined, note: "n" });
  await db.put(people, { id: "a", name: "Ann", phone: null });
  assert.deepEqual(sent[0].body, {
    ops: [{ op: "put", path: "Person/a", fields: { name: "Ann", note: "n", phone: null } }],
  });
  assert.deepEqual(sent[1].body, {
    ops: [{ op: "put", path: "Person/a", fields: { name: "Ann", phone: null, note: null } }],
  });
});

test("t.put in a transaction clears the optional fields it leaves out; an insert leaves them alone", async () => {
  const { db, sent } = fixture(["update", "insert"]);
  await db.txn((t) => {
    t.put(people, { id: "a", name: "Ann" });
    t.insert(people as never, { id: "b", name: "Bob" });
  });
  const ops = (sent[0].body as { ops: { op: string; fields: unknown }[] }).ops;
  assert.deepEqual(ops[0].fields, { name: "Ann", phone: null, note: null });
  assert.deepEqual(ops[1].fields, { name: "Bob" });
});

test("t.put in a transaction: ops tells each operation's result", async () => {
  const { db, sent } = fixture(["update", "insert"]);
  const w = await db.txn((t) => {
    t.put(coll, { id: "a", count: 1 });
    t.put(coll, { id: "b", count: 2 });
  });
  assert.equal((sent[0].body as { ops: { op: string }[] }).ops.length, 2);
  assert.deepEqual(w.ops, ["update", "insert"]);
  assert.equal(w.op, undefined);
});

// OliviaDB/oliviadb#171: a committed write whose answer did not fit a native frame is a 200 with
// `results: []` and `results_omitted: true` (spec native-protocol.md 4).
test("a write whose results were left out says so", async () => {
  const fetch: typeof globalThis.fetch = async () =>
    new Response(JSON.stringify({ version: 9, results: [], results_omitted: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const db = new Db(
    new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 }),
  );
  const w = await db.put(coll, { id: "a", count: 3 });
  assert.equal(w.resultsOmitted, true);
  assert.deepEqual(w.ops, []);
  const { db: db2 } = fixture(["insert"]);
  assert.equal((await db2.put(coll, { id: "a", count: 3 })).resultsOmitted, false);
});

// spec schema.md 6.4: a repeat under an idempotency key after an erasure is a success without
// values; operations and paths stay, and nothing is sent again.
test("a replay after an erasure is a success without values", async () => {
  let calls = 0;
  const fetch: typeof globalThis.fetch = async (url) => {
    // The client asks once what the server can do before its first write without a key.
    if (new Request(url).url.endsWith("/v1/capabilities")) return new Response('{"features":[]}', { status: 200 });
    calls += 1;
    const body = {
      version: 9,
      results: [{ op: "insert", path: "Shelf/a" }],
      replayed: true,
      erased: true,
      results_omitted: true,
      request_compared: false,
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const w = await db.put(coll, { id: "a", count: 3 });
  assert.deepEqual([w.version, w.resultsOmitted, w.ops, w.values, calls], [9n, true, ["insert"], [{}], 1]);
});
