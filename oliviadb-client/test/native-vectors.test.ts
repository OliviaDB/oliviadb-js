// SPDX-License-Identifier: Apache-2.0
// The byte-level vectors of the native protocol (OliviaDB/oliviadb#437): conformance/native-frames.json,
// kept here as a copy because CI has no checkout of the specification. The bytes were written from
// the specification by an encoder of its own (conformance/native_frame_vectors.py in oliviadb-spec).
// The copy's hash is pinned; change the file and the hash together when the specification's file
// changes. The client's codecs are not exported, so the vectors go through a NativeClient against an
// in-process server that writes the vectors' frames (READY, AUTH_OK, DESCRIBE, ROWS, CHANGE) and
// records the REQUEST frames the client writes. The DL/I frames are not read here: this client has
// no DL/I frames.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { NativeClient } from "../src/native.ts";

const PINNED = "b616bddf8dd83edb98dc04c323bfb6e9f2f798be87ead12cdad34ed2466d305c";
const raw = readFileSync(new URL("./conformance/native-frames.json", import.meta.url));
assert.equal(
  createHash("sha256").update(raw).digest("hex"),
  PINNED,
  "the copy differs from the specification's file: update both",
);
type Vec = { name: string; op: number; flags: number; stream: number; body: string; bytes: string };
const doc = JSON.parse(raw.toString("utf8")) as { version: number; messages: Vec[]; frames: Vec[] };
assert.equal(doc.version, 1, "a conformance version this client does not know");

function vec(name: string): Vec {
  const v = [...doc.messages, ...doc.frames].find((m) => m.name === name);
  assert.ok(v, `no vector ${name}`);
  return v;
}

/** The vector's frame as the specification gives it, on the stream the client chose. */
function at(name: string, stream: number): Buffer {
  const b = Buffer.from(vec(name).bytes, "hex");
  b.writeUInt32BE(stream, 6);
  return b;
}

/** A server for one connection: the vectors' READY and AUTH_OK answer HELLO and AUTH; after `requests`
 *  REQUEST frames it writes `script(streams)` in one chunk. The REQUEST bodies it saw are in `seen`. */
async function server(requests: number, script: (streams: number[]) => Buffer[], seen: Buffer[]): Promise<number> {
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
        const body = Buffer.from(buf.subarray(10, 4 + len));
        buf = buf.subarray(4 + len);
        frames++;
        if (frames === 2) {
          s.write(at("ready", 1));
          s.write(at("auth-ok", 1));
        } else if (op === 0x10) {
          seen.push(body);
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

async function connect(port: number): Promise<NativeClient> {
  return (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null);
}

test("the requests the client writes are the vectors' bytes", async () => {
  const seen: Buffer[] = [];
  const port = await server(1, ([a]) => [at("describe", a), at("rows-last", a)], seen);
  const n = await connect(port);
  try {
    await n.get("Account/A1", { limit: "2" });
  } finally {
    n.close();
  }
  assert.equal(seen[0].toString("hex"), vec("request-get").body);
});

test("DESCRIBE and ROWS decode as the vectors say", async () => {
  const port = await server(
    3,
    ([a, b, c]) => [
      // a result in two frames: the first has the more bit (base present), the last has version, next and cuts
      at("describe", a),
      at("rows-first", a),
      at("rows-last", a),
      at("rows-search", b),
      at("rows-lookup", c),
    ],
    [],
  );
  const n = await connect(port);
  try {
    const [r1, r2, r3] = await Promise.all([n.get("Account"), n.get("Account/A1"), n.get("Account/A9")]);
    // Frame 1 and 2 of the first result: two nodes in key order, then the head of the last frame.
    const nodes = r1.nodes();
    assert.equal(nodes.length, 2);
    const d = nodes[0].desc;
    assert.deepEqual(
      d.fields.map((f) => [f.number, f.name, f.typeText, f.tail, f.offset, f.length, f.scale, f.shown]),
      [
        [1, "name", "string(4)", false, 0, 4, 0, 1],
        [2, "ssn", "string(4)", false, 4, 4, 0, 2],
        [3, "balance", "decimal(18,2)", false, 8, 10, 2, 1],
      ],
    );
    assert.equal(d.typePath, "Account");
    assert.equal(Buffer.from(nodes[0].key).toString("hex"), "010041310001");
    assert.equal(nodes[0].str(d.field("name")!), "Ann");
    assert.deepEqual(nodes[0].decimal(d.field("balance")!), { unscaled: 1234567n, scale: 2 });
    assert.deepEqual(nodes[1].lists, ["Entry"]);
    assert.equal(nodes[1].json(d.field("ssn")!), "***");
    assert.equal(r1.version, 100n);
    assert.equal(r1.next, "A2");
    assert.deepEqual(r1.cuts, { "Account/A1/Entry": "7" });
    // SEARCH: tokens, parent and score.
    assert.equal(r2.tokens, 42n);
    const s = r2.nodes()[0];
    assert.equal(s.parent, "Account/A1");
    assert.equal(s.score, 1.5);
    // LOOKUP: async state, a node with a hit, a path-only entry.
    assert.deepEqual(r3.appliedThrough, { through: 55n, caughtUp: true });
    const es = [...r3.entries()];
    assert.equal(es.length, 2);
    assert.equal("node" in es[0] && es[0].node.hit, "Account/A1/Entry/1");
    assert.deepEqual(es[1], { path: "Account/A9", hitPath: "Account/A9/Entry/2" });
  } finally {
    n.close();
  }
});

test("change records decode as the vectors say", async () => {
  const port = await server(
    1,
    ([a]) => [at("describe", a), at("change-insert", a), at("change-replace", a), at("change-erased", a), at("end", a)],
    [],
  );
  const n = await connect(port);
  try {
    const got: unknown[] = [];
    for await (const c of n.changes(["Account"], "now")) got.push(c.toJson());
    const key = "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf";
    const j = got as Array<Record<string, any>>;
    assert.deepEqual(
      j.map((c) => [c.position, c.op, c.key, Number(c.version)]),
      [
        ["p1", "insert", key, 7],
        ["p2", "replace", key, 8],
        ["p3", "delete", key, 9],
      ],
    );
    assert.deepEqual([j[0].before !== undefined, j[0].after.name], [false, "Ann"]);
    assert.deepEqual([j[1].before.name, j[1].after.name], ["Ann", "Ann"]);
    assert.deepEqual([j[2].erased, j[2].path, j[2].type, j[2].node_key], [true, "Account/A1", "Account", { id: "A1" }]);
  } finally {
    n.close();
  }
});
