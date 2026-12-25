// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#969: a read sent as `POST` whose answer is lost wrote nothing, so it is sent
// again like a `GET` (to another node, or `UnavailableError` with `retryable` true when there is
// none), never reported as `OutcomeUnknownError`. Which `POST` routes read is checked against the
// API description of the server under test, so a new route has to be named as a read or a write.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { OliviaDbClient, OutcomeUnknownError, UnavailableError } from "../src/index.ts";
import { isRead } from "../src/routes.ts";
import { Db2, Find, type NodeKey } from "../src/v2.ts";

/** The `POST` routes of the API description that change something. */
const WRITES = new Set([
  "/v1/feedback/",
  "/v1/memories/",
  "/v3/memories/add/",
  "/mcp",
  "/v1/admin/aggregates/erase",
  "/v1/admin/aggregates:erase",
  "/v1/admin/bulk/load",
  "/v1/admin/confirmations/{nonce}",
  "/v1/admin/memory/aliases",
  "/v1/admin/memory/aliases/remove",
  "/v1/admin/memory/index/purge",
  "/v1/admin/reorg",
  "/v1/admin/subjects/erase",
  "/v1/admin/subjects:erase",
  "/v1/aggregates/{path}",
  "/v1/memory/attributes",
  "/v1/memory/consolidate",
  "/v1/memory/episodes/retract",
  "/v1/memory/facts",
  "/v1/memory/facts/retract",
  "/v1/memory/feedback",
  "/v1/memory/remember",
  "/v1/proposals",
  "/v1/proposals/{id}/approve",
  "/v1/proposals/{id}/reject",
  "/v1/proposals/{id}/withdraw",
  "/v1/state/append",
  "/v1/state/delete",
  "/v1/state/put",
  "/v1/state/update",
  "/v1/swarm/claim",
  "/v1/swarm/heartbeat",
  "/v1/swarm/release",
  "/v1/txn",
  "/v1/watches",
]);

const READS = [
  "/v1/admin/subjects/export",
  "/v1/aggregates:batch-get",
  "/v1/aggregates:batchGet",
  "/v1/data/recall",
  "/v1/memory/episodes/list",
  "/v1/memory/expand",
  "/v1/memory/export",
  "/v1/memory/facts/list",
  "/v1/memory/query",
  "/v1/memory/read",
  "/v1/memory/recall",
  "/v1/memory/search",
  "/v1/search/Customer",
  "/v1/state/get",
  "/v1/state/get_many",
  "/v1/state/list",
  "/v1/state/namespaces",
  "/v1/state/search",
  "/v1/vector-search/doc_vec",
];

/** A node that reads each request, and either answers `{"ok": true}` or ends the connection. */
async function node(answers: boolean): Promise<{ url: string; paths: string[]; close: () => void }> {
  const paths: string[] = [];
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      // A write asks for the capabilities first (transaction handles): answered, not counted.
      const caps = req.url === "/v1/capabilities";
      if (!caps) paths.push(req.url!);
      if (!answers && !caps) return void req.socket.destroy();
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ ok: true, items: [], namespaces: [], features: ["txn.id"] }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    url: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`,
    paths,
    close: () => {
      srv.closeAllConnections();
      srv.close();
    },
  };
}

async function pair(
  answers: boolean[],
  run: (c: OliviaDbClient, nodes: Awaited<ReturnType<typeof node>>[]) => Promise<void>,
): Promise<void> {
  const nodes = await Promise.all(answers.map(node));
  const c = new OliviaDbClient({ baseUrl: nodes.map((n) => n.url), apiKey: "k", retryForMs: 0 });
  try {
    await run(c, nodes);
  } finally {
    c.close();
    for (const n of nodes) n.close();
  }
}

test("a read sent as POST that got no answer is unavailable, or answered by another node", async () => {
  for (const path of [...READS, "/v1/memory/search?x=1"]) {
    await pair([false], async (c) => {
      await assert.rejects(c.request("POST", path, {}), (e) => {
        assert.ok(e instanceof UnavailableError, `${path}: ${String(e)}`);
        assert.equal(e.retryable, true, path);
        return true;
      });
    });
    await pair([false, true], async (c, [, up]) => {
      await c.request("POST", path, {});
      assert.equal(up.paths.length, 1, path);
    });
  }
});

test("the read methods are sent again", async () => {
  const calls: [string, (c: OliviaDbClient) => Promise<unknown>][] = [
    ["recall", (c) => c.recall({ query: "q", budget: 50 })],
    ["expand", (c) => c.expand("1", "r")],
    ["stateGet", (c) => c.stateGet(["ns"], "k")],
  ];
  for (const [name, call] of calls) {
    await pair([false, true], async (c, [, up]) => {
      await call(c).catch((e) => assert.ok(!(e instanceof OutcomeUnknownError), `${name}: ${String(e)}`));
      assert.equal(up.paths.length, 1, name);
    });
  }
});

test("the reads of API 2 are sent again", async () => {
  const key: NodeKey = { tpath: "Customer", wire: { id: "1" } };
  const read = { fromWire: (v: unknown) => v };
  const calls: [string, (db: Db2) => Promise<unknown>][] = [
    ["get", (db) => db.get(read, key)],
    ["getVersioned", (db) => db.getVersioned(read, key)],
    ["getMany", (db) => db.getMany(read, [[key]])],
    ["lookup", (db) => db.lookup(read, "by_id", ["1"])],
    ["find", (db) => db.find(new Find("Customer", ["id"], ["1"], (n) => n))],
    ["outcome", (db) => db.outcome("h")],
  ];
  for (const [name, call] of calls) {
    await pair([false, true], async (c, [down, up]) => {
      // The stand-in answer has no members of the real one.
      await call(new Db2(c)).catch((e) => assert.ok(!(e instanceof OutcomeUnknownError), `${name}: ${String(e)}`));
      assert.deepEqual([down.paths.length, up.paths.length], [1, 1], name);
    });
  }
});

test("a write that got no answer is an unknown outcome and is not sent again", async () => {
  for (const template of WRITES) {
    const path = template.replace(/\{\w+\}/g, "x");
    await pair([false, true], async (c, [down, up]) => {
      await assert.rejects(c.request("POST", path, {}), OutcomeUnknownError, path);
      assert.deepEqual([down.paths.length, up.paths.length], [1, 0], path);
    });
  }
});

const server = process.env.OLIVIADB_SERVER_URL;

test("every POST route of the server is a read or a write", { skip: !server && "no server" }, async () => {
  const c = new OliviaDbClient({ baseUrl: server!, apiKey: process.env.OLIVIADB_API_KEY! });
  try {
    const doc = await c.request<{ paths: Record<string, object> }>("GET", "/v1/openapi.json");
    for (const [template, item] of Object.entries(doc.paths)) {
      if (!("post" in item)) continue;
      const read = isRead("POST", template.replace(/\{\w+\}/g, "x"));
      assert.notEqual(read, WRITES.has(template), `${template}: a read in src/routes.ts or a write here, never both`);
    }
  } finally {
    c.close();
  }
});

test("the Mem0-compatible searches and listings are reads, the adds are not (OliviaDB/oliviadb#1011)", () => {
  for (const p of ["/v3/memories/search/", "/v2/memories/search/", "/v3/memories/?page=2", "/v2/memories/"])
    assert.equal(isRead("POST", p), true, p);
  for (const p of ["/v3/memories/add/", "/v1/memories/"]) assert.equal(isRead("POST", p), false, p);
});
