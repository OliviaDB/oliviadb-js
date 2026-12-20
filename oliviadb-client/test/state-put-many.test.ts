// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#550: `statePutMany` is one `/v1/state/put` request that carries `items`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";

test("statePutMany sends the items in one request and returns one entry per item", async () => {
  const sent: Array<{ url: string; body: any }> = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    sent.push({ url: url as string, body: JSON.parse(init!.body as string) });
    return new Response(
      JSON.stringify({
        items: [
          { key: "a", version: 1 },
          { key: "00000000000000000001", version: 1 },
        ],
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };
  const c = new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 });
  const r = await c.statePutMany({ namespace: ["n"], items: [{ key: "a", value: 1 }, { value: 2 }] });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].url.endsWith("/v1/state/put"));
  assert.deepEqual(sent[0].body.items, [{ key: "a", value: 1 }, { value: 2 }]);
  assert.deepEqual(
    r.map((i) => i.key),
    ["a", "00000000000000000001"],
  );
});
