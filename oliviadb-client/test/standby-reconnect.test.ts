// SPDX-License-Identifier: Apache-2.0
// A node that does not serve (a standby, or one shutting down) is left together with its connection:
// behind one address for both nodes of a high-availability pair (a Kubernetes Service, a TCP load
// balancer) the node is picked per connection, so a request sent again on the kept connection reaches
// the same node for ever. The 503 is the one of the HA listener (core docs/ha.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { Socket } from "node:net";
import { OliviaDbClient } from "../src/index.ts";

/** The first connection reaches the node that answers `kind` 503, later ones a node that serves. */
async function service(kind: string) {
  const sockets: Socket[] = [];
  const seen: [number, number][] = [];
  const srv = http.createServer((req, res) => {
    if (!sockets.includes(req.socket)) sockets.push(req.socket);
    const conn = sockets.indexOf(req.socket);
    req.resume();
    req.on("end", () => {
      // The flush of a kept connection is answered by whichever node holds it.
      if (req.url === "/healthz") return void res.end("{}");
      const status = conn === 0 ? 503 : 200;
      seen.push([conn, status]);
      res.writeHead(status, {
        "content-type": "application/json",
        ...(status === 503 ? { "retry-after-ms": "10" } : {}),
      });
      res.end(JSON.stringify(status === 503 ? { type: kind, status, retryable: true, detail: "not the primary" } : {}));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => {
      srv.closeAllConnections();
      srv.close();
    },
  };
}

for (const [how, options] of [
  ["fetch", {}],
  ["a large body over node:https", {}],
] as const) {
  for (const kind of ["unavailable", "shutting-down"]) {
    test(`the next try after a 503 ${kind} is a new connection (${how})`, async () => {
      const s = await service(kind);
      const c = new OliviaDbClient({ baseUrl: s.url, token: "t", ...options });
      try {
        const big = how === "fetch" ? "x" : "x".repeat(2_000_000);
        await c.request("POST", "/v1/x", { big });
        assert.deepEqual(
          s.seen.map((x) => x[1]),
          [503, 200],
        );
        assert.notEqual(s.seen[1][0], 0);
      } finally {
        c.close();
        s.close();
      }
    });
  }
}

test("a busy node keeps its connection", async () => {
  const s = await service("busy");
  const c = new OliviaDbClient({ baseUrl: s.url, token: "t", retries: 2, retryForMs: 0 });
  try {
    await assert.rejects(c.request("GET", "/v1/x"));
    assert.deepEqual(new Set(s.seen.map((x) => x[0])), new Set([0]));
  } finally {
    c.close();
    s.close();
  }
});
