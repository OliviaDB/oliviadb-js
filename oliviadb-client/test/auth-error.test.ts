// SPDX-License-Identifier: Apache-2.0
// A 401 is its own error (spec sdk-dsl.md 4, OliviaDB/oliviadb#262).
import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthenticationError, ForbiddenError, OliviaDbError } from "../src/index.ts";

test("a 401 is an AuthenticationError", () => {
  const e = OliviaDbError.of(401, { type: "unauthenticated", status: 401 });
  assert.ok(e instanceof AuthenticationError);
  assert.ok(!(e instanceof ForbiddenError));
  assert.equal(e.name, "AuthenticationError");
});
