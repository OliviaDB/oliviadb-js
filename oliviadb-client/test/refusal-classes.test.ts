// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#326: a class per refusal, picked by the problem type and reason
// (spec native-protocol.md 4.11, "where a refusal came from"); subclasses of the status classes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OliviaDbError,
  ConflictError,
  PreconditionFailedError,
  UnavailableError,
  DuplicateKeyError,
  UniqueViolationError,
  ReferencedError,
  IdempotencyConflictError,
  ConditionFailedError,
  StaleRecordError,
  NotYetVisibleError,
  GoneError,
  TooLargeError,
  RateLimitedError,
} from "../src/index.ts";

const P = "https://olivia-db.com/problems/";

test("the reason and the type pick the class, which is still the class of the status", () => {
  const conflict = (reason: string) => OliviaDbError.of(409, { type: P + "conflict", reason });
  assert.ok(conflict("exists") instanceof DuplicateKeyError);
  assert.ok(conflict("exists") instanceof ConflictError);
  assert.ok(conflict("unique-index") instanceof UniqueViolationError);
  assert.ok(conflict("referenced") instanceof ReferencedError);
  assert.equal(conflict("other").constructor, ConflictError);
  assert.ok(OliviaDbError.of(409, { type: P + "idempotency-conflict" }) instanceof IdempotencyConflictError);
  const c = OliviaDbError.of(412, {
    type: P + "condition-failed",
    condition_name: "open",
    phase: "where",
    path: "A/1",
  });
  assert.ok(c instanceof ConditionFailedError && c instanceof PreconditionFailedError);
  assert.deepEqual([c.conditionName, c.phase, c.path], ["open", "where", "A/1"]);
  assert.ok(OliviaDbError.of(412, { type: P + "precondition-failed", reason: "changed" }) instanceof StaleRecordError);
  assert.ok(OliviaDbError.of(412, { type: P + "not-yet-visible" }) instanceof NotYetVisibleError);
  assert.equal(OliviaDbError.of(412, { type: P + "precondition-failed" }).constructor, PreconditionFailedError);
  assert.ok(OliviaDbError.of(410, {}) instanceof GoneError);
  assert.ok(OliviaDbError.of(413, {}) instanceof TooLargeError);
  const r = OliviaDbError.of(429, {});
  assert.ok(r instanceof RateLimitedError && r instanceof UnavailableError);
  assert.equal(OliviaDbError.of(500, {}).constructor, OliviaDbError);
});
