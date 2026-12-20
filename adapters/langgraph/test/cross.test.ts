// SPDX-License-Identifier: Apache-2.0
// The same storage layout as the Python package oliviadb-langgraph, in both directions: Python writes a thread
// and a store item and JavaScript reads them; JavaScript writes and Python reads (test/py_side.py). Against a
// real oliviadb-server (OLIVIADB_SERVER_URL, OLIVIADB_API_KEY); the Python half runs with the interpreter named
// by OLIVIADB_PYTHON (one with oliviadb-langgraph installed) and is skipped without it. The key texts are
// checked against Python's json.dumps output without a server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Annotation, Command, END, START, StateGraph } from "@langchain/langgraph";
import { OliviaDbClient } from "@olivia-db/client";
import { OliviaDBSaver, OliviaDBStore, keyText } from "../src/index.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const py = process.env.OLIVIADB_PYTHON;
const skip = url && py ? false : "OLIVIADB_SERVER_URL and OLIVIADB_PYTHON not set";
const client = () => new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
const python = (mode: string, root: string) =>
  execFileSync(py!, [new URL("./py_side.py", import.meta.url).pathname, mode, root], { env: process.env }).toString();

test("key texts are those of Python's json.dumps", () => {
  // Values of json.dumps([...]) in CPython 3.14, copied from its output.
  assert.equal(keyText(["messages", "00001"]), '["messages", "00001"]');
  assert.equal(keyText(["t-é", 3]), '["t-\\u00e9", 3]');
  assert.equal(keyText(["b", "ch", "1", 0]), '["b", "ch", "1", 0]');
  assert.equal(keyText(["\u{1F600}"]), '["\\ud83d\\ude00"]');
});

const ck = (i: number, values: Record<string, unknown>, versions: Record<string, string>) => ({
  v: 1,
  id: `00000000-0000-0000-0000-00000000000${i}`,
  ts: `2026-01-0${i}T00:00:00+00:00`,
  channel_values: values,
  channel_versions: versions,
  versions_seen: { node: { a: "1" } },
});

test("Python writes, JavaScript reads", { skip }, async () => {
  const root = randomUUID();
  python("write", root);
  const saver = new OliviaDBSaver(client(), { root: ["xlang", root] });
  const cfg = { configurable: { thread_id: "t-é", checkpoint_ns: "" } };
  const t = await saver.getTuple(cfg);
  assert.equal(t?.checkpoint.id, "00000000-0000-0000-0000-000000000002");
  assert.deepEqual(t?.checkpoint.channel_values, { a: "py-two", big: "x".repeat(600_000) }); // the big one in pieces
  assert.equal(t?.metadata?.step, 2);
  assert.equal(t?.parentConfig?.configurable?.checkpoint_id, "00000000-0000-0000-0000-000000000001");
  const first = await saver.getTuple(t.parentConfig);
  // In the order of writesSortKey: the special channel (index -1) before the first regular write.
  assert.deepEqual(first?.pendingWrites, [
    ["task-1", "__error__", { e: 1 }],
    ["task-1", "a", "py-write"],
  ]);
  const ids: string[] = [];
  for await (const x of saver.list(cfg)) ids.push(x.checkpoint.id.slice(-1));
  assert.deepEqual(ids, ["2", "1"]);
  const filtered: string[] = [];
  for await (const x of saver.list(cfg, { filter: { step: 1 } })) filtered.push(x.checkpoint.id.slice(-1));
  assert.deepEqual(filtered, ["1"]);
  const child = await saver.getTuple({ configurable: { thread_id: "t-é", checkpoint_ns: "child:1" } });
  assert.deepEqual(child?.checkpoint.channel_values, { z: 1 });
  const store = new OliviaDBStore(client(), { root: ["xlang-store", root] });
  assert.deepEqual((await store.get(["users", "é"], "k1"))?.value, { text: "written by python", n: 1 });
});

test("JavaScript writes, Python reads", { skip }, async () => {
  const root = randomUUID();
  const saver = new OliviaDBSaver(client(), { root: ["xlang", root] });
  const cfg = { configurable: { thread_id: "t-é", checkpoint_ns: "" } };
  const meta = { source: "loop" as const, step: 1, parents: {} };
  const r1 = await saver.put(cfg, ck(1, { a: "js-one" }, { a: "1" }), meta, { a: "1" });
  await saver.putWrites(
    r1,
    [
      ["a", "js-write"],
      ["b", { n: [1, 2] }],
    ],
    "task-js",
    "p",
  );
  await saver.put(
    r1,
    ck(2, { a: "js-two", big: "y".repeat(600_000) }, { a: "2", big: "1" }),
    { ...meta, step: 2, run_id: "run-js" } as never,
    { a: "2", big: "1" },
  );
  await saver.put({ configurable: { thread_id: "t-é", checkpoint_ns: "child:1" } }, ck(3, { z: 2 }, { z: "1" }), meta, {
    z: "1",
  });
  const store = new OliviaDBStore(client(), { root: ["xlang-store", root] });
  await store.put(["users", "é"], "k2", { text: "written by javascript", n: 2 });
  assert.equal(python("read", root).trim(), "ok read");
});

// A thread of a real LangGraph graph (OliviaDB/oliviadb#546): Python (JsonSerde) runs it and stops; LangGraph.js
// goes on from there.
const graph = (root: string, node: () => unknown) => {
  const State = Annotation.Root({ said: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }) });
  return new StateGraph(State)
    .addNode("ask", node as never)
    .addEdge(START, "ask")
    .addEdge("ask", END)
    .compile({ checkpointer: new OliviaDBSaver(client(), { root: ["xlang", root] }) });
};
const run = { configurable: { thread_id: "t-graph" } };

test("a thread Python interrupted is resumed from LangGraph.js with Command({resume})", { skip }, async () => {
  const root = randomUUID();
  python("interrupt", root);
  const { interrupt } = await import("@langchain/langgraph");
  const app = graph(root, () => ({ said: [interrupt("approve?")] }));
  const state = await app.getState(run);
  assert.deepEqual(state.next, ["ask"]);
  assert.deepEqual(state.values, { said: ["q"] });
  assert.deepEqual(await app.invoke(new Command({ resume: "yes" }), run), { said: ["q", "yes"] });
  assert.deepEqual((await app.getState(run)).next, []);
});

test("a failing node Python wrote is read from LangGraph.js", { skip }, async () => {
  const root = randomUUID();
  python("fail", root);
  const app = graph(root, () => ({ said: ["retried"] }));
  const state = await app.getState(run);
  assert.deepEqual(state.next, ["ask"]);
  assert.deepEqual(state.values, { said: ["q"] });
  const saver = new OliviaDBSaver(client(), { root: ["xlang", root] });
  const t = await saver.getTuple(run);
  const err = t?.pendingWrites?.find((w) => w[1] === "__error__");
  assert.deepEqual(err?.[2], { error: "ValueError", message: "tail" });
  // The thread goes on: the node is run again, now that it does not fail.
  assert.deepEqual(await app.invoke(null, run), { said: ["q", "retried"] });
});
