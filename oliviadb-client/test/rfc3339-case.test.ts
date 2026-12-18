// SPDX-License-Identifier: Apache-2.0
// RFC 3339 section 5.6 (https://www.rfc-editor.org/rfc/rfc3339#section-5.6): the note after the
// grammar says "T" and "Z" may alternatively be lower case. Expected instants are computed by hand:
// 2026-12-16T10:00:00Z is day 20803 (2026-12-16) at 36000 s.
// OliviaDB/oliviadb#341.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Instant } from "../src/dsl.ts";

test("lower case t and z are valid RFC 3339 and read as the upper-case form", () => {
  const want = Instant.parse("2026-12-16T10:00:00Z");
  assert.equal(Instant.parse("2026-12-16t10:00:00z").micros, want.micros);
  assert.equal(Instant.parse("2026-12-16t12:00:00+02:00").micros, want.micros);
  assert.equal(Instant.parse("2026-12-16T10:00:00.5z").micros, want.micros + 500000n);
  assert.equal(Instant.parse("2026-12-16t10:00:00z").toString(), "2026-12-16T10:00:00.000000Z");
  assert.throws(() => Instant.parse("2026-12-16 10:00:00Z"), /timestamp/);
});
