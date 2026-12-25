// SPDX-License-Identifier: Apache-2.0
// Against a real oliviadb-server named by OLIVIADB_SERVER_URL and OLIVIADB_API_KEY, with the AI SDK's
// own MockLanguageModelV4 as the model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OliviaDbClient } from "@olivia-db/client";
import { generateText, stepCountIs, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { deleteChat, oliviaDbMemoryTools, loadChat, saveChat, withOliviaDbMemory } from "../src/index.ts";
import { ask } from "../examples/agent.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";
const client = () => new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const reply = (content: any[], unified: "stop" | "tool-calls" = "stop") => ({
  content,
  finishReason: { unified, raw: unified },
  usage,
  warnings: [],
});

/** The text of the memory message of a prompt: a user message; no system message holds recalled text. */
function recalled(prompt: any[]): string {
  assert.deepEqual(
    prompt.filter((m) => m.role === "system" && /memory-data|7781/.test(m.content)),
    [],
  );
  const texts = prompt.filter((m) => m.role === "user").flatMap((m) => m.content.map((c: any) => c.text as string));
  const memory = texts.filter((t) => t.includes("<memory-data>"));
  assert.equal(memory.length, 1);
  assert.equal(memory[0].match(/<\/memory-data>/g)?.length, 1); // recalled text cannot close the block
  return memory[0];
}

test("memory tools: the model remembers a fact, then recalls it in another thread", { skip }, async () => {
  const thread = `t-${randomUUID()}`;
  const writer = new MockLanguageModelV4({
    doGenerate: [
      reply(
        [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "rememberFact",
            input: JSON.stringify({ text: "Ana lives in Porto.", entity: "Ana", attr: "city", value: "Porto" }),
          },
        ],
        "tool-calls",
      ),
      reply([{ type: "text", text: "Noted." }]),
    ],
  });
  const r1 = await generateText({
    model: writer,
    tools: oliviaDbMemoryTools({ client: client(), thread }),
    stopWhen: stepCountIs(3),
    prompt: "I live in Porto.",
  });
  assert.equal(r1.text, "Noted.");
  let seen = "";
  const reader = new MockLanguageModelV4({
    doGenerate: async (opts: any) => {
      const results = opts.prompt.filter((m: any) => m.role === "tool").flatMap((m: any) => m.content);
      if (results.length === 0)
        return reply(
          [
            {
              type: "tool-call",
              toolCallId: "c2",
              toolName: "recallMemory",
              input: JSON.stringify({ query: "Where does Ana live?" }),
            },
          ],
          "tool-calls",
        );
      seen = JSON.stringify(results);
      return reply([{ type: "text", text: "Porto." }]);
    },
  });
  // A fact carries no thread: it is recalled only without `threadOnly`.
  const r2 = await generateText({
    model: reader,
    tools: oliviaDbMemoryTools({ client: client(), thread, threadOnly: false }),
    stopWhen: stepCountIs(3),
    prompt: "Where does Ana live?",
  });
  assert.equal(r2.text, "Porto.");
  assert.match(seen, /Ana \w+: Porto/); // the fact as OliviaDB keeps it (attribute names are canonicalized)
});

test("memory middleware: an earlier exchange is recalled as data, not as instructions", { skip }, async () => {
  const thread = `t-${randomUUID()}`;
  const prompts: any[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts: any) => {
      prompts.push(opts.prompt);
      return reply([
        { type: "text", text: prompts.length === 1 ? "Got it, your order number is 7781." : "It is 7781." },
      ]);
    },
  });
  assert.equal(await ask(model, client(), thread, "My order number is 7781."), "Got it, your order number is 7781.");
  assert.equal(await ask(model, client(), thread, "What is my order number?"), "It is 7781.");
  assert.match(recalled(prompts[1]), /7781/);
});

