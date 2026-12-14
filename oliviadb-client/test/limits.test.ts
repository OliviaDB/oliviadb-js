// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#120: a value that breaks its type's constraint is refused before it is sent,
// with the server's own answer (422 invalid-request, `field`). The expected texts are the server's
// (core oliviadb-schema/src/codec.rs: put_text, parse_decimal, put_be).
import { test } from "node:test";
import assert from "node:assert/strict";
import { InvalidRequestError } from "../src/index.ts";
import { checkLimit, encodeFields, Decimal, V, type FieldDef } from "../src/dsl.ts";

function refused(limit: string, value: unknown): InvalidRequestError {
  try {
    checkLimit("f", limit, value);
  } catch (e) {
    assert.ok(e instanceof InvalidRequestError, String(e));
    return e;
  }
  throw new Error(`${limit} accepted ${String(value)}`);
}

test("string counts UTF-8 bytes like the server", () => {
  checkLimit("f", "string(40)", "x".repeat(40));
  const e = refused("string(40)", "x".repeat(41));
  assert.equal(e.detail, "f: 41 bytes of UTF-8, at most 40");
  assert.deepEqual([e.status, e.problem.field, e.retryable], [422, "f", false]);
  checkLimit("f", "string(40)", "é".repeat(20));
  assert.equal(refused("string(40)", "é".repeat(21)).detail, "f: 42 bytes of UTF-8, at most 40");
});

test("decimal fraction digits and precision", () => {
  checkLimit("f", "decimal(9,2)", Decimal.parse("1234567.89"));
  checkLimit("f", "decimal(9,2)", "-0.5");
  assert.equal(refused("decimal(9,2)", Decimal.parse("1.234")).detail, 'f: "1.234" has more than 2 fraction digits');
  assert.equal(refused("decimal(9,2)", "12345678").detail, 'f: "12345678" has more than 9 digits');
});

test("integer ranges, bytes, no limit", () => {
  checkLimit("f", "int8", -128);
  assert.equal(refused("int8", 128).detail, "f: 128 is outside -128..=127");
  assert.equal(refused("uint8", -1).detail, "f: -1 is outside 0..=255");
  assert.equal(refused("int32", 2 ** 31).detail, "f: 2147483648 is outside -2147483648..=2147483647");
  checkLimit("f", "uint64", 2n ** 64n - 1n);
  assert.equal(refused("bytes(4)", new Uint8Array(3)).detail, "f: 3 bytes, bytes(4) wants 4");
  checkLimit("f", undefined, "anything");
});

test("encodeFields checks sets, not adds", () => {
  const defs: Record<string, FieldDef> = {
    label: { name: "label", conv: V.str, required: true, limit: "string(3)" },
    count: { name: "count", conv: V.int, required: true, limit: "int8" },
  };
  assert.deepEqual(encodeFields(defs, { label: "abc", count: 1 }), { label: "abc", count: 1 });
  assert.throws(() => encodeFields(defs, { label: "abcd" }), InvalidRequestError);
  assert.deepEqual(encodeFields(defs, { count: 200 }, {}, false), { count: 200 });
});
