// SPDX-License-Identifier: Apache-2.0
// Reading all of a large agent state through the server's cursors (spec server-limits.md 9:
// pages of 1 to 1000, offset at most 10,000, each answer's `next` passed back as `after`).
// Against a real oliviadb-server named by OLIVIADB_SERVER_URL and OLIVIADB_API_KEY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";
const N = 2500;
const pad = (i: number) => String(i).padStart(5, "0");

test("lists, namespaces and searches of 2,500 read through cursors, each once", { skip }, async () => {
  const c = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  const root = ["js-pages", randomUUID().slice(0, 8)];
  for (let i = 0; i < N; i++) {
    await c.statePut({ namespace: [...root, "items"], key: `k${pad(i)}`, value: { i, kind: "x" }, index: false });
    await c.statePut({ namespace: [...root, "ns", `n${pad(i)}`], key: "k", value: { i }, index: false });
  }
  const want = Array.from({ length: N }, (_, i) => `k${pad(i)}`);
  const keys: string[] = [];
  for await (const it of c.iterStateList([...root, "items"])) keys.push(it.key);
  assert.deepEqual(keys, want);
  const back: string[] = [];
  for await (const it of c.iterStateList([...root, "items"], { reverse: true, page: 700 })) back.push(it.key);
  assert.deepEqual(back, [...want].reverse());
  const names: string[][] = [];
  for await (const n of c.iterStateNamespaces({ prefix: [...root, "ns"] })) names.push(n);
  assert.deepEqual(
    names,
    Array.from({ length: N }, (_, i) => [...root, "ns", `n${pad(i)}`]),
  );
  const hits: string[] = [];
  for await (const h of c.iterStateSearch([...root, "items"], { filter: { kind: "x" } })) hits.push(h.key);
  assert.deepEqual([...hits].sort(), want);

  const p1 = await c.stateListPage([...root, "items"], { limit: 1000 });
  assert.equal(p1.items.length, 1000);
  assert.equal(typeof p1.next, "string");
  const p2 = await c.stateListPage([...root, "items"], { limit: 1000, after: p1.next! });
  assert.equal(p2.items[0].key, "k01000");

  // The bounds hold; a cursor of another request is refused.
  await assert.rejects(
    c.stateNamespaces({ prefix: root, limit: 100000 }),
    (e) => e instanceof OliviaDbError && e.status === 422,
  );
  await assert.rejects(
    c.stateSearch([...root, "items"], { after: p1.next! }),
    (e) => e instanceof OliviaDbError && e.status === 422,
  );
});
