// SPDX-License-Identifier: Apache-2.0
// The native protocol client against a server built from the core (tools/test-server.sh:
// OLIVIADB_NATIVE_ADDR, OLIVIADB_API_KEY, and the HTTP server for the comparison, with the schema
// tools/sdk.olv). The rows, given as JSON by Rows.toJson, must be the HTTP answer to the same
// read; the typed accessors read the values the fixture wrote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Desc, NativeClient, NativeProtocolError, Node, parseType, trimmed, type Field } from "../src/native.ts";
import { OliviaDbError } from "../src/index.ts";
import { readFileSync } from "node:fs";
import * as tls from "node:tls";
import { createServer, type AddressInfo } from "node:net";

const addr = process.env.OLIVIADB_NATIVE_ADDR;
const skip = addr ? false : "OLIVIADB_NATIVE_ADDR not set";
const tlsOn = process.env.OLIVIADB_NATIVE_TLS === "1";

/** Over TLS with the server's certificate when the server serves it (test-server.sh). */
function connect(host: string, port: string): Promise<NativeClient> {
  const key = process.env.OLIVIADB_API_KEY!;
  return tlsOn
    ? NativeClient.connectTls(host, Number(port), "token", key, { caFile: process.env.OLIVIADB_CA_FILE })
    : NativeClient.connectTcp(host, Number(port), "token", key);
}

test(
  "TLS: the chain and the name are checked",
  { skip: tlsOn ? false : "the native protocol is not TLS here" },
  async () => {
    const [host, port] = addr!.split(":");
    const key = process.env.OLIVIADB_API_KEY!;
    (await connect(host, port)).close();
    // A CA that did not sign the server's certificate: the handshake fails.
    await assert.rejects(
      NativeClient.connectTls(host, Number(port), "token", key, { caFile: process.env.OLIVIADB_WRONG_CA_FILE }),
      /TLS handshake/,
    );
    // The right CA, another name than the certificate's: refused.
    await assert.rejects(
      NativeClient.connectTls(host, Number(port), "token", key, {
        caFile: process.env.OLIVIADB_CA_FILE,
        serverName: "other.example",
      }),
      /TLS handshake/,
    );
  },
);

/** A TLS server for one connection with the wrong certificate and the given ALPN list. */
async function alpnServer(protocols: string[]): Promise<tls.Server> {
  const srv = tls.createServer({
    cert: readFileSync(process.env.OLIVIADB_WRONG_CA_FILE!),
    key: readFileSync(process.env.OLIVIADB_WRONG_KEY_FILE!),
    ...(protocols.length ? { ALPNProtocols: protocols } : {}),
  });
  srv.on("secureConnection", (s) => s.once("data", () => s.destroy()));
  srv.on("tlsClientError", () => {});
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
  return srv;
}

test(
  "TLS: ALPN oliviadb/1 is offered and required",
  { skip: process.env.OLIVIADB_WRONG_KEY_FILE ? false : "no test key" },
  async () => {
    const opts = { caFile: process.env.OLIVIADB_WRONG_CA_FILE };
    const none = await alpnServer([]);
    try {
      const port = (none.address() as AddressInfo).port;
      await assert.rejects(NativeClient.connectTls("localhost", port, "token", "k", opts), /ALPN/);
    } finally {
      none.close();
    }
    const ok = await alpnServer(["oliviadb/1"]);
    try {
      const port = (ok.address() as AddressInfo).port;
      // The handshake succeeds; the server closes after the client's first frame.
      await assert.rejects(NativeClient.connectTls("localhost", port, "token", "k", opts), (e: Error) => {
        assert.ok(!/ALPN|TLS handshake/.test(e.message), e.message);
        return true;
      });
    } finally {
      ok.close();
    }
  },
);

