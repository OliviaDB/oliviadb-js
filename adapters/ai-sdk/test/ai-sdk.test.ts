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
  const r2 = await generateText({
    model: reader,
    tools: oliviaDbMemoryTools({ client: client(), thread }),
    stopWhen: stepCountIs(3),
    prompt: "Where does Ana live?",
  });
  assert.equal(r2.text, "Porto.");
  assert.match(seen, /Ana \w+: Porto/); // the fact as OliviaDB keeps it (attribute names are canonicalized)
});

test("memory middleware: an earlier exchange is recalled into the system prompt", { skip }, async () => {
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
  const system = prompts[1]
    .filter((m: any) => m.role === "system")
    .map((m: any) => m.content)
    .join("\n");
  assert.match(system, /7781/);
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
  const system = prompts[1]
    .filter((m: any) => m.role === "system")
    .map((m: any) => m.content)
    .join("\n");
  assert.match(system, /7781/);
});
