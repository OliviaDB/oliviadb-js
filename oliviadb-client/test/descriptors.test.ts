// SPDX-License-Identifier: Apache-2.0
// What a NativeClient does with descriptors (spec native-protocol.md section 5), against an
// in-process server that writes chosen frames in one chunk, so that every frame reaches the
// client before any request task has run:
// * DESCRIBE, then the ROWS of two requests that use it, then UNDESCRIBE (the server evicted it
//   once the results ended): both answers decode, each with the descriptors held when its frame
//   arrived. A client that looked a descriptor up when the answer is read would find none.
// * ROWS of a descriptor that arrives before its DESCRIBE is a broken stream (P10): the client
//   says so and closes the connection.
// The DESCRIBE and ROWS bodies are the seed of test/fuzz.test.ts (descriptor 1, one node).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { NativeClient } from "../src/native.ts";

const SEED = Buffer.from(
  "000096015a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a04416363740441636374000100000102696409737472696e67283629000662696e617279180301046e616d650a737472696e672831302900000a0001020762616c616e63650d646563696d616c2831382c3229000a08020103066f70656e656404646174650012040001000001000705456e74727901002d050000000000000009044163637401000841303030303100011203416e6e000000000000303900004a38000000",
  "hex",
);
const dn = SEED.readUInt16BE(1);
const DESCRIBE_BODY = SEED.subarray(3, 3 + dn);
const ROWS_BODY = SEED.subarray(3 + dn + 3, 3 + dn + 3 + SEED.readUInt16BE(3 + dn + 1));

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const f = Buffer.alloc(10 + body.length);
  f.writeUInt32BE(6 + body.length, 0);
  f[4] = op;
  f.writeUInt32BE(stream, 6);
  f.set(body, 10);
  return f;
}

/** A server for one connection: after `requests` REQUEST frames it writes `script(streams)` in one chunk. */
async function server(requests: number, script: (streams: number[]) => Buffer[]): Promise<number> {
  const srv = net.createServer((s) => {
    srv.close();
    let buf = Buffer.alloc(0);
    let frames = 0;
    const streams: number[] = [];
    s.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const len = buf.readUInt32BE(0);
        const op = buf[4];
        const stream = buf.readUInt32BE(6);
        buf = buf.subarray(4 + len);
        frames++;
        if (frames === 2) {
          s.write(frame(0x02, 1, Uint8Array.from([0, 1, 4, 116, 101, 115, 116, 0, 0x10, 0, 0, 0])));
          s.write(frame(0x04, 1, Uint8Array.from([1, 116, 1, 112])));
        } else if (op === 0x10) {
          streams.push(stream);
          if (streams.length === requests) s.write(Buffer.concat(script(streams)));
        }
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  return (srv.address() as AddressInfo).port;
}

const DESCRIBE = 0x11;
const ROWS = 0x12;
const UNDESCRIBE = 0x17;

test("each answer decodes with the descriptors held when its frame arrived", async () => {
  const port = await server(2, ([a, b]) => [
    frame(DESCRIBE, a, DESCRIBE_BODY),
    frame(ROWS, a, ROWS_BODY),
    frame(ROWS, b, ROWS_BODY),
    frame(UNDESCRIBE, b, Uint8Array.from([1])),
  ]);
  const n = (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null);
  try {
    const [ra, rb] = await Promise.all([n.get("Acct/A00001"), n.get("Acct/A00001")]);
    const [x, y] = [ra, rb].map((r) => {
      const nodes = r.nodes();
      assert.equal(nodes.length, 1);
      return nodes[0].toJson("", true);
    });
    assert.deepEqual(x, y);
    assert.match(JSON.stringify(x), /Ann/);
  } finally {
    n.close();
  }
});

test("rows that arrive before their descriptor are a protocol error P10 and close the connection", async () => {
  const port = await server(1, ([a]) => [frame(ROWS, a, ROWS_BODY), frame(DESCRIBE, a, DESCRIBE_BODY)]);
  const n = (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null);
  try {
    const r = await n.get("Acct/A00001");
    assert.throws(() => r.nodes(), /descriptor 1 not held \(protocol error P10\)/);
  } finally {
    n.close();
  }
});