test("admin JSON routes encode the native envelope", { timeout: 5000 }, async () => {
  const seen: Buffer[] = [];
  function frame(op: number, stream: number, body: Buffer): Buffer {
    const header = Buffer.alloc(10);
    header.writeUInt32BE(6 + body.length);
    header[4] = op;
    header.writeUInt32BE(stream, 6);
    return Buffer.concat([header, body]);
  }

  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 10 && buf.length >= 4 + buf.readUInt32BE()) {
        const end = 4 + buf.readUInt32BE();
        const stream = buf.readUInt32BE(6);
        if (buf[4] === 1) {
          socket.write(frame(2, stream, Buffer.from([0, 1, 4, 116, 101, 115, 116, 0, 16, 0, 0, 0])));
        } else if (buf[4] === 3) {
          socket.write(frame(4, stream, Buffer.from([1, 116, 1, 112])));
        } else if (buf[4] === 0x10) {
          seen.push(buf.subarray(10, end));
          socket.write(frame(0x13, stream, Buffer.concat([Buffer.from([0, 200, 11]), Buffer.from('{"ok":true}')])));
        }
        buf = buf.subarray(end);
      }
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const n = await NativeClient.connectTcp("127.0.0.1", (server.address() as AddressInfo).port, "token", "test");
    try {
      const id = "sha256:example";
      const replies = await Promise.all([
        n.layoutGet(id),
        n.adminLayouts(),
        n.adminLayouts(id),
        n.aggEraseSubject("Shelf", "S1"),
        n.aggEraseSubject("Shelf", "S1", "ae_state"),
        n.adminReport("stats"),
        n.adminReport("check"),
        n.memoryIndexPurge(),
      ]);
      assert.deepEqual(
        replies,
        Array.from({ length: 8 }, () => [200, { ok: true }]),
      );
      assert.deepEqual(
        seen,
        [
          [10, id, ""],
          [11, "", ""],
          [11, id, ""],
          [12, "", '{"aggregate":"Shelf","subject":"S1"}'],
          [12, "", '{"aggregate":"Shelf","subject":"S1","request_state":"ae_state"}'],
          [13, "", ""],
          [14, "", ""],
          [15, "", "{}"],
        ].map(([route, path, body]) => {
          const p = Buffer.from(String(path));
          const b = Buffer.from(String(body));
          return Buffer.concat([Buffer.from([Number(route), p.length]), p, Buffer.from([0, b.length]), b]);
        }),
      );
    } finally {
      n.close();
    }
  } finally {
    server.close();
  }
});

