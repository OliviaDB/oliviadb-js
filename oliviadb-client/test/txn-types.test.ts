// The function of a transaction may be an arrow with an expression body, as in 0.6.x: what it
// returns is not used. Checked by `npm run typecheck`.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Db } from "../src/dsl.ts";
import type { Db2 } from "../src/v2.ts";

const written = (): number => 1;

function expressionBodies(v1: Db, v2: Db2): void {
  void v1.txn(() => written());
  void v1.txn(async () => written());
  void v2.transaction(() => written());
  void v2.transaction(async () => written());
  void v2.runTxn(() => written());
  void v2.runTxn(async () => written());
}

test("transaction functions that return a value type-check", () => {
  assert.equal(typeof expressionBodies, "function");
});
