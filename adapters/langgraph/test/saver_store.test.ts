// SPDX-License-Identifier: Apache-2.0
// What the validation suite does not reach, on a real oliviadb-server (OLIVIADB_SERVER_URL, OLIVIADB_API_KEY):
// the pieces of a large value, singleWriter, deleteThread (every kind of document), and the store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Annotation, END, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import { OliviaDbClient } from "@olivia-db/client";
import { ConcurrentRunError, OliviaDBSaver, OliviaDBStore } from "../src/index.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";
const client = () => new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
const ck = (n: number, values: Record<string, unknown>, versions: Record<string, string>) => ({
  v: 4,
  id: `00000000-0000-0000-0000-00000000000${n}`,
  ts: "2026-01-01T00:00:00+00:00",
  channel_values: values,
  channel_versions: versions,
  versions_seen: {},
});
const meta = { source: "loop" as const, step: 0, parents: {} };

test("a large value is stored in pieces that the document names", { skip }, async () => {
  const c = client();
  const root = ["lgjs", randomUUID()];
  const s = new OliviaDBSaver(c, { root });
  s.chunk = 1000;
  const cfg = { configurable: { thread_id: "t", checkpoint_ns: "" } };
  await s.put(cfg, ck(1, { a: "z".repeat(5000) }, { a: "1" }), meta, { a: "1" });
  const blob = await c.stateGet([...root, "blobs", "t", "-"], '["a", "1"]');
  const v = blob!.value as { n: number; pk: string[]; d?: string };
  assert.ok(v.n > 1 && v.d === undefined, "the document names its pieces");
  assert.equal((await c.stateList([...root, "parts", "t", "-"])).length, v.n + 0);
  assert.deepEqual((await s.getTuple(cfg))?.checkpoint.channel_values, { a: "z".repeat(5000) });
});

test("singleWriter: a second child of the same parent is refused, a retried put is not", { skip }, async () => {
  const c = client();
  const s = new OliviaDBSaver(c, { root: ["lgjs", randomUUID()], singleWriter: true });
  const cfg = { configurable: { thread_id: "t", checkpoint_ns: "" } };
  const r1 = await s.put(cfg, ck(1, {}, {}), meta, {});
  await s.put(r1, ck(2, {}, {}), meta, {});
  await s.put(r1, ck(2, {}, {}), meta, {}); // the same id again: a retry
  await assert.rejects(s.put(r1, ck(3, {}, {}), meta, {}), ConcurrentRunError);
});

test("deleteThread removes every kind of document of the thread and only its own", { skip }, async () => {
  const c = client();
  const root = ["lgjs", randomUUID()];
  const s = new OliviaDBSaver(c, { root, singleWriter: true });
  for (const t of ["gone", "kept"]) {
    const r = await s.put({ configurable: { thread_id: t, checkpoint_ns: "" } }, ck(1, { a: 1 }, { a: "1" }), meta, {
      a: "1",
    });
    await s.putWrites(r, [["a", 2]], "task", "");
  }
  await s.deleteThread("gone");
  assert.equal(await s.getTuple({ configurable: { thread_id: "gone", checkpoint_ns: "" } }), undefined);
  for (const kind of ["ckpt", "blobs", "writes", "claims"]) {
    assert.deepEqual(await c.stateNamespaces({ prefix: [...root, kind, "gone"] }), [], kind);
  }
  assert.ok(await s.getTuple({ configurable: { thread_id: "kept", checkpoint_ns: "" } }));
});

test("store: put, get, search with a filter, delete, namespaces", { skip }, async () => {
  const st = new OliviaDBStore(client(), { root: ["lgjs-store", randomUUID()] });
  await st.put(["u", "1"], "a", { text: "red apples", kind: "fruit" });
  await st.put(["u", "2"], "b", { text: "green pears", kind: "fruit" });
  await st.put(["u", "2"], "c", { text: "carrots", kind: "veg" });
  const it = await st.get(["u", "1"], "a");
  assert.deepEqual(it?.value, { text: "red apples", kind: "fruit" });
  assert.deepEqual(it?.namespace, ["u", "1"]);
  assert.ok(it.createdAt instanceof Date);
  assert.deepEqual(
    (await st.search(["u"], { filter: { kind: "veg" } })).map((i) => i.key),
    ["c"],
  );
  assert.equal((await st.search(["u"])).length, 3);
  assert.deepEqual(await st.listNamespaces({ prefix: ["u"] }), [
    ["u", "1"],
    ["u", "2"],
  ]);
  assert.deepEqual(await st.listNamespaces({ prefix: ["u"], maxDepth: 1 }), [["u"]]);
  await st.delete(["u", "2"], "b");
  assert.equal(await st.get(["u", "2"], "b"), null);
});

