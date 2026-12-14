// SPDX-License-Identifier: Apache-2.0
// Tracing hooks (OliviaDB/oliviadb#111): a W3C `traceparent` (Trace Context 3.2) asked of a
// function for each request, sent as the HTTP header and as the native request's `traceparent`
// parameter (spec native-protocol.md section 4); `onRequest` is told once of each call when it ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { NotFoundError, OliviaDbClient, newTraceparent, pathTemplate, type RequestEvent } from "../src/index.ts";
import { NativeClient } from "../src/native.ts";

const shape = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/;

test("newTraceparent has the W3C shape and is fresh each time", () => {
  assert.match(newTraceparent(), shape);
  assert.ok(newTraceparent(true).endsWith("-01"));
  assert.ok(newTraceparent().endsWith("-00"));
  assert.notEqual(newTraceparent(), newTraceparent());
});

test("the HTTP client asks for a traceparent per request and tells the hook once per call", async () => {
  const sent: Array<string | null> = [];
  const events: RequestEvent[] = [];
  let n = 0;
  const fetch: typeof globalThis.fetch = (_url, init) => {
    sent.push(new Headers(init?.headers).get("traceparent"));
    return Promise.resolve(
      sent.length === 3
        ? new Response(JSON.stringify({ type: "not-found", detail: "no" }), { status: 404 })
        : new Response("{}", { status: 200 }),
    );
  };
  const client = new OliviaDbClient({
    baseUrl: "http://a.invalid",
    apiKey: "k",
    fetch,
    // The second request has no span: no header.
    traceparent: () => (++n === 2 ? undefined : newTraceparent(true)),
    onRequest: (e) => {
      events.push(e);
      throw new Error("a hook cannot fail a request");
    },
  });
  await client.request("GET", "/v1/aggregates/Account/A-1");
  await client.request("GET", "/v1/aggregates/Account/A-1");
  await assert.rejects(client.request("GET", "/v1/aggregates/Account/A-1"), NotFoundError);
  assert.match(sent[0]!, shape);
  assert.equal(sent[1], null);
  assert.match(sent[2]!, shape);
  assert.notEqual(sent[0], sent[2]);
  assert.equal(events.length, 3, "one event per call");
  assert.deepEqual(
    [events[0].protocol, events[0].method, events[0].path, events[0].status, events[0].traceparent],
    ["http", "GET", "/v1/aggregates/Account/A-1", 200, sent[0]],
  );
  assert.equal(events[1].traceparent, undefined);
  assert.equal(events[2].status, 404);
  assert.ok(events[2].error instanceof NotFoundError);
});

test("a fixed traceparent string is still sent on every request", async () => {
  const sent: Array<string | null> = [];
  const fetch: typeof globalThis.fetch = (_u, init) => {
    sent.push(new Headers(init?.headers).get("traceparent"));
    return Promise.resolve(new Response("{}", { status: 200 }));
  };
  const tp = newTraceparent();
  const client = new OliviaDbClient({ baseUrl: "http://a.invalid", apiKey: "k", fetch, traceparent: tp });
  await client.request("GET", "/v1/x");
  await client.request("GET", "/v1/y");
  assert.deepEqual(sent, [tp, tp]);
});

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const b = Buffer.alloc(10 + body.length);
  b.writeUInt32BE(6 + body.length, 0);
  b[4] = op;
  b.writeUInt32BE(stream, 6);
  Buffer.from(body).copy(b, 10);
  return b;
}

