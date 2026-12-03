// SPDX-License-Identifier: Apache-2.0
/**
 * An AI SDK agent with OliviaDB memory: tools for the agent, memory middleware around the model,
 * and the chat's UI messages saved in OliviaDB. Pass any AI SDK model (e.g. openai("...")); the
 * test drives it with the SDK's MockLanguageModelV4.
 */
import { OliviaDbClient } from "@olivia-db/client";
import { generateText, stepCountIs } from "ai";
import { oliviaDbMemoryTools, withOliviaDbMemory, type WrappableModel } from "../src/index.ts";

export async function ask(
  model: WrappableModel,
  client: OliviaDbClient,
  thread: string,
  prompt: string,
): Promise<string> {
  const r = await generateText({
    model: withOliviaDbMemory(model, { client, thread }),
    tools: oliviaDbMemoryTools({ client, thread }),
    stopWhen: stepCountIs(3),
    prompt,
  });
  return r.text;
}
