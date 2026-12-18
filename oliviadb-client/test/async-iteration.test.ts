// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#105: listings and changes as `for await` forms. `pages` yields a listing page
// by page at one snapshot; `changes` yields the change records as they come over either protocol:
// over HTTP as batches of `GET /v1/changes`, each from the position the last one ended at, with a
// wait between empty batches that the signal ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, CollPath, type CanList, type CanWatch } from "../src/dsl.ts";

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

function fixture(answer: (u: string) => unknown) {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    urls.push(u);
    return new Response(JSON.stringify(answer(u)), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { db: new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 })), urls };
}

const node = (id: string) => ({
  path: `Shelf/${id}`,
  version: 7,
  type: "Shelf",
  layout: "sha256:00",
  key: { id },
  fields: { count: 1 },
});

test("pages yields a listing page by page at the first page's version", async () => {
  const answers = [
    { nodes: [node("a"), node("b")], next: "b", version: 7 },
    { nodes: [node("c")], next: undefined, version: 9 },
  ];
  let i = 0;
  const { db, urls } = fixture(() => answers[i++]);
  const coll = new CollPath(Path.root("Shelf"), shelf) as unknown as CanList<{ id: string }>;
  const sizes: number[] = [];
  for await (const page of db.pages(coll, { limit: 2 })) sizes.push(page.nodes.length);
  assert.deepEqual(sizes, [2, 1]);
  assert.match(urls[1], /as_of=7/);
  assert.match(urls[1], /after=b/);
});

// OliviaDB/oliviadb#104: db.next(page) is the following page of the same listing, at the first
// page's version, and undefined after the last.
test("next reads the page after a page at the snapshot of the first and ends after the last", async () => {
  const answers = [
    { nodes: [node("a")], next: "a", version: 7 },
    { nodes: [node("b")], next: "b", version: 9 },
    { nodes: [node("c")], next: undefined, version: 9 },
  ];
  let i = 0;
  const { db, urls } = fixture(() => answers[i++]);
  const coll = new CollPath(Path.root("Shelf"), shelf) as unknown as CanList<{ id: string }>;
  const p1 = await db.list(coll, { limit: 1 });
  const p2 = await db.next(p1);
  assert.ok(p2);
  const p3 = await db.next(p2);
  assert.ok(p3);
  assert.match(urls[1], /after=a/);
  assert.match(urls[1], /as_of=7/);
  assert.match(urls[2], /as_of=7/, "the first page's snapshot is kept");
  assert.equal(await db.next(p3), undefined);
  assert.equal(urls.length, 3, "the last page needs no request");
  await assert.rejects(db.next({ nodes: [], next: "x", version: 1n }), /not read by a listing/);
});

test("changes over HTTP follows the position of each batch and waits when a batch is empty", async () => {
  const change = (n: number) => ({
    key: `k${n}`,
    position: `p${n}`,
    path: `Shelf/a${n}`,
    type: "Shelf",
    op: "delete",
    version: n,
  });
  const batches = [
    { changes: [change(1), change(2)], position: "p2" },
    { changes: [], position: "p2" },
    { changes: [change(3)], position: "p3" },
  ];
  let i = 0;
  const { db, urls } = fixture(() => batches[Math.min(i++, batches.length - 1)]);
  const w = {
    path: Path.root("Shelf"),
    watchTypes: () => ({ Shelf: ["before", shelf] }),
  } as unknown as CanWatch<unknown>;
  const ac = new AbortController();
  const keys: string[] = [];
  await assert.rejects(async () => {
    for await (const c of db.changes(w, { from: "start", pollMs: 5, signal: ac.signal })) {
      keys.push(c.key);
      if (c.key === "k3") ac.abort(new Error("done"));
    }
  }, /done/);
  assert.deepEqual(keys, ["k1", "k2", "k3"]);
  assert.match(urls[0], /from=start/);
  assert.match(urls[1], /from=p2/);
  assert.match(urls[2], /from=p2/);
  assert.equal(urls.length, 3, "the abort ends the loop before another batch is asked for");
});

test("a signal ends the wait between empty batches", async () => {
  const { db } = fixture(() => ({ changes: [], position: "p1" }));
  const w = { path: Path.root("Shelf"), watchTypes: () => ({}) } as unknown as CanWatch<unknown>;
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("stop")), 20);
  const t0 = Date.now();
  await assert.rejects(async () => {
    for await (const _ of db.changes(w, { pollMs: 60_000, signal: ac.signal })) void _;
  }, /stop/);
  assert.ok(Date.now() - t0 < 5000);
});

// OliviaDB/oliviadb#354: `watchStream` is not a native-only method: over HTTP it yields the same
// changes, read as batches of `GET /v1/changes` (spec network-api: /v1/changes `from`, `position`).
test("watchStream works over HTTP: batches from the position the last one ended at", async () => {
  const batches = [
    { changes: [], position: "p1" },
    {
      changes: [{ key: "k1", position: "p2", path: "Shelf/k1", type: "Shelf", op: "delete", version: 1 }],
      position: "p2",
    },
  ];
  let i = 0;
  const { db, urls } = fixture(() => batches[Math.min(i++, 1)]);
  const w = {
    path: Path.root("Shelf"),
    watchTypes: () => ({ Shelf: ["before", shelf] }),
  } as unknown as CanWatch<unknown>;
  const ac = new AbortController();
  const keys: string[] = [];
  await assert.rejects(async () => {
    for await (const c of db.watchStream(w, { from: "start", pollMs: 5, signal: ac.signal })) {
      keys.push(c.key);
      ac.abort(new Error("done"));
    }
  }, /done/);
  assert.deepEqual(keys, ["k1"]);
  assert.match(urls[0], /from=start/);
  assert.match(urls[1], /from=p1/);
});
