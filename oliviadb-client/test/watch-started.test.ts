// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#379 at the typed level: `Db.watchStarted` returns after the server fixed the
// stream's start and says where it is (`start`), on both transports. HTTP: the `started` event
// (native-protocol.md 4, "Starting a change stream"); native: the connection's `changesStarted`.
// Server answers are fakes written by hand from those pages: the start is reported late (300 ms), as
// a server that resolves `now` late does, and a server that sends no acknowledgement leaves it null.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, WATCH, type CanWatch, type NativeConn } from "../src/dsl.ts";

const watched = (): CanWatch<unknown> =>
  ({ path: Path.root("Customer").level("*"), watchTypes: () => ({}) }) as unknown as CanWatch<unknown> & {
    [WATCH]: unknown;
  };
const erased = { key: "k1", position: "p2", op: "delete", erased: true, version: "5" };

function sse(parts: string[], gapMs: number): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      for (const p of parts) {
        await new Promise((r) => setTimeout(r, gapMs));
        c.enqueue(enc.encode(p));
      }
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("watchStarted over HTTP waits for the started event and exposes the start", async () => {
  const fetch: typeof globalThis.fetch = async () =>
    sse(
      ['event: started\ndata: {"position": "p1"}\n\n', `id: p2\nevent: change\ndata: ${JSON.stringify(erased)}\n\n`],
      300,
    );
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const t0 = Date.now();
  const w = await db.watchStarted(watched());
  assert.ok(Date.now() - t0 >= 250, "returned only after the start was fixed");
  assert.equal(w.start, "p1");
  assert.equal(w.startConfirmed, true);
  const c = await w.changes.next();
  assert.equal(c.value?.position, "p2");
  assert.equal(c.value?.erased, true);
  await w.close();
});

test("watchStarted over HTTP against a server that sends no started event: start is null", async () => {
  const fetch: typeof globalThis.fetch = async () =>
    sse([`id: p2\nevent: change\ndata: ${JSON.stringify(erased)}\n\n`], 10);
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const w = await db.watchStarted(watched(), { startedWaitMs: 200 });
  assert.equal(w.start, null);
  assert.equal(w.startConfirmed, false);
  assert.equal((await w.changes.next()).value?.position, "p2");
  await w.close();
});

test("watchStarted over the native protocol takes the connection's start", async () => {
  let stopped = false;
  const conn = {
    changesStarted: async () => {
      await new Promise((r) => setTimeout(r, 300));
      return {
        start: "n1",
        startConfirmed: true,
        async *[Symbol.asyncIterator]() {
          yield { toJson: () => erased };
        },
        return: async () => {
          stopped = true;
        },
      };
    },
  } as unknown as NativeConn;
  const t0 = Date.now();
  const w = await new Db(conn).watchStarted(watched());
  assert.ok(Date.now() - t0 >= 250);
  assert.equal(w.start, "n1");
  assert.equal((await w.changes.next()).value?.position, "p2");
  await w.close();
  assert.ok(stopped);
});

test("watchStarted refuses a literal %2A level before anything is sent", async () => {
  const db = new Db(
    new OliviaDbClient({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "k",
      fetch: async () => assert.fail("sent"),
      retries: 0,
    }),
  );
  const lit = { path: Path.root("Customer").level("%2A"), watchTypes: () => ({}) } as unknown as CanWatch<unknown>;
  await assert.rejects(db.watchStarted(lit), /pattern/);
});
