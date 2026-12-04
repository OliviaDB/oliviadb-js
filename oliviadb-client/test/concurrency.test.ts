// SPDX-License-Identifier: Apache-2.0
// What the documentation of NativeClient, OliviaDbClient and Db promises about concurrency and
// lifecycle.
//
// Against an in-process server that speaks the handshake of spec native-protocol.md section 3
// (HELLO and AUTH, then READY and AUTH_OK) and answers each REQUEST with a JSON frame: a quiet
// connection sends PING (section 3, "Clients send PING to keep a quiet connection open"), close()
// rejects later requests, and a request on a connection the server closed rejects at once.
// Against the live server (tools/test-server.sh): many requests in flight at once on one client
// (transactions and reads, each on records of its own), every answer the one for its request.
// Every wait is bounded.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { NativeClient } from "../src/native.ts";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path } from "../src/dsl.ts";

const LIMIT_MS = 10_000;

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const f = Buffer.alloc(10 + body.length);
  f.writeUInt32BE(6 + body.length, 0);
  f[4] = op;
  f.writeUInt32BE(stream, 6);
  f.set(body, 10);
  return f;
}

/** What the server saw, in order: "request", "ping", "eof". */
class Seen {
  private items: string[] = [];
  private waiting: Array<(s: string) => void> = [];
  push(s: string): void {
    const w = this.waiting.shift();
    if (w) w(s);
    else this.items.push(s);
  }
  next(): Promise<string> {
    const s = this.items.shift();
    if (s !== undefined) return Promise.resolve(s);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`the server saw nothing within ${LIMIT_MS} ms`)), LIMIT_MS);
      this.waiting.push((v) => {
        clearTimeout(t);
        res(v);
      });
    });
  }
}

/** A server for one connection; `closeAtOnce`: it closes right after AUTH_OK. */
async function server(closeAtOnce: boolean): Promise<{ port: number; seen: Seen }> {
  const seen = new Seen();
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
        frames++;
        if (frames === 2) {
          // READY: version 1, server name, max_frame, no options; AUTH_OK: tenant, principal.
          s.write(frame(0x02, 1, Uint8Array.from([0, 1, 4, 116, 101, 115, 116, 0, 0x10, 0, 0, 0])));
          s.write(frame(0x04, 1, Uint8Array.from([1, 116, 1, 112])));
          if (closeAtOnce) {
            s.end();
            seen.push("eof");
          }
        } else if (op === 0x10) {
          seen.push("request");
          const json = Buffer.from('{"ok":true}');
          s.write(frame(0x13, stream, Buffer.concat([Buffer.from([0, 200, json.length]), json])));
        } else if (op === 0x21) {
          seen.push("ping");
        }
      }
    });
    s.on("end", () => {
      if (!closeAtOnce) seen.push("eof");
    });
    s.on("error", () => {});
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  return { port: (srv.address() as AddressInfo).port, seen };
}

test("a quiet connection sends PING", async () => {
  const { port, seen } = await server(false);
  const n = await NativeClient.connectTcp("127.0.0.1", port, "token", "k");
  n.keepalive(50);
  assert.equal(await seen.next(), "ping");
  n.close();
});

test("close() rejects later requests and ends the connection", async () => {
  const { port, seen } = await server(false);
  const n = (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null);
  assert.deepEqual(await n.write("POST", "Shelf/x", {}), [200, { ok: true }]);
  assert.equal(await seen.next(), "request");
  n.close();
  assert.equal(n.closed, true);
  await assert.rejects(n.write("POST", "Shelf/x", {}), /closed by the client/);
  assert.equal(await seen.next(), "eof");
});

test("a request on a connection the server closed rejects", async () => {
  const { port, seen } = await server(true);
  const n = await NativeClient.connectTcp("127.0.0.1", port, "token", "k");
  assert.equal(await seen.next(), "eof");
  const t0 = Date.now();
  while (!n.closed) {
    assert.ok(Date.now() - t0 < LIMIT_MS, "the client did not notice the closed connection");
    await new Promise((r) => setImmediate(r));
  }
  await assert.rejects(n.write("POST", "Shelf/x", {}), /closed/);
});

