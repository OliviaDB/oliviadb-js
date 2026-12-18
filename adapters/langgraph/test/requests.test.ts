// SPDX-License-Identifier: Apache-2.0
// Requests the adapter sends (OliviaDB/oliviadb#430, #429, #431), against a stand-in for the client: a dict
// behind the state calls, so the counts are what the adapter asks for, not what a server does. No server needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, OliviaDbError } from "@olivia-db/client";
import { OliviaDBSaver, OliviaDBStore } from "../src/index.ts";

type Doc = {
  namespace: string[];
  key: string;
  value: unknown;
  version: number;
  created_ms: number;
  updated_ms: number;
};

/** Real OliviaDbClient, its transport replaced: `json(method, path, body)` is the only call it makes. */
function fake(many: boolean) {
  const docs = new Map<string, Doc>();
  const calls: string[] = [];
  const searches: Record<string, unknown>[] = [];
  const id = (ns: string[], k: string) => JSON.stringify([ns, k]);
  const doc = (ns: string[], k: string) => docs.get(id(ns, k)) ?? null;
  const client = new OliviaDbClient({ baseUrl: "https://x.invalid", apiKey: "k" });
  (client as unknown as { json: unknown }).json = async (_m: string, path: string, b: Record<string, unknown>) => {
    calls.push(path);
    const ns = (b.namespace ?? []) as string[];
    if (path === "/v1/state/put") {
      docs.set(id(ns, b.key as string), {
        namespace: ns,
        key: b.key as string,
        value: b.value,
        version: 1,
        created_ms: 1,
        updated_ms: 1,
      });
      return { version: 1 };
    }
    if (path === "/v1/state/get") {
      const d = doc(ns, b.key as string);
      if (!d) throw OliviaDbError.of(404, { type: "about:blank", title: "n", detail: "n", retryable: false });
      return d;
    }
    if (path === "/v1/state/get_many") {
      if (!many) throw OliviaDbError.of(404, { type: "about:blank", title: "n", detail: "n", retryable: false });
      const keys = b.keys as string[];
      assert.ok(keys.length >= 1 && keys.length <= 100);
      return { items: keys.map((k) => doc(ns, k)) };
    }
    if (path === "/v1/state/list") {
      const items = [...docs.values()]
        .filter((d) => JSON.stringify(d.namespace) === JSON.stringify(ns))
        .sort((a, c) => (a.key < c.key ? -1 : 1));
      if (b.reverse) items.reverse();
      return { items: items.slice(0, (b.limit as number) ?? 100), next: null };
    }
    if (path === "/v1/state/search") {
      searches.push(b);
      return { items: [], next: null };
    }
    throw new Error(`unexpected ${path}`);
  };
  return { client, calls, searches, count: (p: string) => calls.filter((c) => c === p).length };
}

const ck = (values: Record<string, unknown>, versions: Record<string, string>) => ({
  v: 4,
  id: "00000000-0000-0000-0000-000000000001",
  ts: "2026-01-01T00:00:00+00:00",
  channel_values: values,
  channel_versions: versions,
  versions_seen: {},
});
const meta = { source: "loop" as const, step: 0, parents: {} };
const cfg = { configurable: { thread_id: "t", checkpoint_ns: "" } };

async function saved(f: ReturnType<typeof fake>, n: number) {
  const s = new OliviaDBSaver(f.client, { root: ["r"] });
  const values: Record<string, unknown> = {};
  const versions: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    values[`c${i}`] = `v${i}`;
    versions[`c${i}`] = String(i + 1);
  }
  await s.put(cfg, ck(values, versions), meta, versions);
  f.calls.length = 0;
  return { s, values };
}

test("all channels of a checkpoint are read with one get_many, whatever their number", async () => {
  const counts: number[] = [];
  for (const n of [2, 40]) {
    const f = fake(true);
    const { s, values } = await saved(f, n);
    assert.deepEqual((await s.getTuple(cfg))?.checkpoint.channel_values, values);
    assert.equal(f.count("/v1/state/get_many"), 1);
    assert.equal(f.count("/v1/state/get"), 0);
    counts.push(f.calls.length);
  }
  assert.equal(counts[0], counts[1]);
});

test("more than 100 channels go in pages of 100", async () => {
  const f = fake(true);
  const { s } = await saved(f, 230);
  assert.equal(Object.keys((await s.getTuple(cfg))!.checkpoint.channel_values).length, 230);
  assert.equal(f.count("/v1/state/get_many"), 3);
});

test("a server without the route is read key by key; the refusal is paid once", async () => {
  const f = fake(false);
  const { s, values } = await saved(f, 5);
  assert.deepEqual((await s.getTuple(cfg))?.checkpoint.channel_values, values);
  assert.equal(f.count("/v1/state/get"), 5);
  assert.equal(f.count("/v1/state/get_many"), 1);
  f.calls.length = 0;
  await s.getTuple(cfg);
  assert.equal(f.count("/v1/state/get_many"), 0);
});

test("a retried write of a small value is one compare-and-set, with no read first", async () => {
  const f = fake(true);
  const s = new OliviaDBSaver(f.client, { root: ["r"] });
  await s.putWrites(
    { configurable: { thread_id: "t", checkpoint_ns: "", checkpoint_id: "c1" } },
    [
      ["a", 1],
      ["b", 2],
    ],
    "task",
  );
  assert.equal(f.count("/v1/state/get"), 0);
  assert.equal(f.count("/v1/state/put"), 2);
});

test("searchMode and minScore reach the server; an unknown mode is refused", async () => {
  const run = async (o: ConstructorParameters<typeof OliviaDBStore>[1]) => {
    const f = fake(true);
    await new OliviaDBStore(f.client, o).search(["u"], { query: "q" });
    return f.searches[0];
  };
  const hybrid = await run({});
  assert.ok(!("semantic" in hybrid) && !("lexical" in hybrid) && !("min_score" in hybrid));
  const sem = await run({ searchMode: "semantic", minScore: 0.5 });
  assert.equal(sem.semantic, true);
  assert.equal(sem.min_score, 0.5);
  const lex = await run({ searchMode: "lexical" });
  assert.equal(lex.lexical, true);
  assert.equal(lex.only_matches, true);
  assert.throws(() => new OliviaDBStore(fake(true).client, { searchMode: "vector" as never }), /searchMode/);
});

test("ids, keys and namespace components the server cannot keep are refused without a request", async () => {
  const f = fake(true);
  const s = new OliviaDBStore(f.client);
  await assert.rejects(s.put(["u"], "", { a: 1 }), /key/);
  await assert.rejects(s.put(["u"], "a\u0000b", { a: 1 }), /key/);
  await assert.rejects(s.batch([{ namespace: ["u", ""], key: "k" }]), /namespace component/); // through batch: get() has its own check
  const saver = new OliviaDBSaver(f.client);
  await assert.rejects(saver.getTuple({ configurable: { thread_id: "a\u0001b" } }), /thread_id/);
  assert.equal(f.calls.length, 0);
});
