// SPDX-License-Identifier: Apache-2.0
// Regression tests for OliviaDB/oliviadb#956 (OliviaDbContainer label + reapDeadContainers), and #957 (closed NativeClient non-retryable).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as net from "node:net";
import { ConnectionClosedError } from "../src/index.ts";
import { NativeClient } from "../src/native.ts";
import { CONTAINER_LABEL, OliviaDbContainer } from "../src/testing.ts";

test("OliviaDbContainer attaches org.olivia-db.testing label in createArgs (#956)", () => {
  const db = new OliviaDbContainer("ghcr.io/oliviadb/oliviadb:0.6.7");
  const args = db.createArgs(21100, 21101);
  const idx = args.indexOf("--label");
  assert.ok(idx >= 0, `expected --label in createArgs: ${args.join(" ")}`);
  const val = args[idx + 1];
  assert.match(val, new RegExp(`^${CONTAINER_LABEL.replaceAll(".", "\\.")}=[^/]*/${process.pid}-[0-9a-f]+$`));
});

test("closed NativeClient rejects with retryable=false and names ReconnectingNativeClient (#957)", async () => {
  // Minimal native handshake stub that accepts HELLO -> READY, AUTH -> AUTH_OK, then closes.
  const srv = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 10) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) break;
        const op = buf[4];
        const stream = buf.readUInt32BE(6);
        buf = buf.subarray(4 + len);
        const send = (rop: number, body: Buffer) => {
          const out = Buffer.alloc(10 + body.length);
          out.writeUInt32BE(6 + body.length, 0);
          out[4] = rop;
          out[5] = 0;
          out.writeUInt32BE(stream, 6);
          body.copy(out, 10);
          sock.write(out);
        };
        if (op === 0x01) {
          // READY
          send(0x02, Buffer.from([0, 1, 0, 0, 16, 0, 0, 0])); // version, server, max_frame, no options
        } else if (op === 0x03) {
          // AUTH_OK: empty tenant, principal
          send(0x04, Buffer.from([0, 0]));
          // Close the server side immediately after auth to simulate a server restart/drop.
          setTimeout(() => sock.destroy(), 20);
        }
      }
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as net.AddressInfo).port;
  try {
    const client = await NativeClient.connectTcp("127.0.0.1", port, "token", "k");
    // Wait for server destroy to propagate.
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(client.closed, true);
    await assert.rejects(
      () => client.get("Shelf", { limit: "1" }),
      (e: unknown) => {
        assert.ok(e instanceof ConnectionClosedError, `expected ConnectionClosedError, got ${String(e)}`);
        assert.equal(e.retryable, false, `closed NativeClient must have retryable=false: ${e.message}`);
        assert.match(e.message, /ReconnectingNativeClient/);
        return true;
      },
    );
  } finally {
    srv.close();
  }
});
