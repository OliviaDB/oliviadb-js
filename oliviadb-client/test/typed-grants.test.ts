// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#150: the fixes the Java client got for #32, #34, #42 and #87. Expected
// values follow from the contract: a listing's `limit` is what the profile grants at most
// (a larger one is a 403, so it is refused before sending); a node read carries its `path`;
// a unique index's hit carries the path of the node found; `check` and `as` are the `txn`
// operations of docs/network-api.md ("Writes"), and an `add`'s new value is `results[i].values`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import {
  Decimal,
  Ref,
  stringify,
  Db,
  Path,
  RequestRefusedError,
  Unique,
  V,
  CollPath,
  type CanCheck,
  type CanInsert,
  type CanList,
  type CanUpdate,
} from "../src/dsl.ts";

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

class Shelves extends CollPath<unknown, unknown> {
  override get grantLimit(): number | undefined {
    return 100;
  }
}

function fixture(answer: (u: string) => unknown) {
  const sent: { url: string; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    return new Response(JSON.stringify(answer(u)), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  return { db, sent };
}

const node = {
  path: "Shelf/a",
  version: 7,
  type: "Shelf",
  layout: "sha256:00",
  key: { id: "a" },
  fields: { count: 1 },
};

test("a listing asks for the profile's limit, and a larger limit is refused before sending (#34)", async () => {
  const { db, sent } = fixture(() => ({ nodes: [node], version: 7 }));
  const coll = new Shelves(Path.root("Shelf"), shelf) as unknown as CanList<unknown>;
  await db.list(coll);
  assert.match(sent[0].url, /limit=100/);
  await db.list(coll, { limit: 5 });
  assert.match(sent[1].url, /limit=5(&|$)/);
  await assert.rejects(
    db.list(coll, { limit: 101 }),
    (e: unknown) => e instanceof RequestRefusedError && /nothing was sent/.test(e.message),
  );
  assert.equal(sent.length, 2);
});

test("a model read carries the path the server named (#32)", async () => {
  const { db } = fixture(() => ({ nodes: [node], version: 7 }));
  const page = await db.list(new CollPath(Path.root("Shelf"), shelf) as unknown as CanList<{ path?: string }>);
  assert.equal(page.nodes[0].path, "Shelf/a");
  assert.equal(Path.fromText(page.nodes[0].path).text, "Shelf/a");
});

test("a unique lookup gives the path of the node found (#42)", async () => {
  const { db } = fixture(() => ({ version: 7, results: [{ path: "Shelf/a/Book/1", record: "Shelf/a", root: node }] }));
  const hit = await db.lookup(new Unique("by_isbn", ["1"], shelf));
  assert.equal(hit?.path, "Shelf/a/Book/1");
  assert.equal(hit?.record, "Shelf/a");
});

test("check and a bound add are transaction operations; a failed check is not run again (#87)", async () => {
  const { db, sent } = fixture((u) =>
    u.endsWith("/v1/txn") ? { version: 9, results: [{}, { values: { count: 4 } }, {}] } : node,
  );
  const p = { type: shelf, path: Path.root("Shelf").key("a") } as unknown as CanCheck<
    unknown,
    { count?: number | { ge?: number } }
  > &
    CanUpdate<unknown, { set: object; add: { count?: number } }>;
  const coll = { type: shelf, path: Path.root("Shelf").key("a").child("Entry") } as unknown as CanInsert<
    unknown,
    { id: string; count: number }
  >;
  let bound: import("../src/dsl.ts").Bound | undefined;
  const w = await db.txn((t) => {
    t.check(p, { count: { ge: 0 } });
    bound = t.updateAs(p, { set: {}, add: { count: 1 } }, "s", "count");
    t.insertBound(coll, bound, { id: "ignored", count: 0 });
  });
  const ops = (sent.at(-1)!.body as { ops: Record<string, unknown>[] }).ops;
  assert.deepEqual(ops[0], { op: "check", path: "Shelf/a", where: { count: { ge: 0 } } });
  assert.deepEqual(ops[1].as, { s: "count" });
  assert.equal(ops[2].path, "Shelf/a/Entry/$s");
  assert.equal(bound!.valueIn(w), 4);
  await assert.rejects(
    db.txn((t) => t.insertBound(coll, bound!, { id: "x", count: 0 })),
    (e: unknown) => e instanceof RequestRefusedError && /not bound/.test(e.message),
  );
});

test("listAll reads every page at the first page's version and stops after the last (#104)", async () => {
  const pages = [
    { nodes: [node], next: "a", version: 7 },
    { nodes: [node, node], next: undefined, version: 9 },
  ];
  let i = 0;
  const { db, sent } = fixture(() => pages[i++]);
  const coll = new CollPath(Path.root("Shelf"), shelf) as unknown as CanList<{ id: string }>;
  const got: string[] = [];
  for await (const m of db.listAll(coll, { limit: 1 })) got.push(m.id);
  assert.deepEqual(got, ["a", "a", "a"]);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[0].url, /as_of/);
  assert.match(sent[1].url, /as_of=7/);
  assert.match(sent[1].url, /after=a/);
});

test("listAll stops on a next that does not advance and on an aborted signal (#104)", async () => {
  const { db } = fixture(() => ({ nodes: [node], next: "a", version: 7 }));
  const coll = new CollPath(Path.root("Shelf"), shelf) as unknown as CanList<{ id: string }>;
  await assert.rejects(async () => {
    for await (const _ of db.listAll(coll)) void _;
  }, /did not advance/);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(async () => {
    for await (const _ of db.listAll(coll, {}, { signal: ac.signal })) void _;
  });
});

test("a model with int64, bytes, decimal and reference fields serialises to JSON (#112)", () => {
  const m = {
    id: "a",
    nextSeq: 7n,
    big: 2n ** 60n,
    raw: Uint8Array.of(1, 255),
    price: Decimal.parse("1.50"),
    owner: new Ref("C1"),
  };
  assert.equal(stringify(m), `{"id":"a","nextSeq":7,"big":"${2n ** 60n}","raw":"01ff","price":"1.50","owner":"C1"}`);
  assert.throws(() => JSON.stringify(m), TypeError, "plain JSON.stringify cannot do bigint: that is the defect");
});
