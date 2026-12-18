// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#252 and #266: a listing of more than one page, and the count and aggregates over
// one, on a profile without `as_of allowed`. The server answers 403 for the `as_of` a continuation
// pins to the first page's version; the walk goes on without it (as the Java client does), and
// `snapshot: false` never sends it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ForbiddenError, OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, CollPath, type CanList } from "../src/dsl.ts";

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

const node = (id: string) => ({
  path: `Shelf/${id}`,
  version: 7,
  type: "Shelf",
  layout: "sha256:00",
  key: { id },
  fields: { count: 1 },
});

const refused = {
  type: "forbidden",
  status: 403,
  detail: "profile app does not allow reads as of a time (consistency strong, as_of allowed)",
  retryable: false,
};

/** A profile that does not allow `as_of`: three pages by cursor; a request with `as_of` is 403. */
function plain(allowed = false) {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    urls.push(u);
    const q = new URL(u).searchParams;
    if (q.has("as_of") && !allowed)
      return new Response(JSON.stringify(refused), { status: 403, headers: { "content-type": "application/json" } });
    const after = q.get("after");
    const count = q.get("count") === "true";
    const pages = [
      { nodes: [node("a")], next: "a", version: 7, count: 1 },
      { nodes: [node("b"), node("c")], next: "c", version: 9, count: 2 },
      { nodes: [node("d")], version: 11, count: 1 },
    ];
    const p = pages[after === null ? 0 : after === "a" ? 1 : 2];
    return new Response(JSON.stringify(count ? { count: p.count, next: p.next, version: p.version } : p), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  return { db, urls };
}

const coll = () => new CollPath(Path.root("Shelf"), shelf) as unknown as CanList<{ id: string }>;
const asked = (urls: string[]) =>
  urls.map((u) => {
    const q = new URL(u).searchParams;
    return [q.get("after"), q.get("as_of")];
  });

test("listAll goes on without as_of after the first 403", async () => {
  const { db, urls } = plain();
  const ids: string[] = [];
  for await (const m of db.listAll(coll(), { limit: 2 })) ids.push(m.id);
  assert.deepEqual(ids, ["a", "b", "c", "d"]);
  // page 2 tried at the first page's version, refused, read again without; page 3 not pinned.
  assert.deepEqual(asked(urls), [
    [null, null],
    ["a", "7"],
    ["a", null],
    ["c", null],
  ]);
});

test("next goes on without as_of after the first 403", async () => {
  const { db } = plain();
  const p1 = await db.list(coll(), { limit: 2 });
  const p2 = await db.next(p1);
  assert.ok(p2);
  const p3 = await db.next(p2);
  assert.ok(p3);
  assert.equal(await db.next(p3), undefined);
});

test("snapshot: false never sends as_of", async () => {
  const { db, urls } = plain();
  let n = 0;
  for await (const m of db.listAll(coll(), {}, { snapshot: false })) n += m.id ? 1 : 0;
  assert.equal(n, 4);
  assert.equal(urls.length, 3);
  assert.ok(urls.every((u) => !u.includes("as_of")));
});

test("a profile that allows as_of keeps the snapshot", async () => {
  const { db, urls } = plain(true);
  for await (const m of db.listAll(coll())) void m;
  assert.deepEqual(
    asked(urls).map((x) => x[1]),
    [null, "7", "7"],
  );
});

test("an as_of the caller gave is not dropped", async () => {
  const { db } = plain();
  await assert.rejects(async () => {
    for await (const m of db.listAll(coll(), { asOf: 5n })) void m;
  }, ForbiddenError);
});

test("count goes on without as_of after the first 403", async () => {
  const { db, urls } = plain();
  assert.equal(await db.count(coll()), 4n);
  assert.deepEqual(asked(urls), [
    [null, null],
    ["a", "7"],
    ["a", null],
    ["c", null],
  ]);
});

// OliviaDB/oliviadb#353: one continuation value, an inclusive start and reverse order. Expected
// request members: native-protocol.md 4.6 (`after` is the `next` of an earlier answer, `from`,
// `order=desc`).
test("cursor, from and order are listing members", async () => {
  const { db, urls } = plain(true);
  const p1 = await db.list(coll(), { limit: 2, from: "a", order: "desc" });
  await db.list(coll(), { limit: 2, cursor: p1.next });
  const q = (i: number) => new URL(urls[i]).searchParams;
  assert.equal(q(0).get("from"), "a");
  assert.equal(q(0).get("order"), "desc");
  assert.equal(q(1).get("after"), "a");
  await assert.rejects(db.list(coll(), { cursor: "x", after: ["y"] }), /not both/);
});