async function http(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(`${process.env.OLIVIADB_SERVER_URL}${path}`, {
    method,
    headers: {
      authorization: `Token ${process.env.OLIVIADB_API_KEY}`,
      accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  assert.ok(r.status < 300, `${r.status} ${t}`);
  return JSON.parse(t) as Record<string, unknown>;
}

test("a tree read that each cuts is the HTTP answer with its next", { skip }, async () => {
  // Core issue 84: the last ROWS frame sets flag bit 5 and carries the cut listings (spec
  // native-protocol.md section 6); a client that did not read it failed with P13.
  const [host, port] = addr!.split(":");
  const n = await connect(host, port);
  try {
    const shelf = `Shelf/c${process.pid}`;
    await http("POST", `/v1/aggregates/${shelf}`, { fields: { label: "Cut shelf", count: 1 } });
    for (let i = 1; i <= 3; i++) await http("POST", `/v1/aggregates/${shelf}/Log`, { fields: { note: `note ${i}` } });
    await http("POST", `/v1/aggregates/${shelf}/Book/1`, { fields: { title: "Book", price: "1.00" } });
    const rows = await n.get(shelf, { tree: "true", each: "2" });
    const viaHttp = await http("GET", `/v1/aggregates/${shelf}?tree=true&each=2`);
    assert.deepEqual(Object.keys(rows.cuts), [`${shelf}/Log`]);
    assert.deepEqual(rows.toJson(false), viaHttp);
    const whole = await n.get(shelf, { tree: "true", each: "3" });
    assert.deepEqual(whole.cuts, {});
    assert.equal("next" in (whole.toJson(false) as object), false);
  } finally {
    n.close();
  }
});

test("rows are the HTTP answer and fields read without JSON", { skip }, async () => {
  const [host, port] = addr!.split(":");
  const n = await connect(host, port);
  try {
    const s = `t${process.pid}`;
    const shelf = `Shelf/${s}`;
    await http("POST", `/v1/aggregates/${shelf}`, { fields: { label: "Native  shelf", count: 3 } });
    for (const [isbn, price] of [
      [`1${s}`, "12.50"],
      [`2${s}`, "-0.07"],
    ]) {
      await http("POST", `/v1/aggregates/${shelf}/Book/${isbn}`, { fields: { title: `Book ${isbn}`, price } });
    }
    await http("POST", `/v1/aggregates/${shelf}/Log`, { fields: { note: "first note" } });
    // A tree read: the rows are the HTTP answer.
    const rows = await n.get(shelf, { tree: "true" });
    assert.deepEqual(rows.toJson(false), await http("GET", `/v1/aggregates/${shelf}?tree=true`));
    // Typed accessors, from the frame's bytes.
    const prices: Array<[bigint, number]> = [];
    for (const node of rows.nodes()) {
      const d = node.desc;
      switch (d.typeName) {
        case "Shelf":
          assert.equal(node.str(d.field("label")!), "Native  shelf");
          assert.equal(node.int(d.field("count")!), 3n);
          assert.equal(node.depth, 0);
          assert.equal(node.segment(), s);
          break;
        case "Book": {
          const v = node.decimal(d.field("price")!)!;
          prices.push([v.unscaled, v.scale]);
          break;
        }
        case "Log":
          assert.equal(node.str(d.field("note")!), "first note");
          break;
        default:
          assert.fail(`type ${d.typeName}`);
      }
    }
    assert.deepEqual(prices, [
      [1250n, 2],
      [-7n, 2],
    ]);
    // A listing page with its next page, and the listing as the HTTP answer.
    const p1 = await n.get(`${shelf}/Book`, { limit: "1" });
    assert.deepEqual(p1.toJson(true), await http("GET", `/v1/aggregates/${shelf}/Book?limit=1`));
    assert.equal(p1.nodes().length, 1);
    const p2 = await n.get(`${shelf}/Book`, { limit: "1", after: p1.next! });
    assert.equal(p2.nodes()[0].segment(), `2${s}`);
    // Many requests at once on one connection.
    const counts = await Promise.all(Array.from({ length: 160 }, () => n.get(shelf).then((r) => r.nodes().length)));
    assert.equal(
      counts.reduce((a, b) => a + b, 0),
      160,
    );
    // An error: the HTTP status.
    await assert.rejects(n.get("Shelf/does-not-exist"), (e: unknown) => e instanceof OliviaDbError && e.status === 404);
    // A lookup: the record's root node and the indexed node's path.
    const root = (await n.lookup("book_by_isbn", { key: `1${s}` })).nodes()[0];
    assert.equal(root.desc.typeName, "Shelf");
    assert.equal(root.hit, `${shelf}/Book/1${s}`);
    // A write over the native protocol (acknowledged in JSON), read back.
    const [st] = await n.write("POST", `${shelf}/Book/3${s}`, { fields: { title: "Third", price: "1" } });
    assert.equal(st, 201);
    assert.equal((await n.get(`${shelf}/Book`)).nodes().length, 3);
  } finally {
    n.close();
  }
});

// spec/schema.md 6.2: under txn scope cross (profile sdk of tools/sdk.olv) one txn writes two
// shelves, all or none; the typed layer's Db.txn sends exactly this.
test("one transaction writes two records", { skip }, async () => {
  const [host, port] = addr!.split(":");
  const n = await connect(host, port);
  try {
    const [a, b] = [`Shelf/x${process.pid}`, `Shelf/y${process.pid}`];
    for (const s of [a, b]) await http("POST", `/v1/aggregates/${s}`, { fields: { label: "Cross", count: 1 } });
    const [st] = await n.txn({
      ops: [
        { op: "update", path: a, add: { count: -1 } },
        { op: "update", path: b, add: { count: 1 } },
      ],
    });
    assert.equal(st, 200);
    const count = async (s: string) => ((await http("GET", `/v1/aggregates/${s}`)).fields as { count: number }).count;
    assert.deepEqual([await count(a), await count(b)], [0, 2]);
    // The second shelf has no such book (404): the first shelf is not changed either.
    await assert.rejects(
      n.txn({
        ops: [
          { op: "update", path: a, add: { count: 5 } },
          { op: "update", path: `${b}/Book/0000000000000`, fields: { price: "1" } },
        ],
      }),
      (e: unknown) => e instanceof OliviaDbError && e.status === 404,
    );
    assert.equal(await count(a), 0);
  } finally {
    n.close();
  }
});

// Spec native-protocol.md section 6.3: fixed strings arrive trimmed; the rest follows them.
test("trimmed fixed strings read as their text", () => {
  const f = (number: number, t: string, tail: boolean, offset: number, length: number, shown: number): Field => ({
    number,
    name: `f${number}`,
    type: parseType(t),
    tail,
    offset,
    length,
    scale: 0,
    shown,
  });
  const fields = [
    f(1, "string(6)", false, 0, 6, 1),
    f(2, "int32", false, 6, 4, 1),
    f(3, "string(6)", false, 10, 6, 0),
    f(4, "text", true, 0, 0, 1),
  ];
  const d = new Desc("", "A", 0, false, [], 16, fields, [], new Map());
  // "ab" (stored "ab    "), the int -2, a hidden string (length 0), the text "xyz".
  const data = Uint8Array.from([2, 97, 98, 0xff, 0xff, 0xff, 0xfe, 0, 3, 120, 121, 122]);
  const n = new Node(d, 0, new Uint8Array(), data, trimmed(d, data), [], undefined, undefined, undefined, undefined);
  assert.equal(n.str(fields[0]), "ab");
  assert.equal(n.int(fields[1]), -2n);
  assert.equal(n.str(fields[2]), undefined);
  assert.equal(n.str(fields[3]), "xyz");
  // P13: a length above n, a value cut inside the fixed area.
  assert.throws(() => trimmed(d, Uint8Array.from([7, 97])), NativeProtocolError);
  assert.throws(() => trimmed(d, Uint8Array.from([2, 97, 98, 0, 0])), NativeProtocolError);
});

test("find is route 0x15 with by and key (spec native-protocol.md)", { timeout: 5000 }, async () => {
  const seen: Buffer[] = [];
  function frame(op: number, stream: number, body: Buffer): Buffer {
    const header = Buffer.alloc(10);
    header.writeUInt32BE(6 + body.length);
    header[4] = op;
    header.writeUInt32BE(stream, 6);
    return Buffer.concat([header, body]);
  }
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 10 && buf.length >= 4 + buf.readUInt32BE()) {
        const end = 4 + buf.readUInt32BE();
        const stream = buf.readUInt32BE(6);
        if (buf[4] === 1) {
          socket.write(frame(2, stream, Buffer.from([0, 1, 4, 116, 101, 115, 116, 0, 16, 0, 0, 0])));
        } else if (buf[4] === 3) {
          socket.write(frame(4, stream, Buffer.from([1, 116, 1, 112])));
        } else if (buf[4] === 0x10) {
          seen.push(buf.subarray(10, end));
          const j = '{"index":"i","results":[]}';
          socket.write(frame(0x13, stream, Buffer.concat([Buffer.from([0, 200, j.length]), Buffer.from(j)])));
        }
        buf = buf.subarray(end);
      }
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const n = await NativeClient.connectTcp("127.0.0.1", (server.address() as AddressInfo).port, "token", "test");
    try {
      assert.deepEqual(await n.find("Shelf/Book", ["isbn"], ["a,b"], { limit: "5" }), [
        200,
        { index: "i", results: [] },
      ]);
      assert.throws(() => n.find("Shelf", ["a", "b"], ["1"]), RangeError);
      const str = (t: string) => Buffer.concat([Buffer.from([t.length]), Buffer.from(t)]);
      const want = Buffer.concat([
        Buffer.from([0x15]),
        str("Shelf/Book"),
        Buffer.from([3]),
        ...["by", "isbn", "key", "a%2Cb", "limit", "5"].map(str),
        Buffer.from([0]),
      ]);
      assert.deepEqual(seen, [want]);
    } finally {
      n.close();
    }
  } finally {
    server.close();
  }
});
