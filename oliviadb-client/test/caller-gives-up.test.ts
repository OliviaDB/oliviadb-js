// SPDX-License-Identifier: Apache-2.0
// What the caller's own abort says of a write: one that was sent has an unknown outcome, also under an
// idempotency key; one that was not applied ends with the caller's reason.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OliviaDbClient, OutcomeUnknownError } from "../src/index.ts";

/** A server that reads every write and answers it as `answer` says (nothing: never). */
async function standIn(answer?: { status: number; body: object }): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === "GET") res.writeHead(200).end("{}");
    else if (answer) res.writeHead(answer.status, { "retry-after": "1" }).end(JSON.stringify(answer.body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

async function abortedKeyedWrite(answer?: { status: number; body: object }): Promise<unknown> {
  const { url, server } = await standIn(answer);
  const client = new OliviaDbClient({ baseUrl: url, apiKey: "k" });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  try {
    await client.requestKeyed("POST", "/v1/txn", { ops: [] }, "k-1", { signal: stop.signal });
    return undefined;
  } catch (e) {
    return e;
  } finally {
    client.close();
    server.closeAllConnections();
    server.close();
  }
}

test("a keyed write that was sent and then aborted is an unknown outcome", { timeout: 20_000 }, async () => {
  const e = await abortedKeyedWrite();
  assert.ok(e instanceof OutcomeUnknownError, String(e));
  assert.equal(e.retryable, false);
});

test("an abort while waiting to send a refused write again is the caller's reason", { timeout: 20_000 }, async () => {
  const problem = { type: "unavailable", detail: "starting", retryable: true };
  const e = await abortedKeyedWrite({ status: 503, body: problem });
  assert.equal((e as Error).name, "AbortError", String(e));
});

test("a write answered 2xx with a body that cannot be read is an unknown outcome", { timeout: 20_000 }, async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200).end(req.method === "GET" ? "{}" : '{"version": "1", "resu');
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new OliviaDbClient({ baseUrl: url, apiKey: "k" });
  try {
    await assert.rejects(client.request("POST", "/v1/txn", { ops: [] }), OutcomeUnknownError);
    await assert.rejects(client.requestKeyed("POST", "/v1/txn", { ops: [] }, "k-1"), OutcomeUnknownError);
  } finally {
    client.close();
    server.closeAllConnections();
    server.close();
  }
});