test("the native client sends the traceparent as a request parameter and tells the hook", async () => {
  const requests: Buffer[] = [];
  const sockets: net.Socket[] = [];
  const srv = net.createServer((s) => {
    sockets.push(s);
    let buf = Buffer.alloc(0);
    let hello = 0;
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
        const f = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + f.length);
        if (hello < 2) {
          if (++hello === 2) {
            s.write(
              frame(
                0x02,
                1,
                Buffer.concat([Buffer.from([0, 1, 4]), Buffer.from("test"), Buffer.from([0, 0x10, 0, 0, 0])]),
              ),
            );
            s.write(frame(0x04, 1, Buffer.from([1, 0x74, 1, 0x70])));
          }
          continue;
        }
        if (f[0] === 0x10) {
          requests.push(Buffer.from(f.subarray(6)));
          const answer = Buffer.from('{"ok":true}');
          s.write(frame(0x13, f.readUInt32BE(2), Buffer.concat([Buffer.from([0, 200, answer.length]), answer])));
        }
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  const c = (await NativeClient.connectTcp("127.0.0.1", port, "token", "k")).keepalive(null);
  try {
    const events: RequestEvent[] = [];
    const tp = newTraceparent();
    c.observe({ traceparent: () => tp, onRequest: (e) => events.push(e) });
    const [status] = await c.batchGet({ paths: [] });
    assert.equal(status, 200);
    assert.equal(requests[0][0], 0x12);
    assert.ok(requests[0].toString("latin1").includes("traceparent") && requests[0].toString("latin1").includes(tp));
    assert.equal(events.length, 1);
    assert.deepEqual(
      [events[0].protocol, events[0].method, events[0].status, events[0].traceparent],
      ["native", "BATCH_GET", 200, tp],
    );
    c.observe({});
    await c.txn({ ops: [] });
    assert.ok(!requests[1].toString("latin1").includes("traceparent"));
  } finally {
    c.close();
    sockets.forEach((s) => s.destroy());
    srv.close();
  }
});

test("every request is published to the oliviadb:request diagnostics channel, with no hook set", async () => {
  const dc = await import("node:diagnostics_channel");
  const seen: RequestEvent[] = [];
  const on = (m: unknown): void => {
    seen.push(m as RequestEvent);
  };
  dc.subscribe("oliviadb:request", on);
  try {
    const fetch: typeof globalThis.fetch = () => Promise.resolve(new Response("{}", { status: 200 }));
    const client = new OliviaDbClient({ baseUrl: "http://a.invalid", apiKey: "k", fetch });
    await client.layoutGet("sha256:00");
    assert.deepEqual(
      seen.map((e) => [e.protocol, e.method, e.status]),
      [["http", "GET", 200]],
    );
  } finally {
    dc.unsubscribe("oliviadb:request", on);
  }
  // Nobody subscribes: nothing is measured or published.
  const client = new OliviaDbClient({
    baseUrl: "http://a.invalid",
    apiKey: "k",
    fetch: () => Promise.resolve(new Response("{}", { status: 200 })),
  });
  await client.layoutGet("sha256:00");
  assert.equal(seen.length, 1);
});

test("several hooks each hear every request; the path template has no keys", async () => {
  const a: RequestEvent[] = [];
  const b: RequestEvent[] = [];
  const client = new OliviaDbClient({
    baseUrl: "http://a.invalid",
    apiKey: "k",
    fetch: () => Promise.resolve(new Response("{}", { status: 200 })),
    onRequest: [
      () => {
        throw new Error("one listener failing does not silence the next");
      },
      (e) => a.push(e),
      (e) => b.push(e),
    ],
  });
  await client.request("GET", "/v1/aggregates/Customer/C1/Account/A2~02?limit=5");
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.equal(a[0].pathTemplate, "/v1/aggregates/Customer/{key}/Account/{key}");
  assert.equal(a[0].outcomeUnknown, false);
  // Other routes keep two segments; a lookup keeps its index name; a native path is an aggregate path.
  assert.equal(pathTemplate("/v1/memory/threads/t-42/facts"), "/v1/memory/{...}");
  assert.equal(pathTemplate("/v1/lookup/by_email/ann@example.com"), "/v1/lookup/by_email/{...}");
  assert.equal(pathTemplate("/Customer/C1"), "/Customer/{key}");
  assert.equal(pathTemplate("/v1/aggregates/Customer"), "/v1/aggregates/Customer");
});
