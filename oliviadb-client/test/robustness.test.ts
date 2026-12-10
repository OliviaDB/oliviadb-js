// SPDX-License-Identifier: Apache-2.0
// What the clients do when the server refuses, does not answer, or goes away (OliviaDB/oliviadb#39,
// #41, #44, #51; the Java client's HttpRetryTest, NativeFailuresTest and NativePoolTest are the
// same cases), against in-process servers: HTTP nodes written here so that each answer of the
// network API's retry contract can be given on purpose, and a native server that speaks the
// handshake of spec native-protocol.md section 3 and answers as the test says.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { inspect } from "node:util";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConflictError,
  ForbiddenError,
  InvalidRequestError,
  NotFoundError,
  OliviaDbClient,
  OliviaDbError,
  OutcomeUnknownError,
  PreconditionFailedError,
  UnavailableError,
} from "../src/index.ts";
import { NativeClient, ReconnectingNativeClient } from "../src/native.ts";

type Handler = (n: number, req: http.IncomingMessage, res: http.ServerResponse) => void;

/** An HTTP node; `seen` counts the requests it got. */
async function node(h: Handler): Promise<{ url: string; seen: () => number; close: () => void }> {
  let n = 0;
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => h(n++, req, res));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen: () => n,
    close: () => {
      srv.closeAllConnections();
      srv.close();
    },
  };
}

const json = (res: http.ServerResponse, status: number, body: object) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const problem = (status: number, kind: string, more: object = {}) => ({
  type: `https://olivia-db.com/problems/${kind}`,
  title: "t",
  status,
  detail: "d",
  retryable: false,
  ...more,
});
const reset = (_n: number, req: http.IncomingMessage) => req.socket.destroy();

/** A URL where nothing listens. */
async function deadUrl(): Promise<string> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

const client = (urls: string | string[], more: object = {}) =>
  new OliviaDbClient({ baseUrl: urls, apiKey: "k", retries: 2, timeoutMs: 2000, ...more });

test("refusals are errors of a kind, with the problem's members", async () => {
  const members = {
    index: "by_name",
    existing: "Shelf/s1",
    grant: "g1",
    limit: 50,
    field: "label",
    target: "Customer/C1",
  };
  const cases: Array<[number, string, new (...a: never[]) => OliviaDbError]> = [
    [404, "not-found", NotFoundError],
    [409, "conflict", ConflictError],
    [412, "precondition-failed", PreconditionFailedError],
    [403, "forbidden", ForbiddenError],
    [422, "invalid-request", InvalidRequestError],
    [504, "outcome-unknown", OutcomeUnknownError],
  ];
  for (const [st, kind, cls] of cases) {
    const n = await node((_, _q, res) => json(res, st, problem(st, kind, members)));
    const e = await client(n.url)
      .request("POST", "/v1/txn", {})
      .then(
        () => assert.fail("no error"),
        (e: unknown) => e,
      );
    assert.ok(e instanceof cls, `${st}: ${String(e)}`);
    const o = e;
    assert.deepEqual(
      [o.index, o.existing, o.grant, o.limit, o.field, o.target],
      ["by_name", "Shelf/s1", "g1", 50, "label", "Customer/C1"],
    );
    assert.equal(n.seen(), 1, "not sent again");
    n.close();
  }
  // A member of another type is not read as the member.
  const n = await node((_, _q, res) => json(res, 409, problem(409, "conflict", { limit: { x: 1 }, index: 5 })));
  const e = (await client(n.url)
    .request("POST", "/v1/txn", {})
    .catch((x: unknown) => x)) as OliviaDbError;
  assert.ok(e instanceof ConflictError && e.limit === undefined && e.index === undefined);
  n.close();
});

test("a write that was sent and got no answer is outcome unknown and never goes to the next node", async () => {
  const a = await node(reset);
  const b = await node((_, _q, res) => json(res, 200, { results: [], version: 1 }));
  const c = client([a.url, b.url]);
  const e = await c.request("POST", "/v1/txn", {}).catch((x: unknown) => x);
  assert.ok(e instanceof OutcomeUnknownError, String(e));
  assert.equal(e.status, 504);
  assert.ok((e as Error).cause instanceof Error, "the transport failure is kept as the cause");
  assert.deepEqual([a.seen(), b.seen()], [1, 0]);
  a.close();
  b.close();
});

test("a read that got no answer goes to the next node", async () => {
  const a = await node(reset);
  const b = await node((_, _q, res) => json(res, 200, { path: "Shelf/s1", fields: {} }));
  const c = client([a.url, b.url]);
  assert.deepEqual(await c.request("GET", "/v1/aggregates/Shelf/s1"), { path: "Shelf/s1", fields: {} });
  assert.deepEqual([a.seen(), b.seen()], [1, 1]);
  a.close();
  b.close();
});

