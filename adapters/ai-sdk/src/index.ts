// SPDX-License-Identifier: Apache-2.0
/**
 * OliviaDB memory for the Vercel AI SDK (ai 7.0.185). The SDK has no memory interface of its
 * own; its documentation ("Memory", ai-sdk.dev/docs/agents/memory) describes memory
 * providers that hand the agent tools or wrap the model, and chat persistence as loading
 * and saving the UI messages of a chat ("Chatbot Message Persistence"). This package does
 * all three on OliviaDB:
 *
 *   - `oliviaDbMemoryTools({ client, thread })`: tools `recallMemory` and `rememberFact`;
 *   - `withOliviaDbMemory(model, { client, thread })`: the model wrapped with a middleware that
 *     puts what OliviaDB recalls for the conversation into the system prompt and remembers each
 *     exchange afterwards;
 *   - `saveChat` / `loadChat` / `deleteChat`: UI messages of a chat in OliviaDB agent state.
 */
import { OliviaDbClient } from "@olivia-db/client";
import { jsonSchema, tool, wrapLanguageModel } from "ai";
import type { LanguageModelMiddleware, Tool } from "ai";

export interface MemoryOptions {
  client: OliviaDbClient;
  /** OliviaDB thread the agent's episodes go to (e.g. the user or chat id). */
  thread: string;
  /** Token budget of recalled context. */
  budget?: number;
}

/** The tools `oliviaDbMemoryTools` gives an agent. */
export type OliviaDbMemoryTools = {
  recallMemory: Tool<{ query: string }, string>;
  rememberFact: Tool<{ text: string; entity?: string; attr?: string; value?: string }, string>;
};

/** Tools an agent calls itself to search and extend its long-term memory. */
export function oliviaDbMemoryTools({ client, thread, budget = 400 }: MemoryOptions): OliviaDbMemoryTools {
  return {
    recallMemory: tool({
      description:
        "Search long-term memory for what is known about a question. Returns memory lines with refs like [m1].",
      inputSchema: jsonSchema<{ query: string }>({
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      }),
      execute: async ({ query }) => (await client.recall({ query, budget, thread })).text,
    }),
    rememberFact: tool({
      description:
        "Remember something worth keeping (a fact the user stated, a decision). Facts are entity, attribute, value.",
      inputSchema: jsonSchema<{ text: string; entity?: string; attr?: string; value?: string }>({
        type: "object",
        properties: {
          text: { type: "string" },
          entity: { type: "string" },
          attr: { type: "string" },
          value: { type: "string" },
        },
        required: ["text"],
        additionalProperties: false,
      }),
      execute: async ({ text, entity, attr, value }) => {
        const facts = entity && attr && value ? [{ entity, attr, value }] : undefined;
        await client.remember({
          thread,
          text,
          step_id: await stepId(thread, text),
          entities: entity ? [entity] : undefined,
          facts,
        });
        return "remembered";
      },
    }),
  };
}

