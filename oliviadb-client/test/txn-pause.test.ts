// SPDX-License-Identifier: Apache-2.0
// The pause before a transaction function runs again after a 412 (spec sdk-dsl.md 3, OliviaDB/oliviadb#351):
// before the k-th further run 1 ms to min(20 * 2^(k-1), 200) ms, and none after the last.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, PreconditionFailedError } from "../src/index.ts";
import { Db, Path, type CanDelete, type CanGet } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

const shelf = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [],
  key: {},
  twin: false,
  fields: {},
  decl: {},
  writable: [],
  children: {},
};
const at = { type: shelf, path: Path.root("Shelf").key("a") } as unknown as CanGet<unknown> & CanDelete<unknown>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** One record whose version the commit checks, each request taking 1 to 2 ms. */
function record(realTimer: typeof setTimeout) {
  const server = { version: 1 };
  const wait = () => new Promise((done) => realTimer(done, 1 + Math.random()));
  const fetch: typeof globalThis.fetch = async (url, init) => {
    await wait();
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (!u.endsWith("/v1/txn"))
      return json(200, {
        type: "Shelf",
        path: "Shelf/a",
        layout: "sha256:00",
        version: server.version,
        key: {},
        fields: {},
      });
    const body = JSON.parse(init!.body as string) as { ops: { since: number }[] };
    if (body.ops[0].since !== server.version)
      return json(412, { type: "https://olivia-db.com/problems/precondition-failed" });
    return json(200, { version: ++server.version, results: [{ op: "delete" }] });
  };
  const client = () =>
    new Db(
      new OliviaDbClient({
        baseUrl: "http://127.0.0.1:1",
        apiKey: "k",
        fetch: noTxnIds(fetch),
        retries: 0,
        retryForMs: 0,
      }),
    );
  return { server, client };
}

const run = (db: Db, retries?: number) =>
  db.txn(
    async (t) => {
      await t.read(at);
      t.delete(at);
    },
    retries === undefined ? {} : { retries },
  );

/** The delays of up to a second asked of `setTimeout`, which then run at once. */
function pauses(t: TestContext): number[] {
  const real = globalThis.setTimeout;
  const seen: number[] = [];
  t.mock.method(globalThis, "setTimeout", (done: () => void, ms: number) => {
    if (ms > 1000) return real(done, ms);
    seen.push(ms);
    return real(done, 0);
  });
  return seen;
}

/** A record another writer changes after every read. */
function alwaysStale() {
  const fetch: typeof globalThis.fetch = async (url) =>
    (typeof url === "string" ? url : url instanceof URL ? url.href : url.url).endsWith("/v1/txn")
      ? json(412, { type: "https://olivia-db.com/problems/precondition-failed" })
      : json(200, {
          type: "Shelf",
          path: "Shelf/a",
          layout: "sha256:00",
          version: ++version,
          key: {},
          fields: {},
        });
  let version = 1;
  return new Db(
    new OliviaDbClient({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "k",
      fetch: noTxnIds(fetch),
      retries: 0,
      retryForMs: 0,
    }),
  );
}

test("a pause before each further run, its upper end doubling up to 200 ms", async (t) => {
  const seen = pauses(t);
  t.mock.method(Math, "random", () => 0.999999);
  await assert.rejects(run(alwaysStale(), 6), PreconditionFailedError);
  assert.deepEqual(seen, [20, 40, 80, 160, 200, 200]);
});

test("the shortest pause is 1 ms", async (t) => {
  const seen = pauses(t);
  t.mock.method(Math, "random", () => 0);
  await assert.rejects(run(alwaysStale()), PreconditionFailedError);
  assert.deepEqual(seen, [1, 1, 1]);
});

// 4 writers and 3 further runs: a run fails only when another writer committed between its read and its commit,
// so 4 writers cannot run out, however late a loaded machine wakes them.
test("writers of one record all finish within the default retries", async () => {
  for (let round = 0; round < 5; round++) {
    const { server, client } = record(setTimeout);
    await Promise.all(Array.from({ length: 4 }, () => run(client())));
    assert.equal(server.version, 5);
  }
});