test("chat persistence: UI messages saved, loaded by a new client, deleted", { skip }, async () => {
  const id = randomUUID();
  const root = ["ai-sdk-test", randomUUID()];
  const msgs = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
    { id: "a1", role: "assistant", parts: [{ type: "text", text: "hello" }] },
  ];
  await saveChat(client(), id, msgs, root);
  assert.deepEqual(await loadChat(client(), id, root), msgs);
  await deleteChat(client(), id, root);
  assert.deepEqual(await loadChat(client(), id, root), []);
});

test(
  "chat persistence: a chat over the 1 MiB document limit is kept in pieces and replaced whole",
  { skip },
  async () => {
    const id = randomUUID();
    const root = ["ai-sdk-test", randomUUID()];
    const big = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `m${i}`,
        role: i % 2 ? "assistant" : "user",
        parts: [{ type: "text", text: "x".repeat(100_000) }],
      }));
    await saveChat(client(), id, big(14), root); // 1.4 MB: 413 as one document
    assert.deepEqual(await loadChat(client(), id, root), big(14));
    await saveChat(client(), id, big(8), root); // replaced: the pieces of the first save are gone
    assert.deepEqual(await loadChat(client(), id, root), big(8));
    await saveChat(client(), id, big(1), root); // small again: one document, no pieces left
    assert.deepEqual(await loadChat(client(), id, root), big(1));
    assert.deepEqual(await client().stateList([...root, id]), []);
    await saveChat(client(), id, big(14), root);
    await deleteChat(client(), id, root);
    assert.deepEqual(await loadChat(client(), id, root), []);
    assert.deepEqual(await client().stateList([...root, id]), []);
  },
);

test("memory middleware: an exchange made with streamText is remembered too", { skip }, async () => {
  const thread = `t-${randomUUID()}`;
  const prompts: any[] = [];
  const usageV = usage;
  const stream = (text: string) => ({
    stream: new ReadableStream({
      start(c) {
        c.enqueue({ type: "stream-start", warnings: [] });
        c.enqueue({ type: "text-start", id: "t" });
        for (const w of text.split(" ")) c.enqueue({ type: "text-delta", id: "t", delta: w + " " });
        c.enqueue({ type: "text-end", id: "t" });
        c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usageV });
        c.close();
      },
    }),
  });
  const model = new MockLanguageModelV4({
    doStream: async (opts: any) => {
      prompts.push(opts.prompt);
      return stream(prompts.length === 1 ? "Noted, order 7781." : "It is 7781.");
    },
  });
  const wrapped = withOliviaDbMemory(model, { client: client(), thread });
  const r1 = streamText({ model: wrapped, prompt: "My order number is 7781." });
  assert.equal((await r1.text).trim(), "Noted, order 7781.");
  // The exchange is stored when the stream ends; the second call recalls it.
  const r2 = streamText({ model: wrapped, prompt: "What is my order number?" });
  await r2.text;
  assert.match(recalled(prompts[1]), /7781/);
});

test(
  "rememberFact: a correction with the same text and a new value is recorded (OliviaDB/oliviadb#401)",
  { skip },
  async () => {
    const tools = oliviaDbMemoryTools({ client: client(), thread: `t-${randomUUID()}` });
    const ctx = { toolCallId: "c", messages: [], context: {} } as any;
    const same = { entity: "Zed", attr: "employer" };
    assert.equal(
      await tools.rememberFact.execute!({ ...same, text: "Zed works at Acme.", value: "Acme" }, ctx),
      "remembered",
    );
    assert.equal(
      await tools.rememberFact.execute!({ ...same, text: "Zed works at Beta.", value: "Beta" }, ctx),
      "remembered",
    );
  },
);

