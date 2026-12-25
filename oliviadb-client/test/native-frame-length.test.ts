// SPDX-License-Identifier: Apache-2.0
// A frame longer than the connection accepts is refused at its header, before its body arrives
// (spec native-protocol.md section 2, "The length a client accepts"; OliviaDB/oliviadb#968),
// against an in-process server that announces a length and sends no body.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as net from "node:net";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { NativeClient } from "../src/native.ts";

const READY = 0x02;
const AUTH_OK = 0x04;
const REQUEST = 0x10;
const ROWS = 0x12;
const CHANGE = 0x15;
const JSON_FRAME = 0x13;

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const f = Buffer.alloc(10 + body.length);
  f.writeUInt32BE(6 + body.length, 0);
  f[4] = op;
  f.writeUInt32BE(stream, 6);
  f.set(body, 10);
  return f;
}

/** The header of a frame of `size` bytes in all, with no body. */
function header(op: number, stream: number, size: number): Buffer {
  const f = frame(op, stream, new Uint8Array(0));
  f.writeUInt32BE(size - 4, 0);
  return f;
}

/** A server that answers the handshake with `max_frame` and the first REQUEST with `reply`. */
async function server(maxFrame: number, reply: (stream: number) => Buffer, chunk = 1 << 30): Promise<number> {
  const ready = Buffer.from([0, 1, 4, 116, 101, 115, 116, 0, 0, 0, 0, 0]);
  ready.writeUInt32BE(maxFrame, 7);
  const srv = net.createServer((s) => {
    srv.close();
    let buf = Buffer.alloc(0);
    let frames = 0;
    s.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const len = buf.readUInt32BE(0);
        const op = buf[4];
        const stream = buf.readUInt32BE(6);
        buf = buf.subarray(4 + len);
        if (++frames === 2) {
          s.write(frame(READY, 1, ready));
          s.write(frame(AUTH_OK, 1, Uint8Array.from([1, 116, 1, 112])));
        } else if (op === REQUEST) {
          const out = reply(stream);
          let at = 0;
          const next = () => {
            if (at >= out.length) return;
            s.write(out.subarray(at, (at += chunk)), () => setImmediate(next));
          };
          next();
        }
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  return (srv.address() as AddressInfo).port;
}

async function refused(maxFrame: number, reply: (stream: number) => Buffer, why = /max_frame/): Promise<void> {
  const port = await server(maxFrame, reply);
  const n = (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null);
  try {
    await assert.rejects(n.get("Acct/A00001"), why);
    assert.equal(n.closed, true);
  } finally {
    n.close();
  }
}

const MIB = 1 << 20;

test("a frame above max_frame is refused at its header", { timeout: 10_000 }, async () => {
  await refused(MIB, (s) => header(JSON_FRAME, s, MIB + 1));
  await refused(4 * MIB, (s) => header(JSON_FRAME, s, 4 * MIB + 1));
  await refused(MIB, (s) => header(ROWS, s, 0xffff_ffff));
});

test("a server's smaller max_frame does not go below the default", { timeout: 10_000 }, async () => {
  await refused(4096, (s) => header(JSON_FRAME, s, MIB + 1), /at most 1048576/);
});

test("a CHANGE and a result's last ROWS frame may be four times as long", { timeout: 10_000 }, async () => {
  await refused(MIB, (s) => header(CHANGE, s, 4 * MIB + 1), /at most 4194304/);
  await refused(MIB, (s) => header(ROWS, s, 4 * MIB + 1), /at most 4194304/);
});

test("frames that arrive in pieces are joined", { timeout: 10_000 }, async () => {
  const cases = JSON.parse(readFileSync(new URL("conformance/native-refusals.json", import.meta.url), "utf8")).cases;
  const { describe, rows } = cases.find((c: { name: string }) => c.name === "valid");
  const DESCRIBE = 0x11;
  for (const chunk of [1, 3, 11, 64]) {
    const port = await server(
      MIB,
      (s) =>
        Buffer.concat([frame(DESCRIBE, s, Buffer.from(describe, "hex")), frame(ROWS, s, Buffer.from(rows, "hex"))]),
      chunk,
    );
    const n = (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null);
    try {
      assert.equal((await n.get("Acct/A00001")).nodes().length, 1);
    } finally {
      n.close();
    }
  }
});
