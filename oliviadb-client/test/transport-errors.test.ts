// SPDX-License-Identifier: Apache-2.0
/** The table of the spec's `transport-errors.md` (`conformance/transport-errors.json`), every row over
 *  every transport against `fault-server.ts` (OliviaDB/oliviadb#1009, #1013, #1014, #1015). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthenticationError,
  OliviaDbClient,
  OliviaDbError,
  OutcomeUnknownError,
  UnavailableError,
} from "../src/index.ts";
import { ReconnectingNativeClient } from "../src/native.ts";
import { certificate, closedPort, DETAIL, FaultServer } from "./fault-server.ts";

interface Want {
  retried: boolean;
  error: string;
  retryable: boolean;
}
interface Row extends Want {
  id: string;
  text: string[];
  transports: string[];
  by_request?: Record<string, Want>;
}
const TABLE = JSON.parse(readFileSync(new URL("./conformance/transport-errors.json", import.meta.url), "utf8")) as {
  rows: Row[];
};
const RETRY_FOR = 1200;
const TIMEOUT = 500;
const TLS_HTTP = [
  "closed-in-setup",
  "setup-timeout",
  "untrusted-cert",
  "wrong-name",
  "missing-ca-file",
  "tls-to-plain",
];
const TLS_NATIVE = ["untrusted-cert", "wrong-name", "missing-ca-file", "tls-to-plain"];
const AT_REQUEST = [
  "reset-after-send",
  "timeout-after-send",
  "refused-credential",
  "503-retry-after",
  "503-bare",
  "503-final",
];
const MISSING = "/nonexistent/oliviadb-ca.pem";

const dir = mkdtempSync(join(tmpdir(), "oliviadb-faults-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const certs = {
  server: certificate(dir, "server", "localhost"),
  other: certificate(dir, "other", "localhost"),
  name: certificate(dir, "name", "other.example"),
};

interface Setup {
  host: string;
  port: number;
  tls: boolean;
  ca?: string;
  nodes: [string, number][];
  bad?: FaultServer;
  good?: FaultServer;
  close(): void;
}

async function setup(fault: string, transport: string, pair: boolean): Promise<Setup> {
  const protocol = transport.startsWith("native") ? "native" : "http";
  const tls = (protocol === "http" ? TLS_HTTP : TLS_NATIVE).includes(fault);
  let ca: string | undefined;
  let serverCert: { pem: string; key: string } | undefined;
  if (tls) {
    serverCert = fault === "wrong-name" ? certs.name : certs.server;
    ca = fault === "untrusted-cert" ? certs.other.pem : fault === "missing-ca-file" ? MISSING : serverCert.pem;
  }
  let host = tls ? "localhost" : "127.0.0.1";
  let port = 1;
  let bad: FaultServer | undefined;
  if (fault === "unknown-host") host = "nonexistent.invalid";
  else if (fault === "refused") port = await closedPort();
  else {
    bad = await FaultServer.start(fault, protocol, serverCert);
    port = bad.port;
  }
  const nodes: [string, number][] = [[host, port]];
  let good: FaultServer | undefined;
  if (pair) {
    const goodCert = tls ? serverCert : undefined;
    good = await FaultServer.start("ok", protocol, goodCert);
    nodes.push([host, good.port]);
  }
  return {
    host,
    port,
    tls,
    ca,
    nodes,
    bad,
    good,
    close: () => {
      bad?.close();
      good?.close();
    },
  };
}

/** One request of the kind; what it threw. */
async function call(s: Setup, transport: string, request: string): Promise<unknown> {
  const body = { fields: { a: 1 } };
  const key = request === "keyed-write" ? "k1" : undefined;
  let http: OliviaDbClient | undefined;
  let native: ReconnectingNativeClient | undefined;
  try {
    if (transport === "http" || transport === "stream") {
      http = new OliviaDbClient({
        baseUrl: s.nodes.map(([h, p]) => `${s.tls ? "https" : "http"}://${h}:${p}`),
        apiKey: "k",
        caFile: s.ca,
        retryForMs: RETRY_FOR,
        retries: 1,
        timeoutMs: TIMEOUT,
      });
      if (transport === "stream") await (await http.changeStream(["Note/*"], "now", { startedWaitMs: 100 })).close();
      else if (request === "read") await http.request("GET", "/v1/aggregates/Note/n1");
      else if (key) await http.requestKeyed("POST", "/v1/aggregates/Note/n1", body, key);
      else await http.request("POST", "/v1/aggregates/Note/n1", body);
    } else {
      const nodes = s.nodes.map(([h, p]) => `${h}:${p}`);
      const retry = { retryForMs: RETRY_FOR, retries: 1 };
      native = s.tls
        ? ReconnectingNativeClient.tls(nodes, "token", "k", { caFile: s.ca }, TIMEOUT, retry)
        : ReconnectingNativeClient.tcp(nodes, "token", "k", TIMEOUT, retry);
      const o = { timeoutMs: TIMEOUT };
      if (request === "read") await native.get("Note/n1", {}, o);
      else await native.write("POST", "Note/n1", body, o, key);
    }
  } catch (e) {
    return e;
  } finally {
    http?.close();
    native?.close();
  }
  return undefined;
}

