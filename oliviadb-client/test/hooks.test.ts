// SPDX-License-Identifier: Apache-2.0
// Retry hook and the OpenTelemetry source (OliviaDB/oliviadb#111). What is sent again is what the
// client's own retry contract says (a retryable answer, an unreachable node); the header an
// OpenTelemetry propagator writes is W3C Trace Context 3.2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, UnavailableError, otelTraceparent, type RetryEvent } from "../src/index.ts";
import { ReconnectingNativeClient } from "../src/native.ts";

const problem = (status: number, kind: string, retryable: boolean) =>
  new Response(JSON.stringify({ type: kind, title: "t", status, detail: "d", retryable }), {
    status,
    headers: { "retry-after": "0" },
  });

test("onRetry is told of each resend, with the cause, and a hook that throws changes nothing", async () => {
  let n = 0;
  const fetch: typeof globalThis.fetch = () =>
    Promise.resolve(++n < 3 ? problem(503, "unavailable", true) : new Response("{}", { status: 200 }));
  const seen: RetryEvent[] = [];
  const c = new OliviaDbClient({
    baseUrl: "http://a.invalid",
    apiKey: "k",
    fetch,
    onRetry: [
      () => {
        throw new Error("hook");
      },
      (e) => seen.push(e),
    ],
  });
  await c.request("GET", "/v1/aggregates/Customer/C1");
  assert.deepEqual(
    seen.map((e) => [e.protocol, e.method, e.attempt, e.pathTemplate]),
    [
      ["http", "GET", 1, "/v1/aggregates/Customer/{key}"],
      ["http", "GET", 2, "/v1/aggregates/Customer/{key}"],
    ],
  );
  assert.ok(seen.every((e) => e.error instanceof UnavailableError));
});

test("a node that cannot be reached is a retry on the next one, at once", async () => {
  const fetch: typeof globalThis.fetch = (url) =>
    typeof url === "string" && url.startsWith("http://down.invalid")
      ? Promise.reject(
          new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }),
        )
      : Promise.resolve(new Response("{}", { status: 200 }));
  const seen: RetryEvent[] = [];
  const c = new OliviaDbClient({
    baseUrl: ["http://down.invalid", "http://up.invalid"],
    apiKey: "k",
    fetch,
    onRetry: (e) => seen.push(e),
  });
  await c.request("GET", "/v1/x");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].waitMs, 0);
});

test("onReconnected hears a connect that failed, with the failures before it", async () => {
  // One attempt per call: the hook hears each connect.
  const rc = new ReconnectingNativeClient(() => Promise.reject(new Error("down")), { retryForMs: 0, retries: 0 });
  const seen: Array<[number, boolean]> = [];
  rc.onReconnected((e) => seen.push([e.failures, e.error !== undefined]));
  await assert.rejects(rc.get("Shelf/x"), UnavailableError);
  await assert.rejects(rc.get("Shelf/x"), UnavailableError);
  assert.deepEqual(seen, [
    [0, true],
    [1, true],
  ]);
  rc.close();
});

test("otelTraceparent writes the active context with the propagator", () => {
  const tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  const ctx = { active: true };
  const api = {
    context: { active: () => ctx },
    propagation: {
      inject: (c: never, carrier: Record<string, string>) => {
        if (c === (ctx as never)) carrier.traceparent = tp;
      },
    },
  };
  assert.equal(otelTraceparent(api)(), tp);
  const none = { context: api.context, propagation: { inject: () => {} } };
  assert.equal(otelTraceparent(none)(), undefined);
});

// OliviaDB/oliviadb#319: a 429's `Retry-After` is whole seconds (at least 1); `retry-after-ms` is the
// exact wait, which the client sleeps; the first 429 is logged at WARNING, once.
test("a 429 waits the exact retry-after-ms and the first is warned about", async () => {
  let n = 0;
  const fetch: typeof globalThis.fetch = () =>
    Promise.resolve(
      ++n < 3
        ? new Response(
            JSON.stringify({ type: "rate-limited", title: "t", status: 429, detail: "d", retryable: true }),
            { status: 429, headers: { "retry-after": "1", "retry-after-ms": "30" } },
          )
        : new Response("{}", { status: 200 }),
    );
  const seen: RetryEvent[] = [];
  const c = new OliviaDbClient({ baseUrl: "http://a.invalid", apiKey: "k", fetch, onRetry: (e) => seen.push(e) });
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
  const t0 = Date.now();
  try {
    await c.request("GET", "/v1/aggregates/Customer/C1");
  } finally {
    console.warn = warn;
  }
  assert.ok(Date.now() - t0 < 900, "slept the whole second");
  assert.deepEqual(
    seen.map((e) => e.waitMs),
    [30, 30],
  );
  assert.equal(warnings.filter((w) => w.includes("429")).length, 1, "only the first is warned about");
});