test("remember with a step id is sent again, without one it is not", async () => {
  const seen: Array<string | undefined> = [];
  const a = await node((n, req, res) => {
    seen.push(req.headers["idempotency-key"] as string | undefined);
    if (n === 0) req.socket.destroy();
    else json(res, 200, { wts: "1" });
  });
  // The first node loses the answer, the second answers: a step id makes the write safe to send again.
  const b = await node((_, _q, res) => json(res, 200, { wts: "1" }));
  const two = client([a.url, b.url]);
  assert.deepEqual(await two.remember({ thread: "t", text: "x", step_id: "s-1" }), { wts: "1" });
  assert.deepEqual(seen, ["s-1"]);
  assert.equal(b.seen(), 1);
  const lost = await node(reset);
  const other = await node((_, _q, res) => json(res, 200, { wts: "1" }));
  const e = await client([lost.url, other.url])
    .remember({ thread: "t", text: "x" })
    .catch((x: unknown) => x);
  assert.ok(e instanceof OutcomeUnknownError, String(e));
  assert.equal(other.seen(), 0);
  for (const n of [a, b, lost, other]) n.close();
});

test("a node that is down is passed over, and with no node left the failure is an OliviaDbError", async () => {
  const b = await node((_, _q, res) => json(res, 201, { path: "Shelf/s2", version: 6 }));
  const dead = await deadUrl();
  // A write that was not sent anywhere is safe to send to the next node.
  const r = await client([dead, b.url]).request("POST", "/v1/aggregates/Shelf", { fields: {} });
  assert.deepEqual(r, { path: "Shelf/s2", version: 6 });
  const e = await client(dead)
    .request("GET", "/v1/aggregates/Shelf/s1")
    .catch((x: unknown) => x);
  assert.ok(e instanceof UnavailableError, `not a TypeError: ${String(e)}`);
  assert.ok((e as Error).cause !== undefined);
  b.close();
});

test("a request that waits too long ends at the timeout", async () => {
  const a = await node(() => {});
  const t0 = Date.now();
  const e = await client(a.url, { timeoutMs: 200 })
    .request("POST", "/v1/txn", {})
    .catch((x: unknown) => x);
  assert.ok(e instanceof OutcomeUnknownError, String(e));
  assert.ok(Date.now() - t0 < 5000, "waited far too long");
  assert.equal(a.seen(), 1, "sent once");
  a.close();
});

test("a closed client refuses requests", async () => {
  const a = await node((_, _q, res) => json(res, 200, {}));
  const c = client(a.url);
  await c.request("GET", "/v1/x");
  c.close();
  await assert.rejects(c.request("GET", "/v1/x"), UnavailableError);
  assert.equal(a.seen(), 1);
  a.close();
});

