<!-- SPDX-License-Identifier: Apache-2.0 -->
# @olivia-db/langgraph

[OliviaDB](https://olivia-db.com/) persistence for [LangGraph.js](https://langchain-ai.github.io/langgraphjs/):
a checkpointer (`OliviaDBSaver`, a `BaseCheckpointSaver`) and a long-term memory store
(`OliviaDBStore`, a `BaseStore`) over OliviaDB agent state. The storage layout is the one of the Python
package `oliviadb-langgraph`: a thread written by one language is read by the other. The checkpointer passes
LangGraph.js's own validation suite (`@langchain/langgraph-checkpoint-validation` 1.2.1, 720 tests).
Tested with `@langchain/langgraph-checkpoint` 1.2.3.

## Install

```sh
npm install @olivia-db/langgraph @olivia-db/client @langchain/langgraph-checkpoint @langchain/core @langchain/langgraph
```

`@langchain/core` (>=1.5.5 <2) and `@langchain/langgraph-checkpoint` (>=1.2.3 <2) are peer dependencies, so the
application and this package share one copy of each. `OliviaDBStore.search` takes any `limit` and `offset`: the
server's pages are at most 1000, and the store follows the cursors.

## Example

A server from the core image (`docker run -d -p 8443:8443 -v oliviadb-data:/data
ghcr.io/oliviadb/oliviadb`), its API key in `OLIVIADB_API_KEY` and its certificate in
`oliviadb-ca.pem` (`docker cp <container>:/data/tls/server.pem oliviadb-ca.pem`); run with
`NODE_EXTRA_CA_CERTS=$PWD/oliviadb-ca.pem`:

```ts
import { OliviaDbClient } from "@olivia-db/client";
import { OliviaDBSaver, OliviaDBStore } from "@olivia-db/langgraph";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";

const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: process.env.OLIVIADB_API_KEY });
const builder = new StateGraph(MessagesAnnotation)
  .addNode("support", () => ({ messages: [] }))
  .addEdge(START, "support")
  .addEdge("support", END);
const graph = builder.compile({ checkpointer: new OliviaDBSaver(client), store: new OliviaDBStore(client) });
await graph.invoke({ messages: [] }, { configurable: { thread_id: "support-1" } });
```

`new OliviaDBSaver(client, { root, serde, singleWriter })`: `root` is where the documents live (default
`["langgraph", "default"]`); `singleWriter: true` lets a checkpoint take one child, and a second run that continues
from the same parent gets `ConcurrentRunError` before it writes anything (it also refuses forking a thread
from an older checkpoint). `new OliviaDBStore(client, { root })`: default `["langgraph-store"]`.

`new OliviaDBStore(client, { root, searchMode, minScore, defaultTtl })`: `searchMode` is `"hybrid"` (the default:
BM25 fused with the embedder), `"semantic"` (the embedder's cosine only) or `"lexical"` (BM25 alone, on a 0.6
server; a server before 0.6 refuses it); `minScore` cuts hits on the scale of the mode; `defaultTtl` (minutes)
applies to every put. A thread id, key or namespace component that is empty or holds NUL or U+0001 is refused
before any request. `OliviaDBSaver.list` without a thread orders by checkpoint id over all threads, and the saver
reads a checkpoint's channels with one `stateGetMany`.

## Sharing threads with Python

Both languages write the same documents:

| Namespace under the root | Key | Document |
|---|---|---|
| `ckpt/<thread>/<ns>` | checkpoint id | `{c, m, parent, run}`: the checkpoint without channel values, its metadata, the parent id, the metadata's `run_id` |
| `blobs/<thread>/<ns>` | `["channel", "version"]` | one channel value, stored once per version |
| `writes/<thread>/<ns>/<checkpoint id>` | `["task id", index]` | a pending write |
| `parts/<thread>/<ns>` | `["c" \| "m" \| "b" \| "w", ..., i]` | piece `i` of a value too large for one document |
| `claims/<thread>/<ns>` | parent checkpoint id | its one child (`singleWriter`) |

**Channel versions.** Values are stored per thread under `[channel, version]` and every branch of a thread
shares them, so a fork from an older checkpoint (`updateState`) must not produce the version numbers of the
original branch's later steps. `getNextVersion` gives a string, the integer part plus one and a random
fraction (as the Python package does: `000...0004.0.5488135039273248`), so each fork has versions of its own.
A thread written by an earlier release has integer versions and goes on with integers (strings and integers
do not compare with each other in LangGraph), so such a thread cannot be forked: a `put` whose parent is not the
thread's newest checkpoint (`updateState` from an older checkpoint) is refused with `LegacyThreadForkError`, because it
would overwrite the values of the original branch; start a new thread to fork. The thread can still be read and continued
(0.6.1 notes and the upgrade page of the server's documentation). A reader accepts both.

`<ns>` is `-` for the root graph and `~name` otherwise. A key that is a list is its JSON text as Python's
`json.dumps` writes it. A value is `{t, d}` (the serde's type and its bytes in base64), or `{t, n, pk}` when the
base64 text is longer than 256 KiB. The store keeps an item as the document `key` under `root + namespace`.

The value formats are the serde's: LangGraph.js writes and reads `json`; Python's default serde writes
`msgpack`, which this package does not read. For threads that both languages use, give the Python
checkpointer `oliviadb_langgraph.JsonSerde`, which writes `json` (plain data only: LangGraph's message classes
serialize differently in the two languages).

A thread can be continued by the other language: versions are strings in both, and a thread with integer versions
(written by 0.6.0 of this package) goes on with integers in Python and here. `JsonSerde` writes `None` as `json`
(`null`), an `Interrupt` as LangChain's constructor envelope and a node's exception as plain data; this package also reads the type `null` that
Python's default serde writes, and a value of type `msgpack` is refused with a message that names `JsonSerde`.

Run in both directions against a 0.6.4 server (`test/cross.test.ts`): a thread that Python interrupted is resumed here with
`Command({ resume })`, and a thread whose node failed in Python shows `next` and the `__error__` write here and goes on.
One limit that is LangGraph's, not the saver's: the two libraries derive task ids differently, so a task of a Python
thread has an empty `interrupts` list in `getState` here (the interrupt is in the saved writes, and the resume works).

Not in this package, as LangGraph.js's interfaces have no counterpart: transcripts, `delete_for_runs`, `prune`,
`copy_thread`, a TTL per put, and the client-side embedding function of the Python store (the server's own search ranks a
`query`). Documents of those kinds written by Python are left alone (`deleteThread` deletes them).

Behaviour worth knowing: `saver.list({})` (no thread) returns the checkpoints of all threads, newest checkpoint id first
(as `PostgresSaver` does), and `limit` counts after that order; with a `thread_id` it lists that thread.
`new OliviaDBStore(client, { defaultTtl: 60 })` gives every put a TTL of 60 minutes (positive, in minutes; the
Python package's `ttl={"default_ttl": ...}`); unset, items are kept for ever.

## Tests

`npm test` runs, against a server (`OLIVIADB_SERVER_URL`, `OLIVIADB_API_KEY`), the validation suite
(`test/validation.spec.ts`, vitest), the cross-language test (`test/cross.test.ts`: Python writes and JavaScript
reads, and the reverse; `OLIVIADB_PYTHON` names an interpreter with `oliviadb-langgraph` installed) and the tests
of the store, the pieces and `singleWriter`; each skips without its environment.

## Links

[Changelog](https://github.com/OliviaDB/oliviadb-js/blob/main/CHANGELOG.md), [OliviaDB](https://olivia-db.com/),
[documentation](https://docs.olivia-db.com/).
