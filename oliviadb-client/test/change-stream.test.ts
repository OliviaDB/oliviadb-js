// SPDX-License-Identifier: Apache-2.0
// The change stream (spec sdk-dsl.md 8, OliviaDB/oliviadb#333): credit granted as records are read,
// no credit to a server that does none, and the named error of a position that expired. In-process
// peers that answer as the spec says (native-protocol.md 3: READY, CHANGE 0x15, CREDIT 0x23).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { once } from "node:events";
import { OliviaDbError, PositionExpired } from "../src/index.ts";
import { NativeClient } from "../src/native.ts";

function lp(s: string): Buffer {
  return Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]);
}

function frame(op: number, stream: number, body: Buffer): Buffer {
  const h = Buffer.alloc(10);
  h.writeUInt32BE(6 + body.length, 0);
  h[4] = op;
  h.writeUInt32BE(stream, 6);
  return Buffer.concat([h, body]);
}

async function server(features: string, changes: number) {
  const seen: Array<{ op: number; body: Buffer }> = [];
  let sock: Socket | undefined;
  const srv = createServer((s) => {
    sock = s;
    let buf = Buffer.alloc(0);
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const n = 4 + buf.readUInt32BE(0);
        const op = buf[4];
        const stream = buf.readUInt32BE(6);
        const body = Buffer.from(buf.subarray(10, n));
        buf = buf.subarray(n);
        seen.push({ op, body });
        if (op === 0x03) {
          // AUTH: READY (version 1, server, max frame, options) and AUTH_OK.
          const ready = Buffer.concat([
            Buffer.from([0, 1]),
            lp("test"),
            Buffer.from([0, 16, 0, 0, 1]),
            lp("features"),
            lp(features),
          ]);
          s.write(Buffer.concat([frame(0x02, 1, ready), frame(0x04, 1, Buffer.concat([lp("t"), lp("p")]))]));
        } else if (op !== 0x01 && op !== 0x23 && op !== 0x20) {
          for (let i = 0; i < changes; i++) s.write(frame(0x15, stream, Buffer.from([0])));
        }
      }
    });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  return {
    port: (srv.address() as AddressInfo).port,
    seen,
    close: () => {
      sock?.destroy();
      srv.close();
    },
  };
}

const pause = () => new Promise((r) => setTimeout(r, 200));
const grants = (seen: Array<{ op: number; body: Buffer }>) => seen.filter((f) => f.op === 0x23).map((f) => [...f.body]);
const request = (seen: Array<{ op: number; body: Buffer }>) => seen[2].body.toString("latin1");

test("credit is the buffer and is given back as records are read", async () => {
  const srv = await server("limits,watch.start-ack", 8);
  const c = await NativeClient.connectTcp("127.0.0.1", srv.port, "token", "k");
  try {
    const it = c.changes(["Note/*"], "now", { buffer: 4 });
    await it.next();
    assert.ok(request(srv.seen).includes("\x06credit\x014"), "the request states the credit");
    await pause();
    assert.deepEqual(grants(srv.seen), [], "one record is less than half of the buffer");
    await it.next();
    await pause();
    assert.deepEqual(grants(srv.seen), [[2]]);
    await it.return(undefined);
  } finally {
    c.close();
    srv.close();
  }
});

test("a server without credit is not sent it", async () => {
  const srv = await server("limits", 4);
  const c = await NativeClient.connectTcp("127.0.0.1", srv.port, "token", "k");
  try {
    const it = c.changes(["Note/*"], "now", { buffer: 2 });
    for (let i = 0; i < 4; i++) await it.next();
    assert.ok(!request(srv.seen).includes("credit"));
    await pause();
    assert.deepEqual(grants(srv.seen), []);
    await it.return(undefined);
  } finally {
    c.close();
    srv.close();
  }
});

test("410 position-expired is PositionExpired with the positions", () => {
  const e = OliviaDbError.of(410, {
    type: "https://olivia-db.com/problems/gone",
    status: 410,
    reason: "position-expired",
    position: "agg_1",
    oldest_position: "agg_9",
  });
  assert.ok(e instanceof PositionExpired);
  assert.deepEqual([e.position, e.oldestPosition], ["agg_1", "agg_9"]);
});
