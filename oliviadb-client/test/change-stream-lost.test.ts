// SPDX-License-Identifier: Apache-2.0
// A lost connection is no end of a change stream: it throws a retryable `UnavailableError`, over HTTP
// and the native protocol (OliviaDB/oliviadb#1167). Live parts: a server of OLIVIADB_SERVER_BIN.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { OliviaDbClient, UnavailableError } from "../src/index.ts";
import { NativeClient, ReconnectingNativeClient } from "../src/native.ts";
import { ModelServer, skip } from "./model-server.ts";

const SCHEMA = `
schema tok version 1
aggregate Box {
  key id: string(20)
  1 name: string(80)
}
profile app for service "app" {
  consistency strong
  get Box/{id}
  watch Box/*
}
`;

const lost = (e: unknown) => e instanceof UnavailableError && e.retryable;
const drain = async (stream: AsyncIterable<unknown>) => {
  const it = stream[Symbol.asyncIterator]();
  while (!(await it.next()).done);
};

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });

test("a killed server, over HTTP", { skip }, async () => {
  const server = await ModelServer.start(SCHEMA);
  try {
    const client = new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" });
    const stream = await client.changeStream(["Box/*"], "now");
    assert.ok(stream.startConfirmed);
    await server.kill();
    await assert.rejects(drain(stream.events), lost);
  } finally {
    await server.close();
  }
});

test("a killed server, over the native protocol", { skip }, async () => {
  const port = await freePort();
  const server = await ModelServer.start(SCHEMA, "app", { native_listen: `127.0.0.1:${port}` });
  const one = await NativeClient.connectTcp("127.0.0.1", port, "Bearer", "k-rw");
  const pool = ReconnectingNativeClient.tcp([`127.0.0.1:${port}`], "Bearer", "k-rw");
  try {
    const streams = [await one.changesStarted(["Box/*"], "now"), pool.changes(["Box/*"], "now")];
    const ended = streams.map((s) => assert.rejects(drain(s), lost));
    // The pool's stream is sent at its first `next()`.
    await new Promise((r) => setTimeout(r, 500));
    await server.kill();
    await Promise.all(ended);
  } finally {
    one.close();
    pool.close();
    await server.close();
  }
});

const EVENTS = 'event: started\ndata: {"position":"p0"}\n\nid: p1\nevent: change\ndata: {"path":"Box/a"}\n\n';

/** A client whose stream gives two events and then ends, or fails with `failure`. */
const client = (failure?: Error) =>
  new OliviaDbClient({
    baseUrl: "http://oliviadb.test",
    apiKey: "k",
    fetch: async () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(new TextEncoder().encode(EVENTS));
          } else if (failure) c.error(failure);
          else c.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });

test("a change stream never ends by itself", async () => {
  for (const failure of [undefined, new TypeError("terminated")]) {
    const stream = await client(failure).changeStream(["Box/*"], "start");
    const seen: string[] = [];
    await assert.rejects(async () => {
      for await (const e of stream.events) seen.push(e.id);
    }, lost);
    assert.deepEqual(seen, ["p1"]);
  }
});

test("the events of a watch: a cut connection is thrown, an answer the server ended is the end", async () => {
  await assert.rejects(drain(client(new TypeError("terminated")).events("w")), lost);
  await drain(client().events("w"));
});