// ---- many requests in flight on one client, against the live server ----

const WORKERS = 8;
const ROUNDS = 25;
const url = process.env.OLIVIADB_SERVER_URL;
const addr = process.env.OLIVIADB_NATIVE_ADDR;

function runTag(): string {
  return ((Date.now() ^ process.pid) >>> 0).toString(16).padStart(8, "0");
}

/** WORKERS async workers at once, each ROUNDS rounds one after another. */
async function inParallel(work: (w: number, r: number) => Promise<void>): Promise<void> {
  await Promise.all(
    Array.from({ length: WORKERS }, async (_, w) => {
      for (let r = 0; r < ROUNDS; r++) await work(w, r);
    }),
  );
}

test(
  "one NativeClient serves many requests at once",
  { skip: addr ? false : "OLIVIADB_NATIVE_ADDR not set" },
  async () => {
    const [host, port] = addr!.split(":");
    const key = process.env.OLIVIADB_API_KEY!;
    const n =
      process.env.OLIVIADB_NATIVE_TLS === "1"
        ? await NativeClient.connectTls(host, Number(port), "token", key, { caFile: process.env.OLIVIADB_CA_FILE })
        : await NativeClient.connectTcp(host, Number(port), "token", key);
    const db = new Db(n);
    const run = runTag();
    try {
      await inParallel(async (w, r) => {
        const id = `${run}n${w.toString(16)}${String(r).padStart(2, "0")}`;
        const label = `w${w} r${r}`;
        const isbn = `${id}b`;
        const [st] = await n.txn({
          ops: [
            { op: "insert", path: `Shelf/${id}`, fields: { label, count: r } },
            { op: "insert", path: `Shelf/${id}/Book/${isbn}`, fields: { title: label, price: "1.00" } },
          ],
        });
        assert.equal(st, 200);
        const [rows, node, hit] = await Promise.all([
          n.get(`Shelf/${id}`, { tree: "true" }),
          db.getUntyped(Path.root("Shelf").key(id)),
          n.lookup("book_by_isbn", { key: isbn }),
        ]);
        const tree = rows.toJson(false) as {
          fields: { label: string };
          children: { Book: Array<{ fields: { title: string } }> };
        };
        assert.equal(tree.fields.label, label);
        assert.equal(tree.children.Book[0].fields.title, label);
        assert.equal(node.fields.label, label);
        assert.equal(Number(node.fields.count), r);
        assert.equal(hit.nodes()[0].segment(), id);
      });
    } finally {
      n.close();
    }
  },
);

test(
  "one OliviaDbClient serves many requests at once",
  { skip: url ? false : "OLIVIADB_SERVER_URL not set" },
  async () => {
    const c = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
    const db = new Db(c);
    const run = runTag();
    await inParallel(async (w, r) => {
      const id = `${run}h${w.toString(16)}${String(r).padStart(2, "0")}`;
      const label = `w${w} r${r}`;
      await c.request("POST", "/v1/txn", {
        ops: [
          { op: "insert", path: `Shelf/${id}`, fields: { label, count: r } },
          { op: "insert", path: `Shelf/${id}/Log`, fields: { note: label } },
        ],
      });
      const [tree, node] = await Promise.all([
        c.request<{ fields: { label: string }; children: { Log: Array<{ fields: { note: string } }> } }>(
          "GET",
          `/v1/aggregates/Shelf/${id}?tree=true`,
        ),
        db.getUntyped(Path.root("Shelf").key(id)),
      ]);
      assert.equal(tree.fields.label, label);
      assert.equal(tree.children.Log[0].fields.note, label);
      assert.equal(Number(node.fields.count), r);
    });
  },
);