async function stepId(thread: string, text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${thread}\u0000${text}`));
  return Array.from(new Uint8Array(d).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

type StreamPart =
  Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>>["stream"] extends ReadableStream<infer P>
    ? P
    : never;

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];

/** The text of the last user message of a prompt. */
function lastUserText(prompt: CallOptions["prompt"]): string {
  const users = prompt.filter((m) => m.role === "user");
  const content = users[users.length - 1]?.content ?? [];
  return content
    .map((p) => (p.type === "text" ? p.text : ""))
    .filter(Boolean)
    .join(" ");
}

/** A language model middleware (specification v4) that recalls before and remembers after each call. */
export function oliviaDbMemoryMiddleware({ client, thread, budget = 400 }: MemoryOptions): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    transformParams: async ({ params }) => {
      const query = lastUserText(params.prompt);
      if (!query) return params;
      const r = await client.recall({ query, budget, thread });
      if (!r.text.trim()) return params;
      return {
        ...params,
        prompt: [{ role: "system", content: `What you remember (cite refs like [m1]):\n${r.text}` }, ...params.prompt],
      };
    },
    // The stream of `streamText` / `streamObject`: parts pass through unchanged, and when it
    // ends without an error part the exchange is remembered as `wrapGenerate` does.
    wrapStream: async ({ doStream, params }) => {
      const { stream, ...rest } = await doStream();
      const asked = lastUserText(params.prompt);
      let answered = "";
      let failed = false;
      const out = stream.pipeThrough(
        new TransformStream<StreamPart, StreamPart>({
          transform(part, controller) {
            if (part.type === "text-delta") answered += part.delta;
            else if (part.type === "error") failed = true;
            controller.enqueue(part);
          },
          async flush() {
            if (asked && !failed) {
              const text = `user: ${asked}\nassistant: ${answered}`;
              await client.remember({ thread, text, step_id: await stepId(thread, text) });
            }
          },
        }),
      );
      return { stream: out, ...rest };
    },
    wrapGenerate: async ({ doGenerate, params }) => {
      const result = await doGenerate();
      const asked = lastUserText(params.prompt);
      const answered = result.content
        .map((c) => (c.type === "text" ? c.text : ""))
        .filter(Boolean)
        .join(" ");
      if (asked) {
        const text = `user: ${asked}\nassistant: ${answered}`;
        await client.remember({ thread, text, step_id: await stepId(thread, text) });
      }
      return result;
    },
  };
}

/** A model `withOliviaDbMemory` can wrap: any AI SDK language model object. */
export type WrappableModel = Parameters<typeof wrapLanguageModel>[0]["model"];

/** `model` with OliviaDB memory around every call. */
export function withOliviaDbMemory(model: WrappableModel, opts: MemoryOptions): ReturnType<typeof wrapLanguageModel> {
  return wrapLanguageModel({ model, middleware: oliviaDbMemoryMiddleware(opts) });
}

/** Characters of JSON in one stored piece: a document is limited to 1 MiB (the request body limit). */
export const CHAT_PIECE = 256 * 1024;

/**
 * Chat persistence: the UI messages of a chat in OliviaDB agent state, replaced on save. A chat
 * that fits in one piece (`CHAT_PIECE` characters of JSON) is one document; a longer one is
 * split by messages into pieces in the namespace `[...root, chatId]`, written before the
 * document that names them, so a reader sees the old chat or the new one. (One message longer
 * than a piece is one piece of its own and must still fit in a document: 1 MiB.)
 */
export async function saveChat(
  client: OliviaDbClient,
  chatId: string,
  messages: unknown[],
  root: string[] = ["ai-sdk", "chats"],
): Promise<void> {
  const groups: unknown[][] = [];
  let size = 0;
  for (const m of messages) {
    const n = JSON.stringify(m).length + 1;
    if (groups.length === 0 || size + n > CHAT_PIECE) {
      groups.push([]);
      size = 0;
    }
    groups[groups.length - 1].push(m);
    size += n;
  }
  if (groups.length <= 1) {
    const old = await stateHead(client, chatId, root);
    await client.statePut({ namespace: root, key: chatId, value: { messages }, index: false });
    await dropPieces(client, chatId, root, old);
    return;
  }
  const old = await stateHead(client, chatId, root);
  const gen = crypto.randomUUID();
  for (let i = 0; i < groups.length; i++) {
    await client.statePut({
      namespace: [...root, chatId],
      key: `${gen}-${i}`,
      value: { messages: groups[i] },
      index: false,
    });
  }
  await client.statePut({ namespace: root, key: chatId, value: { gen, pieces: groups.length }, index: false });
  await dropPieces(client, chatId, root, old);
}

type Head = { messages?: unknown[]; gen?: string; pieces?: number } | null;

async function stateHead(client: OliviaDbClient, chatId: string, root: string[]): Promise<Head> {
  const it = await client.stateGet(root, chatId);
  return it ? (it.value as Head) : null;
}

async function dropPieces(client: OliviaDbClient, chatId: string, root: string[], head: Head): Promise<void> {
  if (!head?.gen) return;
  for (let i = 0; i < (head.pieces ?? 0); i++) await client.stateDelete([...root, chatId], `${head.gen}-${i}`);
}

export async function loadChat<T = unknown>(
  client: OliviaDbClient,
  chatId: string,
  root: string[] = ["ai-sdk", "chats"],
): Promise<T[]> {
  // A save that runs meanwhile replaces the head and drops the pieces this read follows: the
  // head is read again (a piece missing under a head that has not changed is an error).
  for (let attempt = 0; ; attempt++) {
    const head = await stateHead(client, chatId, root);
    if (!head) return [];
    if (!head.gen) return (head.messages ?? []) as T[];
    const out: T[] = [];
    let complete = true;
    for (let i = 0; i < (head.pieces ?? 0) && complete; i++) {
      const it = await client.stateGet([...root, chatId], `${head.gen}-${i}`);
      if (it) out.push(...((it.value as { messages: T[] }).messages ?? []));
      else complete = false;
    }
    if (complete) return out;
    if (attempt >= 3 || (await stateHead(client, chatId, root))?.gen === head.gen)
      throw new Error(`a piece of chat ${chatId} is missing`);
  }
}

export async function deleteChat(
  client: OliviaDbClient,
  chatId: string,
  root: string[] = ["ai-sdk", "chats"],
): Promise<void> {
  await client.stateDelete(root, chatId);
  await client.stateDelete([...root, chatId], undefined, true);
}