const CLASSES: Record<string, new (...a: never[]) => Error> = {
  unavailable: UnavailableError,
  "outcome-unknown": OutcomeUnknownError,
  authentication: AuthenticationError,
};

async function cell(row: Row, transport: string, request: string, pair: boolean): Promise<void> {
  const fault = row.id;
  const want: Want = row.by_request?.[request] ?? row;
  const s = await setup(fault, transport, pair);
  try {
    const t = performance.now();
    const e = await call(s, transport, request);
    const elapsed = performance.now() - t;
    assert.ok(elapsed < 8000, `took ${elapsed} ms: ${String(e)}`);
    if (pair) {
      const good = s.good!;
      if (want.retried) assert.ok(good.requests > 0, `the second address was not asked: ${String(e)}`);
      else if ((AT_REQUEST.includes(fault) && fault !== "refused-credential") || request === "plain-write")
        assert.equal(good.requests, 0, `the second address was asked: ${String(e)}`);
      else assert.ok(elapsed < RETRY_FOR + TIMEOUT, `not at once: ${String(e)}`);
      if (!want.retried && TLS_NATIVE.includes(fault)) {
        // Spec 2.1: each address once at most, no second round, and the failure stays final.
        for (const server of [s.bad, good])
          assert.ok((server?.connections ?? 0) <= 1, `a second round (${server?.connections}): ${String(e)}`);
        if (s.bad && (fault === "untrusted-cert" || fault === "wrong-name")) {
          assert.equal((e as OliviaDbError).retryable, false, String(e));
          assert.match(String(e), /certificate/);
        }
      }
      return;
    }
    assert.ok(e instanceof Error, "no error");
    if (s.bad) {
      const tried = AT_REQUEST.includes(fault) ? s.bad.requests : s.bad.connections;
      if (want.retried) assert.ok(tried > 1, `not retried (${elapsed} ms): ${e.message}`);
      else assert.ok(tried <= 1, `retried: ${e.message}`);
    } else if (want.retried) assert.ok(elapsed > RETRY_FOR * 0.6, `not retried: ${e.message}`);
    if (!want.retried) assert.ok(elapsed < RETRY_FOR + TIMEOUT, `not at once: ${e.message}`);
    if (want.error === "configuration") {
      assert.ok(!(e instanceof OliviaDbError), `a configuration error: ${e.constructor.name} ${e.message}`);
    } else {
      assert.ok(e instanceof CLASSES[want.error], `${want.error}: ${e.constructor.name} ${e.message}`);
      assert.equal((e as OliviaDbError).retryable, want.retryable, `retryable: ${e.message}`);
    }
    const values: Record<string, string> = {
      host: s.host,
      port: String(s.port),
      path: MISSING,
      detail: DETAIL,
      ca_option: "caFile",
    };
    for (const piece of row.text) {
      const wanted = piece.replace(/\{(\w+)\}/g, (_, k: string) => values[k]);
      assert.ok(e.message.toLowerCase().includes(wanted.toLowerCase()), `${wanted} in: ${e.message}`);
      if (piece === "{host}:{port}") assert.equal(e.message.split(wanted).length, 2, `once: ${e.message}`);
    }
    assert.ok(!e.message.trimEnd().endsWith(":"), e.message);
  } finally {
    s.close();
  }
}

for (const row of TABLE.rows) {
  for (const transport of row.transports) {
    // The native client of this library is asynchronous only.
    if (transport === "native-async") continue;
    const requests = transport === "stream" ? ["read"] : Object.keys(row.by_request ?? { read: 0 });
    for (const request of requests) {
      for (const pair of [false, true]) {
        if (pair && ["unknown-host", "missing-ca-file", "plain-to-tls"].includes(row.id)) continue;
        test(`${row.id}/${transport}/${request}${pair ? "/pair" : ""}`, () => cell(row, transport, request, pair));
      }
    }
  }
}

