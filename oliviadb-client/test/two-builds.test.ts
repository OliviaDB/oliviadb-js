// SPDX-License-Identifier: Apache-2.0
// Two copies of the package in one program, as its ESM and CommonJS builds are: an error made by
// one is `instanceof` the other's classes (OliviaDB/oliviadb#951). A second copy of a module is
// what Node.js loads for the same file under another URL.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as one from "../src/index.ts";

const other = (await import(new URL("../src/index.ts?second", import.meta.url).href)) as typeof one;

test("an error of one build is an instance of the other's classes", () => {
  assert.notEqual(other.NotFoundError, one.NotFoundError);
  const e = other.OliviaDbError.of(404, { type: "not-found" });
  assert.ok(e instanceof one.NotFoundError);
  assert.ok(e instanceof one.OliviaDbError);
  assert.ok(!(e instanceof one.ConflictError));

  const d = other.OliviaDbError.of(409, { type: "conflict", reason: "exists" });
  assert.ok(d instanceof one.DuplicateKeyError);
  assert.ok(d instanceof one.ConflictError);
  assert.ok(!(d instanceof one.UniqueViolationError));
  assert.ok(!(new other.OliviaDbError(500, {}) instanceof one.NotFoundError));
});

test("an application's own subclass keeps the language's instanceof", () => {
  class Mine extends one.NotFoundError {}
  assert.ok(new Mine(404, {}) instanceof one.NotFoundError);
  assert.ok(!(other.OliviaDbError.of(404, {}) instanceof Mine));
  for (const x of [null, undefined, 1, "NotFoundError", {}, new Error("x")]) {
    assert.ok(!(x instanceof one.OliviaDbError));
  }
});

test("every error class of the package is marked", async () => {
  for (const m of ["index", "dsl", "native", "v2", "schema"]) {
    const mod = (await import(`../src/${m}.ts`)) as Record<string, unknown>;
    for (const [name, c] of Object.entries(mod)) {
      if (typeof c !== "function" || !(c.prototype instanceof Error)) continue;
      assert.ok(Object.hasOwn(c, Symbol.hasInstance), `${m}: ${name}`);
    }
  }
});
