// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#116: `Db.getMany` is `POST /v1/aggregates:batchGet` (spec native-protocol.md
// 4.4): one request, one item per path in the order asked, a path that fails fails alone. A read:
// sent again after a lost answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";
import { Db, Path, V } from "../src/dsl.ts";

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

const at = (k: string) => ({ type: shelf, path: Path.root("Shelf").key(k) }) as never;

function answer(body: { paths: string[] }) {
  const results = body.paths.map((p) => {
    if (p === "Shelf/hidden")
      return { path: p, status: 403, error: { status: 403, detail: "not granted", retryable: false } };
    if (p === "Shelf/gone")
      return { path: p, status: 404, error: { status: 404, detail: "not found", retryable: false } };
    return {
      path: p,
      status: 200,
      node: {
        path: p,
        type: "Shelf",
        key: { id: p.slice(6) },
        fields: { count: 7 },
        layout: "sha256:00",
        version: "9",
      },
    };
  });
  return { version: "12", results };
}

test("getMany: one item per path in order, a failure is alone", async () => {
  const sent: { url: string; body: { paths: string[]; as_of?: string } }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init!.body as string);
    sent.push({ url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url, body });
    return new Response(JSON.stringify(answer(body)), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const b = await db.getMany([at("a"), at("hidden"), at("gone"), at("a")], { asOf: 11n });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url.endsWith("/v1/aggregates:batchGet"), true);
  assert.deepEqual(sent[0].body, { paths: ["Shelf/a", "Shelf/hidden", "Shelf/gone", "Shelf/a"], as_of: "11" });
  assert.equal(b.version, 12n);
  assert.deepEqual(
    b.items.map((i) => i.path),
    ["Shelf/a", "Shelf/hidden", "Shelf/gone", "Shelf/a"],
  );
  assert.deepEqual(b.items[0].node, { id: "a", count: 7, path: "Shelf/a" } as never);
  assert.equal(b.items[1].error instanceof OliviaDbError && b.items[1].error.status, 403);
  assert.equal(b.items[2].error instanceof OliviaDbError && b.items[2].error.status, 404);
  assert.equal(b.items[1].node, undefined);
  assert.equal(b.found().length, 2);
});

test("getMany is a read: a lost answer is unavailable (safe to ask again) (a write's lost answer would be outcome-unknown)", async () => {
  const fetch: typeof globalThis.fetch = async () => {
    throw new TypeError("fetch failed: connection reset");
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  await assert.rejects(
    () => db.getMany([at("a")]),
    (e: unknown) => e instanceof OliviaDbError && e.name === "UnavailableError",
  );
});

test("getMany refuses an answer with another number of results", async () => {
  const fetch: typeof globalThis.fetch = async () =>
    new Response(JSON.stringify({ version: "1", results: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  await assert.rejects(() => db.getMany([at("a")]), /batchGet/);
});
