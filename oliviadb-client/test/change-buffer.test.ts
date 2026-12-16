// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#310: the client-side queue of a change stream is bounded. A reader that does
// not read while the server sends more frames than `highWaterMark` gets the frames kept, then
// an `OliviaDbError` 503 `change buffer full`, and the client sends CANCEL for the stream (spec
// native-protocol.md section 3, opcodes REQUEST 0x10, CHANGE 0x15, CANCEL 0x20). The protocol has
// no per-stream credit, so the bound is the client's own.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { OliviaDbError } from "../src/index.ts";
import { CHANGE_BUFFER, NativeClient } from "../src/native.ts";

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const b = Buffer.alloc(10 + body.length);
  b.writeUInt32BE(6 + body.length, 0);
  b[4] = op;
  b.writeUInt32BE(stream, 6);
  Buffer.from(body).copy(b, 10);
  return b;
}

/** A native server that completes the handshake and answers the first REQUEST with `sent` CHANGE frames. */
async function server(sent: number) {
  const seen: number[] = [];
  const sockets: net.Socket[] = [];
  const srv = net.createServer((s) => {
    sockets.push(s);
    let buf = Buffer.alloc(0);
    let hello = 0;
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
        const f = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + f.length);
        if (hello < 2) {
          if (++hello === 2) {
            const ready = Buffer.concat([Buffer.from([0, 1, 4]), Buffer.from("test"), Buffer.from([0, 0x10, 0, 0, 0])]);
            s.write(frame(0x02, 1, ready));
            s.write(frame(0x04, 1, Buffer.from([1, 0x74, 1, 0x70])));
          }
          continue;
        }
        seen.push(f[0]);
        if (f[0] === 0x10) {
          const stream = f.readUInt32BE(2);
          s.write(Buffer.concat(Array.from({ length: sent }, () => frame(0x15, stream, Buffer.from([0])))));
        }
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    port: (srv.address() as net.AddressInfo).port,
    seen,
    close: () => {
      sockets.forEach((s) => s.destroy());
      srv.close();
    },
  };
}

test("a change stream's queue is bounded: the frames kept, then 503 change buffer full, and CANCEL", async () => {
  const srv = await server(50);
  const c = await NativeClient.connectTcp("127.0.0.1", srv.port, "token", "k");
  try {
    const it = c.changes(["Shelf"], "now", { highWaterMark: 10 });
    assert.ok((await it.next()).done === false, "the first change");
    // The reader reads nothing while the other 49 frames arrive.
    await new Promise((r) => setTimeout(r, 200));
    let kept = 0;
    let err: unknown;
    try {
      for (;;) {
        const r = await it.next();
        if (r.done) break;
        kept++;
      }
    } catch (e) {
      err = e;
    }
    assert.equal(kept, 10, "the frames within the bound are delivered");
    assert.ok(err instanceof OliviaDbError, String(err));
    assert.equal(err.status, 503);
    assert.match(err.message, /change buffer full/);
    assert.ok(srv.seen.includes(0x20), "the client cancelled the stream");
  } finally {
    c.close();
    srv.close();
  }
});

test("the default bound is documented and applies without an option", async () => {
  assert.equal(CHANGE_BUFFER, 4096);
  const srv = await server(CHANGE_BUFFER + 100);
  const c = await NativeClient.connectTcp("127.0.0.1", srv.port, "token", "k");
  try {
    const it = c.changes(["Shelf"], "now");
    await it.next();
    await new Promise((r) => setTimeout(r, 300));
    let kept = 0;
    await assert.rejects(async () => {
      for (;;) {
        const r = await it.next();
        if (r.done) return;
        kept++;
      }
    }, /change buffer full/);
    assert.equal(kept, CHANGE_BUFFER);
  } finally {
    c.close();
    srv.close();
  }
});
