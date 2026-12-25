// A redirect is an error that names the status and the Location: it is never followed and never
// taken as success, so a write that did not reach the server does not look done.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";

test("a redirect is an error", async () => {
  let status = 302;
  const followed: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === "/elsewhere") {
      followed.push(req.method ?? "");
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    } else res.writeHead(status, { location: "/elsewhere" }).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // With the runtime's own `fetch`, which follows redirects unless told not to.
  const client = new OliviaDbClient({ baseUrl: url, apiKey: "k", retries: 0, retryForMs: 0, fetch });
  try {
    for (status of [301, 302, 303, 307, 308]) {
      for (const [method, path] of [
        ["POST", "/v1/state/put"],
        ["GET", "/v1/capabilities"],
      ] as const) {
        await assert.rejects(
          client.request(method, path, method === "POST" ? {} : undefined),
          (e) => e instanceof OliviaDbError && e.status === status && e.message.includes("/elsewhere"),
        );
      }
    }
    assert.deepEqual(followed, []);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// The capabilities that a write asks for first (spec 4.15) are a request of the client's own.
test("the capabilities asked before a write do not follow a redirect", async () => {
  const followed: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === "/elsewhere") followed.push(req.method ?? "");
    res.writeHead(req.url === "/elsewhere" ? 200 : 307, { location: "/elsewhere" }).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new OliviaDbClient({ baseUrl: url, apiKey: "k", retries: 0, retryForMs: 0, fetch });
  try {
    await assert.rejects(client.request("POST", "/v1/txn", { ops: [] }), OliviaDbError);
    assert.deepEqual(followed, []);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
