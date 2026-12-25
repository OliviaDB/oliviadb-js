// SPDX-License-Identifier: Apache-2.0
// The node's execute against a real oliviadb-server (OLIVIADB_SERVER_URL, OLIVIADB_API_KEY), with
// the few functions of n8n it calls. Inside n8n itself: test/container.sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";

async function node(parameters: Record<string, unknown>, carryOn = false) {
  const { OliviaDb } = createRequire(import.meta.url)("../dist/nodes/OliviaDb/OliviaDb.node.js");
  const context = {
    getInputData: () => [{ json: {} }],
    getNodeParameter: (name: string) => parameters[name],
    getCredentials: async () => ({ url }),
    getNode: () => ({ name: "OliviaDB", type: "oliviaDb", typeVersion: 1 }),
    continueOnFail: () => carryOn,
    helpers: {
      async httpRequestWithAuthentication(_: string, o: { baseURL: string; url: string; body: object }) {
        const res = await fetch(new URL(o.url, o.baseURL), {
          method: "POST",
          headers: { authorization: `Bearer ${process.env.OLIVIADB_API_KEY}`, "content-type": "application/json" },
          body: JSON.stringify(o.body),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      },
    },
  };
  const [items] = await new OliviaDb().execute.call(context);
  return items.map((i: { json: any }) => i.json);
}

test("state: put, get, search, delete", { skip }, async () => {
  const at = { resource: "state", namespace: `n8n-test/${randomUUID()}`, key: "a" };
  await node({ ...at, operation: "put", value: '{"note": "likes green tea"}', index: "note" });
  assert.deepEqual((await node({ ...at, operation: "get" }))[0].value, { note: "likes green tea" });
  const found = await node({ ...at, operation: "search", searchQuery: "tea", limit: 5 });
  assert.equal(found.length, 1);
  assert.equal(found[0].key, "a");
  await node({ ...at, operation: "delete" });
  assert.deepEqual(await node({ ...at, operation: "search", searchQuery: "tea", limit: 5 }), []);
});

test("a refusal stops the workflow, or is an item with continue on fail", { skip }, async () => {
  const bad = { resource: "state", operation: "put", namespace: "n8n-test", key: "a", value: "{", index: "" };
  await assert.rejects(node(bad), /Value is not JSON/);
  assert.match((await node(bad, true))[0].error, /Value is not JSON/);
  // The server answers 404 for a document that is not there.
  await assert.rejects(node({ resource: "state", operation: "get", namespace: "n8n-test", key: "none" }), /404/);
});

test("an empty level of a namespace is an error, and nothing is sent", async () => {
  for (const namespace of ["users/", "users/ ", "users//", "users//x", ""]) {
    for (const operation of ["search", "get", "delete"]) {
      const at = { resource: "state", operation, namespace, key: "a", searchQuery: "tea", limit: 5 };
      // The node's refusal, not the answer (or the connection failure) of a request.
      await assert.rejects(node(at), /Namespace has an empty level/, `${operation} ${JSON.stringify(namespace)}`);
    }
  }
});
