// SPDX-License-Identifier: Apache-2.0
/**
 * Mastra Memory with OliviaDB storage: threads, messages and working memory survive the process
 * and are shared by every instance that reaches OliviaDB. (A Mastra Agent takes the same
 * `memory`; the example drives Memory directly so it runs without a model.)
 *
 *   OLIVIADB_SERVER_URL=... OLIVIADB_API_KEY=... node examples/assistant.ts
 */
import { OliviaDbClient } from "@olivia-db/client";
import { MastraCompositeStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { OliviaDBMemoryStorage } from "../src/index.ts";

export function memory(client: OliviaDbClient, root: string[] = ["mastra", "example"]): Memory {
  const storage = new MastraCompositeStore({
    id: "oliviadb",
    domains: { memory: new OliviaDBMemoryStorage(client, root) },
  });
  return new Memory({ storage, options: { lastMessages: 10 } });
}

export function text(
  id: string,
  threadId: string,
  resourceId: string,
  role: "user" | "assistant",
  t: string,
  at: number,
) {
  return {
    id,
    threadId,
    resourceId,
    role,
    createdAt: new Date(at),
    content: { format: 2 as const, parts: [{ type: "text" as const, text: t }] },
  };
}

if (import.meta.main) {
  const m = memory(
    new OliviaDbClient({ baseUrl: process.env.OLIVIADB_SERVER_URL!, apiKey: process.env.OLIVIADB_API_KEY }),
  );
  const thread = await m.createThread({ resourceId: "user-1", title: "Support" });
  await m.saveMessages({ messages: [text("m1", thread.id, "user-1", "user", "My order 1234 is late.", Date.now())] });
  const { messages } = await m.recall({ threadId: thread.id });
  console.log(messages.map((x) => x.content.parts.map((p) => (p.type === "text" ? p.text : "")).join("")));
}
