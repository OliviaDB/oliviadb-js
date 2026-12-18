// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#257: the state document's counter is its `revision`. `statePut` sends
// `expected_revision`; the deprecated `expected_version` is sent as it, and both is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";

function client(sent: unknown[]) {
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init!.body as string));
    return new Response(JSON.stringify({ revision: 2, version: 2 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 });
}

test("statePut sends expected_revision and maps the deprecated expected_version to it", async () => {
  const sent: any[] = [];
  const c = client(sent);
  const r = await c.statePut({ namespace: ["n"], key: "k", value: 1, expected_revision: 1 });
  assert.equal(r.revision, 2);
  await c.statePut({ namespace: ["n"], key: "k", value: 1, expected_version: 0 });
  assert.deepEqual(
    sent.map((b) => [b.expected_revision, "expected_version" in b]),
    [
      [1, false],
      [0, false],
    ],
  );
});

test("statePut refuses both names before a request", async () => {
  const sent: unknown[] = [];
  await assert.rejects(
    client(sent).statePut({ namespace: ["n"], key: "k", value: 1, expected_revision: 1, expected_version: 1 }),
    /not both/,
  );
  assert.equal(sent.length, 0);
});
