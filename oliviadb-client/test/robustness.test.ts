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
  type RememberArgs,
  UnavailableError,
} from "../src/index.ts";
import { NativeClient, ReconnectingNativeClient } from "../src/native.ts";

type Handler = (n: number, req: http.IncomingMessage, res: http.ServerResponse) => void;

/** An HTTP node; `seen` counts the requests it got. */
async function node(h: Handler): Promise<{ url: string; seen: () => number; close: () => void }> {
  let n = 0;
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      // Asked once before the first write (txnid.test.ts): not one of the requests counted.
      if (req.url === "/v1/capabilities") return json(res, 200, { features: [], limits: {} });
      h(n++, req, res);
    });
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

test("a refusal says which operation it came from and why (op_index, reason: spec native-protocol.md 4.11)", async () => {
  const n = await node((_, _q, res) =>
    json(res, 409, {
      ...problem(409, "conflict", { index: "by_name", existing: "Shelf/s1" }),
      op_index: 2,
      reason: "unique-index",
    }),
  );
  const e = (await client(n.url)
    .request("POST", "/v1/txn", {})
    .catch((x: unknown) => x)) as OliviaDbError;
  assert.ok(e instanceof ConflictError);
  assert.equal(e.opIndex, 2);
  assert.equal(e.reason, "unique-index");
  n.close();
  // Members of another type, a negative place and an absent member are not read.
  const m = await node((_, _q, res) => json(res, 409, { ...problem(409, "conflict", {}), op_index: -1, reason: 7 }));
  const f = (await client(m.url)
    .request("POST", "/v1/txn", {})
    .catch((x: unknown) => x)) as OliviaDbError;
  assert.equal(f.opIndex, undefined);
  assert.equal(f.reason, undefined);
  m.close();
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
    // A JavaScript caller can still leave step_id out: the client sends no idempotency key then.
    .remember({ thread: "t", text: "x" } as unknown as RememberArgs)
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

test("a failover that takes longer than a few attempts is waited for", async () => {
  // Issue 158: the primary is dead, the standby answers 503 retryable (naming it) until it is
  // promoted; three rounds gave up before the promotion.
  const dead = await deadUrl();
  let okAt = Date.now() + 1500;
  const b = await node((_n, _req, res) => {
    if (Date.now() < okAt) {
      res.setHeader("oliviadb-primary", dead);
      res.setHeader("retry-after", "0");
      json(res, 503, problem(503, "unavailable", { retryable: true }));
    } else json(res, 200, { ok: true });
  });
  assert.deepEqual(await client([dead, b.url], { retries: 3 }).request("GET", "/v1/x"), { ok: true });
  // `retryForMs: 0` is the count alone, which gives up first.
  okAt = Date.now() + 1500;
  await assert.rejects(client([dead, b.url], { retries: 1, retryForMs: 0 }).request("GET", "/v1/x"), UnavailableError);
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

type Mode = "json409" | "error404" | "silent" | "close" | "ok" | "refuse503" | "slow";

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
async function nativeServer(mode: (n: number) => Mode, limits: { maxFrame?: number; maxStreams?: number } = {}) {
  const state = { connections: 0, requests: 0, inflight: 0, peak: 0, sockets: [] as net.Socket[] };
  const maxFrame = Buffer.alloc(4);
  maxFrame.writeUInt32BE(limits.maxFrame ?? 1 << 20);
  const options =
    limits.maxStreams === undefined
      ? Buffer.from([0])
      : Buffer.concat([
          Buffer.from([1, 11]),
          Buffer.from("max_streams"),
          Buffer.from([String(limits.maxStreams).length]),
          Buffer.from(String(limits.maxStreams)),
        ]);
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
            const ready = Buffer.concat([Buffer.from([0, 1, 4]), Buffer.from("test"), maxFrame, options]);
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
        else if (m === "slow") {
          // 200 after 40 ms; 429 for a request over READY's max_streams.
          const now = ++state.inflight;
          state.peak = Math.max(state.peak, now);
          setTimeout(() => {
            state.inflight--;
            const over = limits.maxStreams !== undefined && now > limits.maxStreams;
            s.write(frame(0x13, stream, statusBody(over ? 429 : 200)));
          }, 40);
        } else if (m === "close") s.destroy();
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

test("native: a request larger than max_frame is refused locally and the connection goes on", async () => {
  // Issue 175: the server closed the connection on it; the caller was told "outcome unknown".
  const s = await nativeServer(() => "ok", { maxFrame: 4096 });
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null);
  const e = await c.write("POST", "Shelf/x", { memo: "x".repeat(10_000) }).catch((x: unknown) => x);
  assert.ok(e instanceof OliviaDbError && e.status === 413 && !(e instanceof OutcomeUnknownError), String(e));
  assert.equal(s.state.requests, 0, "nothing was sent");
  assert.ok(!c.closed);
  assert.deepEqual((await c.write("POST", "Shelf/x", {}))[1], { ok: true });
  c.close();
  s.close();
});

test("native: requests in flight stay within the max_streams of READY", async () => {
  // Issue 176: more requests than max_streams were sent and the excess was answered 429.
  const s = await nativeServer(() => "slow", { maxStreams: 2 });
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null);
  const all = await Promise.all(Array.from({ length: 8 }, () => c.write("POST", "Shelf/x", {})));
  assert.deepEqual(new Set(all.map((r) => r[0])), new Set([200]));
  assert.ok(s.state.peak <= 2, `${s.state.peak} requests in flight at once`);
  assert.equal(s.state.requests, 8);
  c.close();
  s.close();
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

test("native: a request's own timeoutMs and signal (#109): a read throws the reason, a sent write is outcome unknown", async () => {
  const s = await nativeServer(() => "silent");
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null).timeout(60_000);
  const t0 = Date.now();
  const e = await c.write("POST", "Shelf/x", {}, { timeoutMs: 100 }).catch((x: unknown) => x);
  assert.ok(e instanceof OutcomeUnknownError && /100 ms/.test(e.message), String(e));
  assert.ok(Date.now() - t0 < 5000);
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("caller gave up")), 50);
  const r = await c.get("Shelf/x", {}, { signal: ac.signal }).catch((x: unknown) => x);
  assert.ok(r instanceof Error && r.message === "caller gave up", String(r));
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 50);
  const w = await c.write("POST", "Shelf/y", {}, { signal: ac2.signal }).catch((x: unknown) => x);
  assert.ok(w instanceof OutcomeUnknownError && /aborted by the caller/.test(w.message), String(w));
  assert.equal(s.state.requests, 3, "each request sent once");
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
    // One resend is all the policy allows here: by default a retryable refusal goes again for 15 s.
    const rc = new ReconnectingNativeClient(async () => ended, { retries: 1, retryForMs: 0 });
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

test("native: a node that never answers the handshake is given up at the connect timeout (#159)", async () => {
  // net.connect had no timeout and the handshake waited for ever: a node that accepts and says
  // nothing held the client and the second node was never tried.
  const held: net.Socket[] = [];
  const mute = net.createServer((s) => held.push(s));
  await new Promise<void>((r) => mute.listen(0, "127.0.0.1", r));
  const mp = (mute.address() as net.AddressInfo).port;
  try {
    const t0 = Date.now();
    const e = await NativeClient.connectTcp("127.0.0.1", mp, "token", "k", 400).catch((x: unknown) => x);
    assert.ok(e instanceof Error && /within 400 ms/.test(e.message), String(e));
    assert.ok(Date.now() - t0 < 5000);
    const live = await nativeServer(() => "ok");
    const t1 = Date.now();
    const c = ReconnectingNativeClient.tcp([`127.0.0.1:${mp}`, `127.0.0.1:${live.port}`], "token", "k", 400);
    assert.equal((await c.write("POST", "Shelf/x", {}))[0], 200);
    assert.ok(Date.now() - t1 < 5000);
    // The connection made is not cut at the connect timeout.
    await new Promise((r) => setTimeout(r, 600));
    assert.equal((await c.write("POST", "Shelf/y", {}))[0], 200);
    assert.equal(live.state.connections, 1);
    c.close();
    live.close();
  } finally {
    for (const s of held) s.destroy();
    mute.close();
  }
});

test("native: connect failures are UnavailableError and an AbortSignal ends a connect (#106)", async () => {
  // A node that accepts and says nothing: the timeout is an UnavailableError, not a plain Error.
  const held: net.Socket[] = [];
  const mute = net.createServer((s) => held.push(s));
  await new Promise<void>((r) => mute.listen(0, "127.0.0.1", r));
  const mp = (mute.address() as net.AddressInfo).port;
  try {
    const late = await NativeClient.connectTcp("127.0.0.1", mp, "token", "k", 300).catch((x: unknown) => x);
    assert.ok(late instanceof UnavailableError && late.retryable, String(late));
    // Nothing listens on a port that was just freed: the refusal is an UnavailableError too.
    const free = net.createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const fp = (free.address() as net.AddressInfo).port;
    await new Promise((r) => free.close(r));
    const refused = await NativeClient.connectTcp("127.0.0.1", fp, "token", "k").catch((x: unknown) => x);
    assert.ok(refused instanceof UnavailableError, String(refused));
    // An abort ends the connect at once, with the signal's reason, without waiting for the timeout.
    const ac = new AbortController();
    const t0 = Date.now();
    const p = NativeClient.connectTcp("127.0.0.1", mp, "token", "k", 60_000, ac.signal).catch((x: unknown) => x);
    setTimeout(() => ac.abort(new Error("stop")), 100);
    const aborted = await p;
    assert.ok(aborted instanceof Error && aborted.message === "stop", String(aborted));
    assert.ok(Date.now() - t0 < 5000);
    // Already aborted: no connection is made.
    const pre = await NativeClient.connectTcp(
      "127.0.0.1",
      mp,
      "token",
      "k",
      60_000,
      AbortSignal.abort(new Error("pre")),
    ).catch((x: unknown) => x);
    assert.ok(pre instanceof Error && pre.message === "pre", String(pre));
  } finally {
    for (const s of held) s.destroy();
    mute.close();
  }
});

test("native: a reconnecting client waits longer after each failed connect (#106)", async () => {
  // Nothing listens on this port: every connect is refused. The waits are 0, 50 and 100 ms.
  const free = net.createServer();
  await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
  const fp = (free.address() as net.AddressInfo).port;
  await new Promise((r) => free.close(r));
  const c = ReconnectingNativeClient.tcp([`127.0.0.1:${fp}`], "token", "k", 1000);
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) await assert.rejects(c.get("Shelf/x"), UnavailableError);
  assert.ok(Date.now() - t0 >= 140, `three failed connects took ${Date.now() - t0} ms`);
  c.close();
});

test(
  "native: ReconnectingNativeClient.tls connects over TLS to the live server (#106)",
  {
    skip:
      process.env.OLIVIADB_NATIVE_ADDR && process.env.OLIVIADB_NATIVE_TLS === "1"
        ? false
        : "the native protocol is not TLS here",
  },
  async () => {
    const c = ReconnectingNativeClient.tls(
      [process.env.OLIVIADB_NATIVE_ADDR!],
      "token",
      process.env.OLIVIADB_API_KEY!,
      { caFile: process.env.OLIVIADB_CA_FILE },
    );
    await assert.rejects(c.get("Shelf/does-not-exist"), (e: { status?: number }) => e.status === 404);
    c.close();
  },
);
