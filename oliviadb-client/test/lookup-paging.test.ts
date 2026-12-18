// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#306: `lookup` on an index that is not unique returns every hit: the server
// answers a page and a `next` cursor (spec native-protocol.md 4.5) and the client follows it
// (150 hits came back as 100). The answers are written here as the spec shows them.
// OliviaDB/oliviadb#308: the CHANGE frame of an erased data subject has no node (spec 6.2: the
// erased flag, then the node's path, type and key after the parent); it decodes as the HTTP
// record with `erased: true` and no sides, and failed with "a change without a node" before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, DecodeError, Many } from "../src/dsl.ts";
import { Change, NativeProtocolError } from "../src/native.ts";

const shelf = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: (x: unknown) => x, required: true } },
  twin: false,
  fields: {},
  writable: [],
  children: {},
  decl: {},
} as never;

function page(from: number, n: number, next: string | null) {
  const results = Array.from({ length: n }, (_, i) => ({ path: `Shelf/${from + i}`, record: `Shelf/${from + i}` }));
  return { index: "by_branch", results, next, version: 9 };
}

function fixture(pages: unknown[]) {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push(u);
    const body = pages[Math.min(sent.length - 1, pages.length - 1)];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { db: new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 })), sent };
}

test("a lookup follows next to the last page (#306)", async () => {
  const { db, sent } = fixture([page(0, 100, "k100"), page(100, 50, null)]);
  const hits = await db.lookup(new Many("by_branch", ["B1"], shelf));
  assert.equal(hits.length, 150);
  assert.equal(hits[149].path, "Shelf/149");
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[0], /after=/);
  assert.match(sent[1], /after=k100/);
});

test("a next that does not advance is an error, not a loop (#306)", async () => {
  const { db, sent } = fixture([page(0, 1, "k"), page(1, 1, "k")]);
  await assert.rejects(db.lookup(new Many("by_branch", ["B1"], shelf)), DecodeError);
  assert.equal(sent.length, 2);
});

function lp(s: string): number[] {
  const b = [...Buffer.from(s)];
  assert.ok(b.length < 128); // a one-byte varint
  return [b.length, ...b];
}

function frame(cflags: number, identity: boolean): Uint8Array {
  const out = [cflags, ...lp("agg_77_0"), 0, 0, 0, 0, 0, 0, 0, 77, 3, ...new Array(16).fill(0), ...lp("")];
  if (identity) out.push(...lp("Person/P1"), ...lp("Person"), ...lp('{"id":"P1"}'));
  return Uint8Array.from(out);
}

test("an erased change decodes with its identity and no sides (#308)", () => {
  const j = new Change(frame(4, true), new Map() as never).toJson() as Record<string, unknown>;
  assert.deepEqual(
    [j.op, j.erased, j.path, j.type, j.collection, j.position],
    ["delete", true, "Person/P1", "Person", "Person", "agg_77_0"],
  );
  assert.deepEqual(j.node_key, { id: "P1" });
  assert.equal("before" in j || "after" in j, false);
});

test("a change that announces a node and has none is still an error (#308)", () => {
  assert.throws(() => new Change(frame(1, false), new Map() as never).toJson(), NativeProtocolError);
});

test("the HTTP client asks a type by fields: GET /v1/find/{type} (#114)", async () => {
  const { db, sent } = fixture([{ index: "i", results: [] }]);
  void db;
  const c = new OliviaDbClient({
    baseUrl: "http://127.0.0.1:1",
    apiKey: "k",
    retries: 0,
    fetch: async (url) => {
      sent.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      return new Response('{"index":"i","results":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(await c.find("Shelf/Book", ["isbn", "ed"], ["a,b", "2"], { limit: "5" }), {
    index: "i",
    results: [],
  });
  assert.equal(sent[0], "http://127.0.0.1:1/v1/find/Shelf/Book?limit=5&by=isbn%2Ced&key=a%252Cb%2C2");
  assert.throws(() => c.find("Shelf", ["a", "b"], ["1"]), RangeError);
});
