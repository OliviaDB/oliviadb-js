// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#109 (items 5 and 6): a request can be given its own `signal` and `timeoutMs`
// (`Db.with`). A read that is aborted throws the signal's reason and is not tried on another
// node; a write that was sent and is aborted is an OutcomeUnknownError (it may have been applied),
// and is not sent again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, OutcomeUnknownError, UnavailableError } from "../src/index.ts";
import { Db, Path, V, type CanGet, type CanUpdate } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

const shelf = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: { count: { name: "count", conv: V.int, required: true } },
  writable: ["count"],
  children: {},
  decl: { count: { name: "count", conv: V.int, required: true } },
} as never;

/** A fetch that never answers until its signal aborts; counts the calls. */
function hanging() {
  const state = { calls: 0 };
  const fetch: typeof globalThis.fetch = (_url, init) => {
    state.calls++;
    return new Promise((_res, rej) => {
      const s = init?.signal;
      if (!s) return;
      // A real fetch holds a socket open; AbortSignal.timeout's timer does not keep the process
      // alive (Node 22 then ends the test run with this promise pending), so this one does.
      const keep = setInterval(() => {}, 1000);
      const f = () => {
        clearInterval(keep);
        rej(s.reason instanceof Error ? s.reason : new Error("aborted"));
      };
      if (s.aborted) f();
      else s.addEventListener("abort", f, { once: true });
    });
  };
  const client = new OliviaDbClient({
    baseUrl: ["http://a.invalid", "http://b.invalid"],
    apiKey: "k",
    fetch: noTxnIds(fetch),
    retries: 0,
    retryForMs: 0,
  });
  return { db: new Db(client), state };
}

const node = { type: shelf, path: Path.root("Shelf").key("a") } as unknown as CanGet<unknown> &
  CanUpdate<unknown, { set: object }>;

test("an aborted read throws the signal's reason and is not tried on the other node", async () => {
  const { db, state } = hanging();
  const ac = new AbortController();
  const p = db.with({ signal: ac.signal }).get(node as never);
  setTimeout(() => ac.abort(new Error("caller gave up")), 20);
  await assert.rejects(p, /caller gave up/);
  assert.equal(state.calls, 1);
});

test("a timeoutMs of the request ends it early: a read is unavailable, a write outcome unknown", async () => {
  const { db, state } = hanging();
  const t0 = Date.now();
  await assert.rejects(db.with({ timeoutMs: 30 }).get(node as never), (e: unknown) => e instanceof UnavailableError);
  assert.ok(Date.now() - t0 < 5000);
  const calls = state.calls;
  await assert.rejects(
    db.with({ timeoutMs: 30 }).update(node, { set: { count: 1 } }),
    (e: unknown) => e instanceof OutcomeUnknownError,
  );
  assert.equal(state.calls, calls + 1, "a write that was sent is not sent again");
});