/** An address that refuses for a moment (a restart, a failover behind one address). */
for (const transport of ["http", "native", "stream"]) {
  test(`come-back/${transport}`, async () => {
    const port = await closedPort();
    const s: Setup = { host: "127.0.0.1", port, tls: false, nodes: [["127.0.0.1", port]], close: () => {} };
    let good: FaultServer | undefined;
    const started = new Promise<void>((r) =>
      setTimeout(() => {
        void FaultServer.start("ok", transport === "native" ? "native" : "http", undefined, port).then((g) => {
          good = g;
          r();
        });
      }, 400),
    );
    const e = await call(s, transport, "read");
    await started;
    try {
      assert.ok(good!.requests > 0, `not ridden out: ${String(e)}`);
    } finally {
      good!.close();
    }
  });
}

async function streamEnd(fault: string, retryable: boolean | undefined): Promise<void> {
  const s = await FaultServer.start(fault, "http");
  const c = new OliviaDbClient({ baseUrl: `http://127.0.0.1:${s.port}`, apiKey: "k", retryForMs: RETRY_FOR });
  try {
    const stream = await c.changeStream(["Note/*"], "now");
    await assert.rejects(
      async () => {
        await stream.events.next();
      },
      (e) => e instanceof OliviaDbError && e.retryable === retryable,
    );
    assert.equal((await stream.events.next()).done, true);
    assert.equal(s.requests, 1);
  } finally {
    c.close();
    s.close();
  }
}

test("stream-end/retryable", () => streamEnd("stream-error-retryable", true));
test("stream-end/final", () => streamEnd("stream-error-final", false));

// OliviaDB/oliviadb#659: a refusal of the second copy says nothing about the first.
for (const transport of ["http", "native"])
  test(`a keyed write whose resend is refused stays an unknown outcome (${transport})`, async () => {
    const s = await setup("lost-then-503-final", transport, false);
    try {
      const e = await call(s, transport, "keyed-write");
      assert.ok(e instanceof OutcomeUnknownError, String(e));
      assert.equal(s.bad!.requests, 2);
    } finally {
      s.close();
    }
  });

// OliviaDB/oliviadb#1230: once a copy of a write got 504 outcome-unknown (case a) or no answer
// (case b), retries that give up on 503 end as OutcomeUnknownError with the last refusal in text.
for (const fault of ["504-then-503", "lost-then-503"]) {
  test(`remember ${fault} ends as OutcomeUnknownError with last refusal`, async () => {
    const s = await FaultServer.start(fault, "http");
    const c = new OliviaDbClient({
      baseUrl: `http://127.0.0.1:${s.port}`,
      apiKey: "k",
      retries: 1,
      retryForMs: 100,
    });
    try {
      await assert.rejects(
        () => c.remember({ thread: "t", text: "x", step_id: "s1" }),
        (e: unknown) =>
          e instanceof OutcomeUnknownError && String(e).includes("standby behind: durable writes blocked"),
      );
      assert.ok(s.requests >= 2, `expected retries, saw ${s.requests}`);
    } finally {
      c.close();
      s.close();
    }
  });

  test(`keyed write http ${fault} ends as OutcomeUnknownError with last refusal`, async () => {
    const s = await FaultServer.start(fault, "http");
    const c = new OliviaDbClient({
      baseUrl: `http://127.0.0.1:${s.port}`,
      apiKey: "k",
      retries: 1,
      retryForMs: 100,
    });
    try {
      await assert.rejects(
        () => c.requestKeyed("POST", "/v1/aggregates/Note/n1", { fields: { a: 1 } }, "k1"),
        (e: unknown) =>
          e instanceof OutcomeUnknownError && String(e).includes("standby behind: durable writes blocked"),
      );
      assert.ok(s.requests >= 2, `expected retries, saw ${s.requests}`);
    } finally {
      c.close();
      s.close();
    }
  });

  test(`keyed txn native ${fault} ends as OutcomeUnknownError with last refusal`, async () => {
    const s = await FaultServer.start(fault, "native");
    const c = ReconnectingNativeClient.tcp([`127.0.0.1:${s.port}`], "token", "k", TIMEOUT, {
      retries: 1,
      retryForMs: 100,
    });
    try {
      await assert.rejects(
        () => c.txn({ idempotency_key: "pay-1", ops: [] }),
        (e: unknown) =>
          e instanceof OutcomeUnknownError && String(e).includes("standby behind: durable writes blocked"),
      );
      assert.ok(s.requests >= 2, `expected retries, saw ${s.requests}`);
    } finally {
      c.close();
      s.close();
    }
  });
}