test("caFile: a server with a certificate of its own is trusted, one that is not is refused", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-ca-"));
  try {
    try {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          join(dir, "k.pem"),
          "-out",
          join(dir, "c.pem"),
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost,IP:127.0.0.1",
        ],
        { stdio: "ignore" },
      );
    } catch {
      t.skip("openssl is not available");
      return;
    }
    const srv = https.createServer(
      { key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) },
      (_q, res) => json(res, 200, { ok: true }),
    );
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const url = `https://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
    const trusting = client(url, { caFile: join(dir, "c.pem") });
    assert.deepEqual(await trusting.request("GET", "/v1/x"), { ok: true });
    trusting.close();
    // Without the CA the platform's roots do not trust it: a failure of the client's own kind.
    writeFileSync(join(dir, "other.pem"), readFileSync(join(dir, "c.pem")));
    const e = await client(url)
      .request("GET", "/v1/x")
      .catch((x: unknown) => x);
    assert.ok(e instanceof OliviaDbError, String(e));
    srv.closeAllConnections();
    srv.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the native protocol ----

type Mode = "json409" | "error404" | "silent" | "close" | "ok" | "refuse503";

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const f = Buffer.alloc(10 + body.length);
  f.writeUInt32BE(6 + body.length, 0);
  f[4] = op;
  f[5] = 0;
  f.writeUInt32BE(stream, 6);
  f.set(body, 10);
  return f;
}

function statusBody(st: number, retryable?: boolean): Buffer {
  const j = Buffer.from(
    st < 300
      ? '{"ok":true}'
      : JSON.stringify({
          type: "https://olivia-db.com/problems/x",
          status: st,
          detail: "d",
          index: "by_name",
          limit: 50,
          ...(retryable === undefined ? {} : { retryable }),
        }),
  );
  const len: number[] = [];
  let n = j.length;
  for (;;) {
    const low = n & 0x7f;
    n >>= 7;
    len.push(n === 0 ? low : low | 0x80);
    if (n === 0) break;
  }
  return Buffer.concat([Buffer.from([st >> 8, st & 0xff]), Buffer.from(len), j]);
}

/** A native server: the n-th connection behaves as `mode(n)` says. */
async function nativeServer(mode: (n: number) => Mode) {
  const state = { connections: 0, requests: 0, sockets: [] as net.Socket[] };
  const srv = net.createServer((s) => {
    const m = mode(state.connections++);
    state.sockets.push(s);
    let buf = Buffer.alloc(0);
    let hello = 0;
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 4) return;
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) return;
        const f = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        const op = f[0];
        const stream = f.readUInt32BE(2);
        if (hello < 2) {
          if (++hello === 2) {
            const ready = Buffer.concat([Buffer.from([0, 1, 4]), Buffer.from("test"), Buffer.from([0, 0x10, 0, 0, 0])]);
            s.write(frame(0x02, 1, ready));
            s.write(frame(0x04, 1, Buffer.from([1, 0x74, 1, 0x70])));
          }
          continue;
        }
        if (op !== 0x10) continue;
        state.requests++;
        if (m === "json409") s.write(frame(0x13, stream, statusBody(409)));
        else if (m === "error404") s.write(frame(0x14, stream, statusBody(404)));
        else if (m === "ok") s.write(frame(0x13, stream, statusBody(200)));
        else if (m === "close") s.destroy();
        else if (m === "refuse503") {
          // A refusal by the server (nothing was applied), then the connection ends.
          s.write(frame(0x14, stream, statusBody(503, false)));
          s.end();
        }
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    state,
    dropConnections: () => state.sockets.splice(0).forEach((s) => s.destroy()),
    close: () => {
      state.sockets.forEach((s) => s.destroy());
      srv.close();
    },
  };
}

test("native: a JSON frame with an error status and an ERROR frame are the same error", async () => {
  for (const [mode, cls] of [
    ["json409", ConflictError],
    ["error404", NotFoundError],
  ] as const) {
    const s = await nativeServer(() => mode);
    const c = await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k");
    c.keepalive(null);
    const e = await c.write("POST", "Shelf/x", {}).catch((x: unknown) => x);
    assert.ok(e instanceof cls, `${mode}: ${String(e)}`);
    assert.equal(e.index, "by_name");
    assert.equal(e.limit, 50);
    const t = await c.txn({}).catch((x: unknown) => x);
    assert.ok(t instanceof cls, `${mode}: ${String(t)}`);
    c.close();
    s.close();
  }
});

test("native: a request that gets no answer ends at the timeout", async () => {
  const s = await nativeServer(() => "silent");
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null).timeout(300);
  const t0 = Date.now();
  const e = await c.write("POST", "Shelf/x", {}).catch((x: unknown) => x);
  assert.ok(e instanceof OutcomeUnknownError && /300 ms/.test(e.message), String(e));
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(s.state.requests, 1, "sent once");
  const r = await c.get("Shelf/x").catch((x: unknown) => x);
  assert.ok(r instanceof UnavailableError, String(r));
  assert.ok(!c.closed);
  c.close();
  s.close();
});

test("native: a write whose connection ended is outcome unknown, a request on an ended connection is unavailable", async () => {
  const s = await nativeServer(() => "close");
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null);
  const e = await c.write("POST", "Shelf/x", {}).catch((x: unknown) => x);
  assert.ok(e instanceof OutcomeUnknownError, String(e));
  const u = await c.write("POST", "Shelf/x", {}).catch((x: unknown) => x);
  assert.ok(u instanceof UnavailableError, String(u));
  s.close();
});

test("native: a reconnecting client replaces a connection that ended; a read goes again, a sent write never does", async () => {
  const s = await nativeServer(() => "ok");
  const c = new ReconnectingNativeClient(async () =>
    (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null),
  );
  assert.equal((await c.write("POST", "Shelf/x", {}))[0], 200);
  s.dropConnections(); // a restart
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await c.write("POST", "Shelf/y", {}))[0], 200);
  assert.deepEqual([s.state.connections, s.state.requests], [2, 2]);
  c.close();
  await assert.rejects(c.write("POST", "Shelf/z", {}), UnavailableError);
  s.close();

  // The first connection ends while the request waits: a read is sent again on the second.
  const r = await nativeServer((n) => (n === 0 ? "close" : "error404"));
  const rc = new ReconnectingNativeClient(async () =>
    (await NativeClient.connectTcp("127.0.0.1", r.port, "token", "k")).keepalive(null),
  );
  await assert.rejects(rc.get("Shelf/x"), NotFoundError);
  assert.deepEqual([r.state.connections, r.state.requests], [2, 2]);
  rc.close();
  r.close();

  // A write that was sent and got no answer is not sent again.
  const w = await nativeServer((n) => (n === 0 ? "close" : "ok"));
  const wc = new ReconnectingNativeClient(async () =>
    (await NativeClient.connectTcp("127.0.0.1", w.port, "token", "k")).keepalive(null),
  );
  await assert.rejects(wc.write("POST", "Shelf/x", {}), OutcomeUnknownError);
  assert.equal(w.state.requests, 1);
  assert.equal((await wc.write("POST", "Shelf/y", {}))[0], 200);
  assert.deepEqual([w.state.connections, w.state.requests], [2, 2]);
  wc.close();
  w.close();
});

test("native: a write the server refused (503, not retryable) is not sent again after the connection ended", async () => {
  // The server answers 503 retryable:false and ends the connection: the client must not take the
  // ended connection for a request that never left (it was answered).
  for (let i = 0; i < 20; i++) {
    const r = await nativeServer((n) => (n === 0 ? "refuse503" : "ok"));
    const rc = new ReconnectingNativeClient(async () =>
      (await NativeClient.connectTcp("127.0.0.1", r.port, "token", "k")).keepalive(null),
    );
    await assert.rejects(rc.write("POST", "Shelf/x", {}), UnavailableError);
    await new Promise((x) => setTimeout(x, 30));
    assert.equal(r.state.requests, 1, "the refused write was sent again");
    rc.close();
    r.close();
  }
});

test("native: a refusal without retryable is thrown, one marked retryable goes again, on a connection that ended", async () => {
  // Deterministic: the connection reports itself ended when the refusal arrives (as it does when
  // the server answers and closes at once), so only the error's own mark can decide.
  for (const [retryable, want] of [
    [false, 1],
    [true, 2],
  ] as const) {
    let sent = 0;
    const ended = {
      closed: true,
      close: () => {},
      write: async () => {
        sent++;
        throw new UnavailableError(503, { type: "unavailable", detail: "refused", retryable });
      },
    } as unknown as NativeClient;
    const rc = new ReconnectingNativeClient(async () => ended);
    await assert.rejects(rc.write("POST", "Shelf/x", {}), UnavailableError);
    assert.equal(sent, want, `retryable ${retryable}`);
    rc.close();
  }
});

test("native: nodes are tried in order and no node is a failure of the client's kind", async () => {
  const up = await nativeServer(() => "ok");
  const dead = await deadUrl();
  const dp = Number(dead.split(":").pop());
  const c = ReconnectingNativeClient.tcp([`127.0.0.1:${dp}`, `127.0.0.1:${up.port}`], "token", "k");
  assert.equal((await c.write("POST", "Shelf/x", {}))[0], 200);
  assert.equal(up.state.connections, 1);
  c.close();
  const none = ReconnectingNativeClient.tcp([`127.0.0.1:${dp}`], "token", "k");
  await assert.rejects(none.write("POST", "Shelf/x", {}), UnavailableError);
  up.close();
});

test("the credential is not shown by printing or serializing the client", () => {
  const c = new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k-very-secret-key" });
  const t = new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", token: "tok-very-secret-token" });
  for (const x of [c, t]) {
    for (const text of [inspect(x, { depth: 10, showHidden: true }), JSON.stringify(x)])
      assert.ok(!/very-secret/.test(text), text);
  }
  c.close();
  t.close();
});

test("a CA file without a PEM certificate is refused, and ca does not go with a custom fetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-ca-"));
  try {
    const bad = join(dir, "not-a-ca.pem");
    writeFileSync(bad, "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
    const empty = join(dir, "empty.pem");
    writeFileSync(empty, "");
    for (const f of [bad, empty]) {
      assert.throws(
        () => new OliviaDbClient({ baseUrl: "https://127.0.0.1:1", apiKey: "k", caFile: f }),
        /no PEM certificate/,
      );
      await assert.rejects(NativeClient.connectTls("127.0.0.1", 1, "token", "k", { caFile: f }), /no PEM certificate/);
    }
    assert.throws(
      () => new OliviaDbClient({ baseUrl: "https://127.0.0.1:1", apiKey: "k", ca: "x", fetch: globalThis.fetch }),
      /custom fetch/,
    );
    assert.throws(
      () => new OliviaDbClient({ baseUrl: "https://127.0.0.1:1", apiKey: "k", caFile: bad, fetch: globalThis.fetch }),
      /custom fetch/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
