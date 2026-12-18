// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#361 (ts 9, ts 18): the compiler refuses what the server always refuses with a
// 422 (an empty comparison, an ordering on a reference or a flag), and `getMany` types each item by
// its own path. The checks are `@ts-expect-error` lines: `npm run typecheck` fails when one of
// them compiles (TS2578), so the test is the type check plus the run of the function below.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Cmp, Db, CanGet, Ref } from "../src/dsl.ts";

interface Customer {
  name: string;
}
interface Posting {
  n: bigint;
}

function comparisons() {
  const ok: Cmp<number>[] = [{ gt: 1 }, { ge: 1, lt: 5 }, { eq: 3 }];
  const eqOnly: Cmp<boolean> = { eq: true };
  const refEq: Cmp<Ref<Customer>> = { ne: undefined as never };
  // @ts-expect-error an empty comparison is a 422
  const empty: Cmp<number> = {};
  // @ts-expect-error a flag has no order
  const flag: Cmp<boolean> = { gt: true };
  // @ts-expect-error a reference has no order
  const ref: Cmp<Ref<Customer>> = { lt: undefined as never };
  return [ok, eqOnly, refEq, empty, flag, ref];
}

async function many(db: Db, c: CanGet<Customer>, p: CanGet<Posting>) {
  const b = await db.getMany([c, p] as const);
  const first: Customer | undefined = b.items[0].node;
  const second: Posting | undefined = b.items[1].node;
  // @ts-expect-error the second path is a posting
  const wrong: Customer | undefined = b.items[1].node;
  const same = await db.getMany([c, c]);
  const n: string | undefined = same.items[0].node?.name;
  return [first, second, wrong, n];
}

test("the comparison and getMany types compile as declared", () => {
  assert.equal(typeof comparisons, "function");
  assert.equal(typeof many, "function");
});
