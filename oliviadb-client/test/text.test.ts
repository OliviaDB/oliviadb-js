// SPDX-License-Identifier: Apache-2.0
// Trailing characters are trimmed in linear time (CodeQL js/polynomial-redos: the regular
// expression /\/+$/ this replaces is quadratic on a long run of slashes not at the end).
import { test } from "node:test";
import assert from "node:assert/strict";
import { trimEndChar } from "../src/text.ts";
import { OliviaDbClient } from "../src/index.ts";

test("trailing characters are removed, inner ones kept", () => {
  assert.equal(trimEndChar("http://h:1///", "/"), "http://h:1");
  assert.equal(trimEndChar("http://h:1", "/"), "http://h:1");
  assert.equal(trimEndChar("////", "/"), "");
  assert.equal(trimEndChar("", "/"), "");
  assert.equal(trimEndChar("ACCT    ", " "), "ACCT");
  assert.equal(trimEndChar("A B ", " "), "A B");
});

test("a long run of slashes not at the end is handled in linear time", () => {
  const hostile = "http://h" + "/".repeat(200_000) + "x";
  const t0 = performance.now();
  assert.equal(trimEndChar(hostile, "/"), hostile);
  assert.equal(trimEndChar(hostile + "//", "/"), hostile);
  // The client trims its base URLs the same way: constructing it must not stall.
  new OliviaDbClient({ baseUrl: [hostile, hostile + "/"], apiKey: "k" });
  // The quadratic regular expression took tens of seconds on this input; linear takes
  // milliseconds. The bound leaves room for a slow machine.
  assert.ok(performance.now() - t0 < 2000, `took ${performance.now() - t0} ms`);
});
