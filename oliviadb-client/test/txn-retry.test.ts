// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#351: `txn` runs its function again on a 412 only for a version that run read itself
// (test/txn-reads.test.ts). A version from outside the run is as stale the next time, so the 412 is thrown
// after one run, and the function's side effects do not happen twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, PreconditionFailedError } from "../src/index.ts";
import { Db, Path, V, type NodePath } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

const account = {
  type: "Account",
  layout: "sha256:00",
  numbered: [],
  key: { number: { name: "number", conv: V.str, required: true } },
  twin: false,
  fields: { balance: { name: "balance", conv: V.int, required: true } },
  writable: ["balance"],
  children: {},
  decl: { balance: { name: "balance", conv: V.int, required: true } },
} as never;

function refusing() {
  const state = { calls: 0 };
  const fetch: typeof globalThis.fetch = async () => {
    state.calls++;
    return new Response(
      JSON.stringify({ type: "https://olivia-db.com/problems/precondition-failed", status: 412, detail: "stale" }),
      { status: 412, headers: { "content-type": "application/problem+json" } },
    );
  };
  return {
    db: new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 })),
    state,
  };
}

const node = { type: account, path: Path.root("Account").key("a") } as unknown as NodePath<unknown>;

test("a version the caller gave is not sent again", async () => {
  const { db, state } = refusing();
  let runs = 0;
  await assert.rejects(
    db.txn((t) => {
      runs++;
      t.unchangedSince(node, 5n);
    }),
    (e: unknown) => e instanceof PreconditionFailedError,
  );
  assert.equal(state.calls, 1);
  assert.equal(runs, 1);
});

test("a version the run did not read is refused after one run, whatever it is", async () => {
  const { db, state } = refusing();
  await assert.rejects(
    db.txn(
      (t) => {
        t.unchangedSince(node, BigInt(t.attempt));
      },
      { retries: 2 },
    ),
    (e: unknown) => e instanceof PreconditionFailedError,
  );
  assert.equal(state.calls, 1);
});