test(
  "list without a thread orders by checkpoint id over all threads, limit applies after (#431)",
  { skip },
  async () => {
    const c = client();
    const s = new OliviaDBSaver(c, { root: ["lgjs", randomUUID()] });
    const put = (thread: string, n: number) =>
      s.put({ configurable: { thread_id: thread, checkpoint_ns: "" } }, ck(n, { a: n }, { a: String(n) }), meta, {
        a: String(n),
      });
    // ids 1 and 3 in thread "a", 2 in thread "b": thread order would give 3, 1, 2
    await put("a", 1);
    await put("b", 2);
    await put("a", 3);
    const ids = async (limit?: number) => {
      const out: string[] = [];
      for await (const t of s.list({}, limit === undefined ? {} : { limit })) out.push(t.checkpoint.id.slice(-1));
      return out;
    };
    assert.deepEqual(await ids(), ["3", "2", "1"]);
    assert.deepEqual(await ids(2), ["3", "2"]);
  },
);

test("defaultTtl: a put expires, a bad value is refused before any request (#431)", async () => {
  for (const bad of [0, -1, Number.NaN])
    assert.throws(() => new OliviaDBStore(null as unknown as OliviaDbClient, { defaultTtl: bad }), /defaultTtl/);
  assert.equal(new OliviaDBStore(null as unknown as OliviaDbClient, { defaultTtl: 2 }).ttlMs, 120_000);
});

test("defaultTtl: an item put with the store's TTL expires", { skip }, async () => {
  const c = client();
  const root = ["lgjs", randomUUID()];
  const st = new OliviaDBStore(c, { root, defaultTtl: 0.0001 }); // 6 ms
  const keep = new OliviaDBStore(c, { root });
  await st.put(["t"], "gone", { v: 1 });
  await keep.put(["t"], "kept", { v: 1 });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await st.get(["t"], "gone"), null);
  assert.notEqual(await keep.get(["t"], "kept"), null);
});

test("getNextVersion: strings that sort as numbers and differ between forks; integers stay integers (OliviaDB/oliviadb#545)", () => {
  // getNextVersion sends nothing: a client that needs no server.
  const offline = new OliviaDbClient({ baseUrl: "http://127.0.0.1:9", apiKey: "unused" });
  const s = new OliviaDBSaver(offline, { root: ["lgjs", "unused"] });
  const a = s.getNextVersion(undefined) as unknown as string;
  const b = s.getNextVersion(a as unknown as number) as unknown as string;
  const b2 = s.getNextVersion(a as unknown as number) as unknown as string;
  assert.match(a, /^0{31}1\.0\.\d{16}$/);
  assert.match(b, /^0{31}2\./);
  assert.notEqual(b, b2, "two forks from the same version get their own");
  assert.ok(a < b && b < (s.getNextVersion(b as unknown as number) as unknown as string));
  assert.equal(s.getNextVersion(3), 4, "a thread of integer versions goes on with integers");
});

// OliviaDB/oliviadb#545. Expected values: MemorySaver of LangGraph.js, which keeps every checkpoint as it was
// written, so the original branch's last checkpoint reads as before the fork.
test("a fork from an older checkpoint leaves the original branch's values alone", { skip }, async () => {
  const S = Annotation.Root({
    said: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  });
  const root = ["lgjs", randomUUID()];
  for (const cp of [new MemorySaver(), new OliviaDBSaver(client(), { root })]) {
    const app = new StateGraph(S)
      .addNode("a", () => ({ said: ["a"] }))
      .addNode("b", () => ({ said: ["b"] }))
      .addEdge(START, "a")
      .addEdge("a", "b")
      .addEdge("b", END)
      .compile({ checkpointer: cp });
    const cfg = { configurable: { thread_id: "t" } };
    await app.invoke({ said: ["q"] }, cfg);
    const latest = (await cp.getTuple(cfg))!;
    assert.deepEqual(latest.checkpoint.channel_values["said"], ["q", "a", "b"]);
    const hist = [];
    for await (const st of app.getStateHistory(cfg)) hist.push(st);
    const atA = hist.find((st) => st.next[0] === "a")!;
    await app.invoke(null, await app.updateState(atA.config, { said: ["FORK"] }));
    const again = (await cp.getTuple(latest.config))!;
    assert.deepEqual(again.checkpoint.channel_values["said"], ["q", "a", "b"], cp.constructor.name);
    assert.deepEqual(again.checkpoint.channel_versions, latest.checkpoint.channel_versions);
  }
  await client().stateDelete(root, undefined, true);
});