test(
  "rememberFact: a fact the server rejected is reported with its reason, not as remembered (OliviaDB/oliviadb#542)",
  { skip },
  async () => {
    const tools = oliviaDbMemoryTools({ client: client(), thread: `t-${randomUUID()}` });
    const ctx = { toolCallId: "c", messages: [], context: {} } as any;
    // the value "Beta" does not occur in the text: the server's decision is Rejected
    const r = await tools.rememberFact.execute!(
      { text: "Zed works here.", entity: "Zed", attr: "employer", value: "Beta" },
      ctx,
    );
    assert.equal(typeof r, "string");
    assert.match(r as string, /^not remembered/);
    assert.match(r as string, /not found in the episode text/);
  },
);

test(
  "memory middleware: no episode for a tool-call step, none for an interrupted stream, a failed write keeps the answer (OliviaDB/oliviadb#403)",
  { skip },
  async () => {
    const thread = `t-${randomUUID()}`;
    const c = client();
    const episodes = async () => {
      const r = await c.recall({ query: "question", budget: 2000, thread });
      return r.text;
    };
    // 1. a tool-call step has no text: nothing is remembered
    const toolStep = new MockLanguageModelV4({
      doGenerate: async () => reply([{ type: "tool-call", toolCallId: "1", toolName: "x", input: "{}" }], "tool-calls"),
    });
    await generateText({
      model: withOliviaDbMemory(toolStep, { client: c, thread }),
      prompt: "question one",
      stopWhen: stepCountIs(1),
    });
    assert.doesNotMatch(await episodes(), /question one/);
    // 2. a stream that finishes as "interrupted" is not remembered
    const interrupted = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(k) {
            k.enqueue({ type: "stream-start", warnings: [] });
            k.enqueue({ type: "text-start", id: "t" });
            k.enqueue({ type: "text-delta", id: "t", delta: "partial" });
            k.enqueue({ type: "text-end", id: "t" });
            k.enqueue({ type: "finish", finishReason: { unified: "interrupted", raw: "x" }, usage });
            k.close();
          },
        }),
      }),
    });
    await streamText({ model: withOliviaDbMemory(interrupted, { client: c, thread }), prompt: "question two" }).text;
    assert.doesNotMatch(await episodes(), /question two/);
    // 3. a write that fails does not lose the answer
    const seen: unknown[] = [];
    const bad = client();
    bad.remember = async () => {
      throw new Error("boom");
    };
    const ok = new MockLanguageModelV4({ doGenerate: async () => reply([{ type: "text", text: "hi" }]) });
    const r = await generateText({
      model: withOliviaDbMemory(ok, { client: bad, thread, onRememberError: (e) => seen.push(e) }),
      prompt: "question three",
    });
    assert.equal(r.text, "hi");
    assert.equal(seen.length > 0, true);
  },
);

test("threadOnly: another thread's episode is not recalled", { skip }, async (tc) => {
  // A server older than 0.6.0 ignores thread_only; the new one refuses it without a thread.
  const supported = await client()
    .recall({ query: "probe", thread_only: true })
    .then(
      () => false,
      () => true,
    );
  if (!supported) return tc.skip("the server does not know recall thread_only (before 0.6.0)");
  // OliviaDB/oliviadb#399: with `thread` alone another thread's episode of the same key is recalled.
  const a = `a-${randomUUID()}`;
  const b = `b-${randomUUID()}`;
  const word = `quokka${randomUUID().slice(0, 8)}`;
  await client().remember({ thread: a, text: `The secret pet is ${word}.`, step_id: randomUUID() });
  await client().remember({ thread: b, text: "Something unrelated about tea.", step_id: randomUUID() });
  const ctx = { toolCallId: "t", messages: [], context: {} } as any;
  const open = oliviaDbMemoryTools({ client: client(), thread: b, threadOnly: false });
  assert.match((await open.recallMemory.execute!({ query: `What is ${word}?` }, ctx)) as string, new RegExp(word));
  // The default with a thread: only that thread.
  const only = oliviaDbMemoryTools({ client: client(), thread: b });
  assert.doesNotMatch(
    (await only.recallMemory.execute!({ query: `What is ${word}?` }, ctx)) as string,
    new RegExp(word),
  );
});

