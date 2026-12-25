// SPDX-License-Identifier: Apache-2.0
// Transaction handles (spec native-protocol.md 4.15) against a server written here: what is sent with
// and without the capability `txn.id`, a fresh handle per write, its place, the handle of an unknown
// outcome and the lookup. The route vector is worked out from the format by hand.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { after, test } from "node:test";
import { newTxnId, NotSupportedError, OliviaDbClient, OutcomeUnknownError, txnRoute } from "../src/index.ts";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function fake(features: string[], loseWrites = false, capsStatus = 200) {
  const seen: Seen[] = [];
  let asked = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const answer = (v: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (req.url === "/v1/capabilities") {
        asked++;
        if (capsStatus === 0) return; // never answers
        return answer({ features, limits: {} }, capsStatus);
      }
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (body.lookup) return answer({ txn_id: body.txn_id, state: "never" });
      if (loseWrites) return req.socket.destroy();
      answer({ version: "1", results: [] });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as { port: number };
  const client = new OliviaDbClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "k", retries: 0, retryForMs: 0 });
  return { client, seen, url: `http://127.0.0.1:${port}`, asked: () => asked };
}

function routeOf(handle: unknown): string {
  assert.match(handle as string, /^[A-Za-z0-9_-]{23,}$/);
  const raw = Buffer.from(handle as string, "base64url");
  assert.equal(raw[0], 1);
  return raw.subarray(17).toString();
}

const OPS = { ops: [{ op: "insert", path: "Shop/c1/Line/+" }] };

test("the handle's format and route", () => {
  assert.equal(routeOf(newTxnId("Shop/c1/Line/1")), "/Shop/c1");
  assert.equal(newTxnId().length, 23);
  assert.notEqual(newTxnId("Shop/c1"), newTxnId("Shop/c1"));
  assert.equal(txnRoute(["Shop/+", "Shop/$a/Line/1", "Shop/c2"]), "/Shop/c2");
  assert.equal(txnRoute(["Shop"]), "");
  assert.equal(txnRoute(["Shop/*"]), "");
  assert.equal(txnRoute(["/Shop/a%2Fb/Line"]), "/Shop/a%2Fb");
  assert.equal(txnRoute([`Shop/${"x".repeat(2043)}`]), "");
});

test("without txn.id nothing is sent, and a handle is refused", async () => {
  const f = await fake(["txn.conditions"]);
  await f.client.request("POST", "/v1/txn", OPS);
  await f.client.request("PATCH", "/v1/aggregates/Shop/c1", { fields: {} });
  for (const s of f.seen) {
    assert.equal(s.headers["oliviadb-txn-id"], undefined);
    assert.equal(s.body.txn_id, undefined);
  }
  assert.equal(f.asked(), 1);
  await assert.rejects(f.client.outcome(newTxnId()), NotSupportedError);
  await assert.rejects(f.client.request("POST", "/v1/txn", { ...OPS, txn_id: newTxnId() }), NotSupportedError);
  assert.equal(f.seen.length, 2);
});

test("a fresh handle per write, in its place, never in the URL; none under a key", async () => {
  const f = await fake(["txn.id"]);
  await f.client.request("POST", "/v1/txn", OPS);
  await f.client.request("POST", "/v1/txn", OPS);
  await f.client.request("DELETE", "/v1/aggregates/Shop/c1/Line/1", {});
  await f.client.request("POST", "/v1/txn", { ...OPS, idempotency_key: "k1" });
  await f.client.requestKeyed("PATCH", "/v1/aggregates/Shop/c1", { fields: {} }, "k2");
  const [a, b] = [f.seen[0].body.txn_id as string, f.seen[1].body.txn_id];
  assert.notEqual(a, b);
  assert.equal(routeOf(a), "/Shop/c1");
  assert.equal(routeOf(f.seen[2].headers["oliviadb-txn-id"]), "/Shop/c1");
  assert.equal(f.seen[3].body.txn_id, undefined);
  assert.equal(f.seen[4].headers["oliviadb-txn-id"], undefined);
  assert.ok(f.seen.every((s) => !s.url.includes(a)));
  assert.equal((await f.client.outcome(a)).state, "never");
  assert.deepEqual(f.seen.at(-1)!.body, { lookup: true, txn_id: a });
});

test("a lost answer carries the handle", async () => {
  const f = await fake(["txn.id"], true);
  const lost = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => assert.fail("answered"),
      (x: unknown) => x,
    );
    assert.ok(e instanceof OutcomeUnknownError);
    return e.txnId;
  };
  const one = await lost(f.client.request("POST", "/v1/txn", OPS));
  assert.equal(one, f.seen[0].body.txn_id);
  const two = await lost(f.client.request("PATCH", "/v1/aggregates/Shop/c1", { fields: {} }));
  assert.equal(two, f.seen.at(-1)!.headers["oliviadb-txn-id"]);
  assert.notEqual(one, two);
});

test("the capabilities never fail or hold a write", async () => {
  for (const status of [401, 403, 404, 500, 503, 0]) {
    const f = await fake(["txn.id"], false, status);
    const t0 = Date.now();
    await f.client.request("POST", "/v1/txn", OPS);
    await f.client.request("PATCH", "/v1/aggregates/Shop/c1", { fields: {} });
    assert.ok(Date.now() - t0 < 4000);
    assert.equal(f.asked(), 1, `status ${status}`);
    assert.equal(f.seen[0].body.txn_id, undefined);
    assert.equal(f.seen[1].headers["oliviadb-txn-id"], undefined);
    // A handle the caller stored is never dropped: the write is refused, not sent.
    await assert.rejects(f.client.request("POST", "/v1/txn", { ...OPS, txn_id: newTxnId() }));
    assert.equal(f.seen.length, 2);
  }
});

test("first writes at once ask once", async () => {
  const f = await fake(["txn.id"]);
  await Promise.all(Array.from({ length: 5 }, () => f.client.request("POST", "/v1/txn", OPS)));
  assert.equal(f.asked(), 1);
  assert.equal(new Set(f.seen.map((s) => s.body.txn_id)).size, 5);
});

test("a node without the capability never gets the member", async () => {
  // A pair in a rolling upgrade: one node knows the capability, the other does not.
  const newer = await fake(["txn.id"]);
  const older = await fake(["txn.conditions"]);
  const client = new OliviaDbClient({ baseUrl: [newer.url, older.url], apiKey: "k", retries: 0, retryForMs: 0 });
  await client.request("POST", "/v1/txn", OPS);
  (client as unknown as { cur: number }).cur = 1;
  await client.request("POST", "/v1/txn", OPS);
  await client.request("DELETE", "/v1/aggregates/Shop/c1", {});
  assert.notEqual(newer.seen[0].body.txn_id, undefined);
  assert.equal(older.seen[0].body.txn_id, undefined);
  assert.equal(older.seen[1].headers["oliviadb-txn-id"], undefined);
  assert.deepEqual([newer.asked(), older.asked()], [1, 1]);
});
