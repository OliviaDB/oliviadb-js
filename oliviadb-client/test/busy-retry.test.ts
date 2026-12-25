// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#262: the native client sends a request again while the server answers 503 `busy`
// (spec server-limits.md section 8: no worker was free, the request was not carried out, so a write is
// safe to send again), as the HTTP client does for 429/503. Against an in-process native server that
// speaks the handshake of spec native-protocol.md section 3 and answers a script.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { UnavailableError } from "../src/index.ts";
import { NativeClient } from "../src/native.ts";

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const b = Buffer.alloc(10 + body.length);
  b.writeUInt32BE(6 + body.length, 0);
  b[4] = op;
  b.writeUInt32BE(stream, 6);
  Buffer.from(body).copy(b, 10);
  return b;
}

/** u16 status, then the JSON as a length-prefixed (varint) string. */
function statusJson(status: number, v: object): Buffer {
  const j = Buffer.from(JSON.stringify(v));
  const len: number[] = [];
  for (let n = j.length; ; n >>= 7) {
    len.push(n > 127 ? (n & 127) | 128 : n);
    if (n <= 127) break;
  }
  return Buffer.concat([Buffer.from([status >> 8, status & 255]), Buffer.from(len), j]);
}

/** Answers the first `busy` requests 503 busy (an ERROR frame), the rest 200 `{"version":1,"results":[]}`. */
async function server(busy: number) {
  let requests = 0;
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
        if (f[0] !== 0x10) continue;
        const stream = f.readUInt32BE(2);
        requests++;
        if (requests <= busy) {
          const p = {
            type: "https://olivia-db.com/problems/busy",
            detail: "busy; retry",
            status: 503,
            retryable: true,
          };
          s.write(frame(0x14, stream, statusJson(503, p)));
        } else s.write(frame(0x13, stream, statusJson(200, { version: 1, results: [] })));
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    port: (srv.address() as net.AddressInfo).port,
    count: () => requests,
    close: () => {
      sockets.forEach((s) => s.destroy());
      srv.close();
    },
  };
}

test("a write answered 503 busy is sent again until it is carried out", async () => {
  const s = await server(2);
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null);
  try {
    const [st] = await c.txn({ ops: [] });
    assert.equal(st, 200);
    assert.equal(s.count(), 3);
  } finally {
    c.close();
    s.close();
  }
});

test("busyRetry(0) throws the busy answer at once", async () => {
  const s = await server(1);
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null).busyRetry(0);
  try {
    await assert.rejects(c.txn({ ops: [] }), (e: unknown) => e instanceof UnavailableError && e.status === 503);
    assert.equal(s.count(), 1);
  } finally {
    c.close();
    s.close();
  }
});

test("the pauses are drawn from their upper half, so that callers do not come back together", async (t) => {
  const real = globalThis.setTimeout;
  const seen: number[] = [];
  t.mock.method(Math, "random", () => 0);
  t.mock.method(globalThis, "setTimeout", (done: () => void, ms: number) => {
    if (ms >= 25 && ms <= 1000) seen.push(ms);
    return real(done, ms > 1000 ? ms : 1);
  });
  const s = await server(3);
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null);
  try {
    await c.txn({ ops: [] });
    assert.deepEqual(seen, [25, 50, 100]);
  } finally {
    c.close();
    s.close();
  }
});
