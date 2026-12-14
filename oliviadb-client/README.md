<!-- SPDX-License-Identifier: Apache-2.0 -->
# @olivia-db/client

The TypeScript client of [OliviaDB](https://olivia-db.com/)'s network API: agent memory
(remember, recall), agent state, layer-1 reads and writes of aggregates, change streams, and
the native protocol (`@olivia-db/client/native`, Node.js: one connection, many requests,
rows decoded only when a field is read). A list of node URLs fails over to the primary.

## Install

```sh
npm install @olivia-db/client
```

Node.js 22.18 or later.

## Example

A server from the core image (`docker run -d -p 8443:8443 -v oliviadb-data:/data
ghcr.io/oliviadb/oliviadb`), its API key in `OLIVIADB_API_KEY` and its certificate in
`NODE_EXTRA_CA_CERTS`:

```ts
import { OliviaDbClient } from "@olivia-db/client";

const db = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: process.env.OLIVIADB_API_KEY });
await db.remember({ thread: "t1", step_id: "ann-1", text: "Ann works at Acme.",
  facts: [{ entity: "Ann", attr: "employer", value: "Acme" }] });
console.log((await db.recall({ query: "Where does Ann work?", budget: 300 })).text);
```

Failures throw `OliviaDbError` (an RFC 9457 problem document); retryable ones are retried as
the network API defines. A refusal is of a subclass a caller can handle apart: `NotFoundError`,
`ConflictError`, `PreconditionFailedError`, `ForbiddenError`, `InvalidRequestError`,
`UnavailableError` (not done: sending it again is safe) and `OutcomeUnknownError` (a write that
was sent and whose answer did not come: read before you write again); the problem's members are
`e.index`, `e.existing`, `e.grant`, `e.limit`, `e.field` and `e.target`. Transport failures are
these errors too (the `TypeError` of `fetch` is their `cause`). After a request was sent and no
answer came, only reads and `remember` with a `step_id` are sent again (to the next node); any
other write ends as `OutcomeUnknownError`. A request gives up after `timeoutMs` (30 s). A server
with a certificate of its own: `caFile` (or `ca`); `client.close()` (or `using client = ..`) ends
the client.

The native protocol (`NativeClient`) times out too (`timeout(ms)`, 30 s) and fails the same way: a
JSON frame with an error status and an ERROR frame are one error. `ReconnectingNativeClient`
(`ReconnectingNativeClient.tcp(["db1:7000", "db2:7000"], "token", key)`) connects again after a
restart or failover, trying the nodes in order: it sends again a request that never left and a
read, never a write that was sent.

## Await every write

Every write of the typed API (`db.insert`, `db.update`, `db.put`, `db.delete`, `t.update...` inside
`db.txn`, `db.commit`) returns a promise. A promise nobody awaits is a write nobody checked: its
failure is an unhandled rejection, and the program goes on as if the data were stored. Turn on the
`@typescript-eslint/no-floating-promises` rule for code that uses the client (it needs type-aware
linting):

```js
// eslint.config.js
export default [{ rules: { "@typescript-eslint/no-floating-promises": "error" } }];
```

A transaction is closed when it is sent: an operation added afterwards (a callback that keeps the
`t` it was given, an `updateChecked` nobody awaited) throws `TxnClosedError` instead of being lost.
Refs OliviaDB/oliviadb#107.

## Links

* Documentation: <https://docs.olivia-db.com/>
* Repository: <https://github.com/OliviaDB/oliviadb-js>

Licence: Apache-2.0.