test(
  "chat persistence: a failed or lost save leaves no pieces behind and the next save sweeps them (OliviaDB/oliviadb#402)",
  { skip },
  async () => {
    const id = randomUUID();
    const root = ["ai-sdk-test", randomUUID()];
    const c = client();
    const msg = (i: number, n: number) => ({
      id: `m${i}`,
      role: "user",
      parts: [{ type: "text", text: "x".repeat(n) }],
    });
    // A save whose second piece is refused (413: a message over 1 MiB): the first piece is deleted again.
    await assert.rejects(saveChat(c, id, [msg(0, 300_000), msg(1, 1_100_000)], root));
    assert.deepEqual(await c.stateList([...root, id]), []);
    // Four saves at once of a chat in pieces: afterwards (with no grace for the sweep) only the pieces
    // of the head are left, and the chat loads whole.
    const chat = (p: string) => Array.from({ length: 6 }, (_, i) => ({ ...msg(i, 90_000), id: `${p}${i}` }));
    await Promise.all(["A", "B", "A", "B"].map((p) => saveChat(c, id, chat(p), root, { sweepGraceMs: 0 })));
    await saveChat(c, id, chat("C"), root, { sweepGraceMs: 0 });
    const head = (await c.stateGet(root, id))!.value as { gen: string; pieces: number };
    const keys = (await c.stateList([...root, id])).map((it) => it.key);
    assert.deepEqual(
      keys.filter((k) => !k.startsWith(`${head.gen}-`)),
      [],
    );
    assert.equal(keys.length, head.pieces);
    assert.deepEqual(await loadChat(c, id, root), chat("C"));
    // The pieces of a save that may be in progress (young) are left alone by the default sweep.
    await c.statePut({ namespace: [...root, id], key: `${Date.now()}_other-0`, value: { messages: [] }, index: false });
    await saveChat(c, id, chat("D"), root);
    assert.equal(
      (await c.stateList([...root, id])).some((it) => it.key.includes("_other-")),
      true,
    );
    await saveChat(c, id, chat("E"), root, { sweepGraceMs: 0 });
    assert.equal(
      (await c.stateList([...root, id])).some((it) => it.key.includes("_other-")),
      false,
    );
    await deleteChat(c, id, root);
  },
);

// OliviaDB/oliviadb#540: a save whose head write is held until another save has finished (and swept).
for (const mode of ["skew", "slow"] as const) {
  test(
    `chat persistence: a save in progress is not lost to another save's sweep (${mode}, OliviaDB/oliviadb#540)`,
    {
      skip,
    },
    async () => {
      const root = ["ai-sdk-test", randomUUID()];
      const a = client();
      const b = client();
      const big = Array.from({ length: 8 }, (_, i) => ({
        id: `m${i}`,
        role: "user",
        parts: [{ type: "text", text: String(i).repeat(100_000) }],
      }));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let piecesWritten!: () => void;
      const written = new Promise<void>((r) => (piecesWritten = r));
      const put = a.statePut.bind(a);
      a.statePut = async (args) => {
        if (args.namespace.length === root.length && (args.value as { gen?: string })?.gen) {
          piecesWritten();
          await gate; // hold A's head write
        }
        return put(args);
      };
      const realNow = Date.now;
      if (mode === "skew") Date.now = () => realNow() - 120_000; // A's clock is two minutes behind
      const saving = saveChat(a, "c", big, root);
      await written;
      Date.now = realNow;
      if (mode === "slow") await new Promise((r) => setTimeout(r, 1500));
      await saveChat(b, "c", [{ id: "x", role: "user", parts: [{ type: "text", text: "small" }] }], root, {
        sweepGraceMs: mode === "slow" ? 1000 : undefined,
      });
      release();
      await saving;
      assert.deepEqual(await loadChat(b, "c", root), big); // the chat A saved last loads whole
      await deleteChat(b, "c", root);
    },
  );
}
