// SPDX-License-Identifier: Apache-2.0
// Against a real oliviadb-server (OLIVIADB_SERVER_URL, OLIVIADB_API_KEY). The mod is loaded as
// Letta Code loads it (its default export, given the mod API); the expected behaviour is that of
// the Letta server's archival memory (see src/index.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import activate from "../src/index.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";
process.env.OLIVIADB_URL ??= url;
process.env.OLIVIADB_LETTA_ROOT = `letta-test-${randomUUID()}`;

function load() {
  type Run = (args: object, agent?: string | null) => Promise<any>;
  const tools = {} as Record<"archival_memory_insert" | "archival_memory_search", Run>;
  activate({
    capabilities: { tools: true },
    tools: {
      register(t: any) {
        const name = t.name as "archival_memory_insert" | "archival_memory_search";
        tools[name] = (args, agent = "agent-a") => t.run({ args, agent: { id: agent } });
        return () => {};
      },
    },
  });
  return tools;
}

const found = async (tools: ReturnType<typeof load>, args: object, agent?: string) =>
  JSON.parse(await tools.archival_memory_search(args, agent)).map((r: any) => r.content);

test("insert, then search by words, tags and dates, per agent", { skip }, async () => {
  const t = load();
  assert.deepEqual(Object.keys(t).sort(), ["archival_memory_insert", "archival_memory_search"]);
  for (const [content, tags] of [
    ["Database migration is planned for March", ["projects", "db"]],
    ["The migration of birds was in the news", ["news"]],
    ["Lunch is at noon", ["meetings"]],
  ] as const) {
    assert.match(await t.archival_memory_insert({ content, tags }), /^Inserted archival memory passage-/);
  }
  const both = await found(t, { query: "database migration" });
  assert.equal(both[0], "Database migration is planned for March");
  assert.deepEqual(await found(t, { query: "migration", tags: ["db", "absent"] }), [both[0]]);
  assert.deepEqual(await found(t, { query: "migration", tags: ["db", "news"], tag_match_mode: "all" }), []);
  assert.equal((await found(t, { query: "migration", tags: ["db", "news"] })).length, 2);
  assert.equal((await found(t, { query: "migration", top_k: 1 })).length, 1);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(
    (await found(t, { query: "lunch", start_datetime: today, end_datetime: today })).includes("Lunch is at noon"),
    true,
  );
  assert.deepEqual(await found(t, { query: "lunch", end_datetime: "2000-01-01" }), []);
  assert.deepEqual(await found(t, { query: "  " }), []);
  assert.deepEqual(await found(t, { query: "migration" }, "agent-b"), []);
});

test("refusals are tool errors", { skip }, async () => {
  const t = load();
  for (const args of [{ content: "" }, { content: "x", tags: "a" }]) {
    assert.equal((await t.archival_memory_insert(args)).status, "error");
  }
  for (const args of [
    { query: "x", top_k: 0 },
    { query: "x", tag_match_mode: "some" },
    { query: "x", end_datetime: "later" },
  ]) {
    assert.equal((await t.archival_memory_search(args)).status, "error");
  }
  assert.equal((await t.archival_memory_insert({ content: "x" }, null)).status, "error");
});

test("a fresh process finds what this one stored", { skip }, async () => {
  const marker = `serial ${randomUUID()}`;
  await load().archival_memory_insert({ content: `The printer has ${marker}` });
  const code = `
    import activate from "${new URL("../src/index.ts", import.meta.url).href}";
    const tools = {};
    activate({ capabilities: { tools: true }, tools: { register: (t) => ((tools[t.name] = t), () => {}) } });
    console.log(await tools.archival_memory_search.run({ args: { query: "printer" }, agent: { id: "agent-a" } }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  assert.ok(out.includes(marker), out);
});
