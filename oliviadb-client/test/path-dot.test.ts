// SPDX-License-Identifier: Apache-2.0
// A key "." or ".." as a level of a path. RFC 3986 5.2.4 (remove_dot_segments) and the URL
// standard, which `fetch` follows, resolve such a level (also written %2E), so the request would
// name another node: it is refused and nothing is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { OliviaDbClient } from "../src/index.ts";

test("a path with a level . or .. is not sent", async () => {
  const seen: string[] = [];
  const srv = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  // Nothing keeps the process: a failed assertion ends the test.
  srv.unref();
  const db = new OliviaDbClient({ baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, token: "k" });
  const send = (path: string) =>
    (db as unknown as { send(m: string, p: string): Promise<unknown> }).send("DELETE", path);
  for (const path of [
    "/v1/aggregates/Customer/../Account/A1",
    "/v1/aggregates/Customer/./Account/A1",
    "/v1/aggregates/Customer/%2E%2e/Account/A1",
    "/v1/aggregates/Customer/C1/Account/..?x=1",
  ])
    await assert.rejects(send(path), RangeError, path);
  assert.deepEqual(seen, []);
  // Dots inside a key are a key.
  await send("/v1/aggregates/Customer/a..b/Account/...");
  assert.equal(seen.at(-1), "DELETE /v1/aggregates/Customer/a..b/Account/...");
  srv.closeAllConnections();
  srv.close();
});
