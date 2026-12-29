// SPDX-License-Identifier: Apache-2.0
// A request that waits for a free stream (max_streams of READY) keeps its timeout and its signal
// (spec native-protocol.md section 3), against an in-process server that never answers a request.
import assert from "node:assert/strict";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { UnavailableError } from "../src/index.ts";
import { NativeClient } from "../src/native.ts";

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const f = Buffer.alloc(10 + body.length);
  f.writeUInt32BE(6 + body.length, 0);
  f[4] = op;
  f.writeUInt32BE(stream, 6);
  f.set(body, 10);
  return f;
}

/** READY with `max_streams` 1, AUTH_OK, then silence. */
async function silent(): Promise<net.Server> {
  // version, server name, max_frame (1 MiB), one option: max_streams = 1
  const lp = (t: string) => [t.length, ...Buffer.from(t)];
  const ready = Buffer.from([0, 1, ...lp("test"), 0, 16, 0, 0, 1, ...lp("max_streams"), ...lp("1")]);
  const server = net.createServer((s) => {
    s.once("data", () => {
      s.write(frame(0x02, 1, ready));
      s.write(frame(0x04, 1, Uint8Array.from([1, 116, 1, 112])));
      s.resume();
    });
    s.on("error", () => {});
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  return server;
}

test("the wait for a stream ends with the request's timeout and signal", { timeout: 15_000 }, async () => {
  const server = await silent();
  const port = (server.address() as AddressInfo).port;
  const n = (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null).timeout(5_000);
  const first = assert.rejects(n.get("Acct/A1"));
  try {
    const started = Date.now();
    await assert.rejects(n.get("Acct/A2", {}, { timeoutMs: 200 }), (e) => e instanceof UnavailableError);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    await assert.rejects(n.get("Acct/A3", {}, { signal: stop.signal }), { name: "AbortError" });
    assert.ok(Date.now() - started < 2_000, `${Date.now() - started} ms`);
  } finally {
    n.close();
    await first;
  }
  server.close();
});
