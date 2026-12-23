// SPDX-License-Identifier: Apache-2.0
// The server's `error` event, with which it ends a stream (a drain at SIGTERM), is thrown, never handed
// out as a change (OliviaDB/oliviadb#939).
import assert from "node:assert/strict";
import { test } from "node:test";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";

const STREAM =
  'event: started\ndata: {"position":"p0"}\n\n' +
  'id: p1\nevent: change\ndata: {"path":"Shelf/a"}\n\n' +
  'event: error\ndata: {"title":"shutting down","status":503,"retryable":true}\n\n';

const client = new OliviaDbClient({
  baseUrl: "http://oliviadb.test",
  apiKey: "k",
  fetch: async () => new Response(STREAM, { headers: { "content-type": "text/event-stream" } }),
});

const retryable = (e: unknown) => e instanceof OliviaDbError && e.status === 503;

test("the change stream ends with the problem", async () => {
  const stream = await client.changeStream(["Shelf/*"], "start");
  const seen: string[] = [];
  await assert.rejects(async () => {
    for await (const e of stream.events) seen.push(e.id);
  }, retryable);
  assert.deepEqual(seen, ["p1"]);
});

test("the events of a watch end with the problem", async () => {
  const seen: string[] = [];
  await assert.rejects(async () => {
    for await (const e of client.events("w")) seen.push(e.id);
  }, retryable);
  assert.deepEqual(seen, ["", "p1"]);
});
