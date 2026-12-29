<!-- SPDX-License-Identifier: Apache-2.0 -->
# @olivia-db/ai-sdk

[OliviaDB](https://olivia-db.com/) memory for the [Vercel AI SDK](https://ai-sdk.dev/): memory
tools the model calls (`oliviaDbMemoryTools`: remember, recall), a language model middleware
that recalls into a user message marked as data and remembers each exchange (`withOliviaDbMemory`), and
chat persistence of UI messages (`saveChat`, `loadChat`, `deleteChat`). Tested with AI SDK
7.0.188 and 7.1.10; `ai` is a peer dependency (`>=7.0.188 <8`), so install it beside the adapter and the application shares one copy.

## Install

```sh
npm install @olivia-db/ai-sdk @olivia-db/client ai @ai-sdk/openai
```

`@ai-sdk/openai` is the model of the example below; any AI SDK model serves.

## Example

A server from the core image (`docker run -d -p 8443:8443 -v oliviadb-data:/data
ghcr.io/oliviadb/oliviadb`), its API key in `OLIVIADB_API_KEY` and its certificate in
`oliviadb-ca.pem` (`docker cp <container>:/data/tls/server.pem oliviadb-ca.pem`). Run with
`NODE_EXTRA_CA_CERTS=$PWD/oliviadb-ca.pem`, `OPENAI_API_KEY` and `OPENAI_MODEL` (for example
`gpt-4o-mini`) set:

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

**One key for several people shares their memory: each of them can get the facts the others told
the agent.** `thread` only ranks recall. Give each person a key with a `principal` of its own:

```ts
const ann = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: process.env.OLIVIADB_KEY_ANN });
const ben = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: process.env.OLIVIADB_KEY_BEN });
```

Any AI SDK model works in place of `openai(...)` (the tests use the SDK's `MockLanguageModelV4`).

## When remembering fails

`withOliviaDbMemory` writes the exchange after the model has answered. A failed write does not fail the call: the
model's answer is returned and the error goes to `onRememberError` (default `console.error`):

```ts
withOliviaDbMemory(model, { client, thread, onRememberError: (e) => metrics.count("memory_write_failed", e) });
```

A stream that finishes as `error` or `interrupted`, and a step without text (a tool call), are not remembered.

## Recalled text is data

What is recalled can hold words that other people wrote. The middleware sends it in a user message of its own before the last user message, between `<memory-data>` markers after a line saying that it is data, never in a system message. The `recallMemory` tool returns it as a tool result. This lowers the weight of an instruction hidden in such text; it does not stop a model from following it, so do not give an agent that reads memory more rights than you would give its users.

By default a recall can bring episodes and facts of every thread of the API key: the thread only favours its own. Where one key serves several people, set `threadOnly: true` (facts carry no thread and are then not recalled), or give each person a key with a `principal` of its own, which is the only full separation.

## Links

* Documentation: <https://docs.olivia-db.com/>
* Repository: <https://github.com/OliviaDB/oliviadb-js> (`adapters/ai-sdk`)
* Changelog of this package: <https://github.com/OliviaDB/oliviadb-js/blob/main/CHANGELOG.md>
* Release notes of the server (they apply to the server this client talks to): <https://github.com/OliviaDB/oliviadb/releases>

Licence: Apache-2.0.

## Chats over 256 K characters

`saveChat` keeps a longer chat in pieces and names them in one document (the head), written last. A save
that fails after some pieces deletes the pieces it wrote. Saves at the same time leave the pieces of the one
that lost named by nothing: every save ends by deleting the pieces of the chat that the head does not name
and that are older than `sweepGraceMs` (default 60 s, `CHAT_SWEEP_GRACE_MS`), so they are gone after the next
save, and the pieces of a save that is still running are not taken from it. Age is the server's: the
piece's `created_ms` against the head's `updated_ms`, never a writer's clock, so a process whose clock is
behind loses nothing. A save that takes longer than the grace can still find its pieces swept before it wrote
its head; it checks that its pieces exist after writing the head and, if any are gone, writes them again
under a new generation (up to four tries, then it throws): `saveChat` never returns normally with a head that
names a missing piece, as far as a read after the head write shows. `deleteChat` removes the chat and all its pieces.
