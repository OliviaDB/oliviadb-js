<!-- SPDX-License-Identifier: Apache-2.0 -->
# @olivia-db/ai-sdk

[OliviaDB](https://olivia-db.com/) memory for the [Vercel AI SDK](https://ai-sdk.dev/): memory
tools the model calls (`oliviaDbMemoryTools`: remember, recall), a language model middleware
that recalls into the system prompt and remembers each exchange (`withOliviaDbMemory`), and
chat persistence of UI messages (`saveChat`, `loadChat`, `deleteChat`). Tested with AI SDK
7.0.185.

## Install

```sh
npm install @olivia-db/ai-sdk @olivia-db/client ai
```

## Example

```ts
import { OliviaDbClient } from "@olivia-db/client";
import { oliviaDbMemoryTools, withOliviaDbMemory } from "@olivia-db/ai-sdk";
import { generateText, stepCountIs } from "ai";
import { openai } from "@ai-sdk/openai";

const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: process.env.OLIVIADB_API_KEY });
const thread = "support-42";
const r = await generateText({
  model: withOliviaDbMemory(openai(process.env.OPENAI_MODEL!), { client, thread }),
  tools: oliviaDbMemoryTools({ client, thread }),
  stopWhen: stepCountIs(3),
  prompt: "Where does Ann work?",
});
console.log(r.text);
```

Any AI SDK model works in place of `openai(...)` (the tests use the SDK's `MockLanguageModelV4`).

## Links

* Documentation: <https://docs.olivia-db.com/>
* Repository: <https://github.com/OliviaDB/oliviadb-js> (`adapters/ai-sdk`)
* Changelog of this package: <https://github.com/OliviaDB/oliviadb-js/blob/main/CHANGELOG.md>
* Release notes of the server (they apply to the server this client talks to): <https://github.com/OliviaDB/oliviadb/releases>

Licence: Apache-2.0.
