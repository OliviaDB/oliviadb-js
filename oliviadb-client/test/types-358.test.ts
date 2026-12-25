// SPDX-License-Identifier: Apache-2.0
// The operations of an API 2 transaction are the SDK's, not the program's (OliviaDB/oliviadb#358):
// `npm run typecheck` refuses the line below that is expected to be an error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Txn2 } from "../src/v2.ts";

function internals(t: Txn2) {
  // @ts-expect-error: no public list of operations to change behind the SDK's back
  t.ops.push({ op: "insert" });
}

test("a transaction shows no list of operations", () => {
  assert.equal(typeof internals, "function");
  assert.equal("ops" in new Txn2(), false);
});
