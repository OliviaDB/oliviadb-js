// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#349: a version is above 2^53 - 1, so it travels as a bigint or its decimal text and
// never as a `number`, which would round it (`Number(etag)`, `Date.now()`). The type refuses a
// number; a caller without types gets a TypeError instead of a rounded version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, asVersion } from "../src/index.ts";
import { Db, Path, CollPath, V, type CanList } from "../src/dsl.ts";
import { Version as V2Version } from "../src/v2.ts";

const shelf = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: {},
  writable: [],
  children: {},
  decl: {},
} as never;

const V1 = "117792531332923393";

test("a version is exact as a bigint or as text and a number is refused", () => {
  assert.equal(asVersion(V1), 117792531332923393n);
  assert.equal(asVersion(117792531332923393n), 117792531332923393n);
  // Number("117792531332923393") is 117792531332923392: one version read as another.
  assert.notEqual(BigInt(Number(V1)), asVersion(V1));
  assert.throws(() => asVersion(Number(V1)), TypeError);
  assert.throws(() => asVersion(Date.now()), /not the number/);
  assert.throws(() => asVersion("12x"), RangeError);
  assert.throws(() => asVersion(-1n), RangeError);
});

test("asOf sends the version exactly and refuses a number", async () => {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    sent.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
    return new Response(JSON.stringify({ nodes: [], version: V1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const coll = new CollPath<unknown, unknown>(Path.root("Shelf"), shelf) as unknown as CanList<unknown>;
  await db.list(coll, { asOf: BigInt(V1) });
  await db.list(coll, { asOf: V1 });
  assert.match(sent[0], new RegExp(`as_of=${V1}`));
  assert.match(sent[1], new RegExp(`as_of=${V1}`));
  await assert.rejects(db.list(coll, { asOf: Number(V1) as never }), TypeError);
  assert.equal(sent.length, 2, "nothing was sent for the number");
});

test("the Version of the version 2 types is accepted where the version 1 client takes a version (#262)", () => {
  const v = V2Version.parse("117000000000000001");
  const typed: import("../src/index.ts").Version = v; // checked by `npm run typecheck`
  assert.equal(asVersion(typed), 117000000000000001n);
  assert.throws(() => asVersion({ toString: () => "5" }), RangeError);
});
