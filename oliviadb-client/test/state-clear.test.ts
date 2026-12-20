// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#538: `stateClear` is one `state_delete` with `all` that deletes exactly one
// namespace; a server of an earlier release refuses the argument with 422 and gets a delete per document.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";

function stand(takesAll: boolean) {
  const docs = new Map<string, Record<string, number>>([
    ["s", { a: 1, b: 2 }],
    ["s/below", { c: 3 }],
  ]);
  const calls: Array<{ path: string; body: any }> = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
    const body = JSON.parse(init!.body as string);
    calls.push({ path, body });
    const ns = (body.namespace as string[]).join("/");
    const json = (status: number, v: unknown) =>
      new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (path === "/v1/state/delete") {
      if (body.all) {
        if (!takesAll)
          return json(422, {
            type: "about:blank",
            title: "x",
            detail: "state_delete: unknown argument `all`",
            retryable: false,
          });
        const n = Object.keys(docs.get(ns) ?? {}).length;
        docs.set(ns, {});
        return json(200, { deleted: n });
      }
      const had = (docs.get(ns) ?? {})[body.key] !== undefined;
      delete (docs.get(ns) ?? {})[body.key];
      return json(200, { deleted: had ? 1 : 0 });
    }
    if (path === "/v1/state/list") {
      const items = Object.keys(docs.get(ns) ?? {})
        .sort()
        .map((key) => ({ key, value: docs.get(ns)![key], version: 1 }));
      return json(200, { items, next: null });
    }
    throw new Error(path);
  };
  return { docs, calls, client: new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }) };
}

test("stateClear: one request, the namespaces below stay", async () => {
  const s = stand(true);
  assert.equal(await s.client.stateClear(["s"]), 2);
  assert.deepEqual(s.calls, [{ path: "/v1/state/delete", body: { namespace: ["s"], all: true } }]);
  assert.deepEqual(s.docs.get("s/below"), { c: 3 });
});

test("stateClear: a server without `all` gets a delete per document", async () => {
  const s = stand(false);
  assert.equal(await s.client.stateClear(["s"]), 2);
  assert.deepEqual(s.docs.get("s"), {});
  assert.deepEqual(s.docs.get("s/below"), { c: 3 });
  assert.equal(s.calls.filter((c) => c.path === "/v1/state/delete" && c.body.key).length, 2);
});
