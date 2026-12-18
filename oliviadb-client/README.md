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

### CommonJS and ES modules

The package ships ES modules and a CommonJS build: `import` and `require` both work, for the
root and for every subpath (`/native`, `/dsl`, `/schema`, `/testing`), and TypeScript finds the
declarations under `module: commonjs` (`moduleResolution: node10`, through `typesVersions`),
`node16` and `nodenext`. A NestJS project with its default `tsconfig` can use the generated clients.

### Change streams and versions

A change stream keeps at most `highWaterMark` frames (default 4096, `CHANGE_BUFFER`) for a reader that
is not waiting: `db.changes(path, { highWaterMark })`, `db.watchStream`, `NativeClient.changes`. A reader
that falls further behind gets the frames kept, then an `OliviaDbError` with status 503 `change buffer
full`, and the stream is cancelled: open it again from the position of the last change read. The
protocol has no per-stream credit yet, so this is the client's own limit.

A version (`asOf`, `unchangedSince`, `getVersioned`) is a `bigint` or its decimal text, never a
`number`: it is above 2^53 - 1 and would round.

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

## Writes the client cannot express are refused

A write never loses part of what you gave it silently:

* A property an insert or a patch does not know (`{ ...dto, emial }`) throws `RequestRefusedError`
  naming it; the compiler's excess-property check does not see through spreads and DTOs.
* In a patch `null` clears an optional field and `undefined` throws (it used to change nothing);
  `t.updateChecked` clears an optional field that the function sets to `null` or removes. Its
  function gets the model with only the fields the patch type grants assignable (`m.status = ...`
  is a compile error when the profile does not grant it); a change to a key, a path or a child
  listing throws instead of being dropped.
* `PlainDate.of`/`parse`, `Instant.parse` and `new Decimal` refuse an impossible value
  (`2026-02-31`, `24:61:99`, a negative scale); a date is never rolled over to another one.
  `Instant.parse` also takes an RFC 3339 offset (`2026-12-16T10:00:00+02:00`) and gives the UTC instant.
  `new PlainDate(days)` took raw days since 1970-01-01 (`new PlainDate(2026)` was 1975-07-20); the
  constructor is now private and throws `TypeError`: use `PlainDate.of(2026, 12, 16)`,
  `PlainDate.parse("2026-12-16")` or, for raw days, `PlainDate.fromEpochDays(n)`.
* `db.update(node, {})` and `{ set: {} }` throw `RequestRefusedError`: a patch sets or adds a field.
* A listing with `where` counts `limit` in nodes **examined**, so a page can be empty and still have
  a `next`: an empty page is not the end. `db.listAll` and `db.pages` follow `next` to the end; a loop
  of your own must stop on `next === undefined`, never on `nodes.length === 0`. `count`, `sum`, `min`
  and `max` use `limit` as a page size only and always read the whole listing.
* A listing takes `cursor` (a page's `next` as it is; not together with `after`), `from` (the first key, included)
  and `order: "desc"` (reverse key order: `db.list(Posting.of(acct), { order: "desc", limit: 20 })` are the last
  postings). `from` and `desc` need a server that offers `list.from` and `list.desc`; an older one refuses the request.

* `db.txn(f)` runs `f` again on a stale precondition (a 412 without a `field`), `retries` times
  (default 3). When `f` builds the same operations as the run that was refused (the version it gave
  `unchangedSince` came from the caller), the 412 is thrown after one request: the same request
  cannot succeed.
* `NativeClient` sends a request again while the server answers 503 `busy` (up to 10 s, `busyRetry(ms)`;
  0 turns it off), as `OliviaDbClient` does for 429 and 503.

Refs OliviaDB/oliviadb#338, #339, #340, #341, #350, #262.

## Where a change stream starts

`db.watchStarted(paths)` opens the change stream now, on either protocol, and resolves once the server has fixed
its start, so a write made after it resolves is on the stream. `start` is that position (`null`, with
`startConfirmed` false, against a server older than 0.6), `changes` is the async iterable and `close()` ends it.
Below it, `NativeClient.changesStarted` returns after `STARTED` and `OliviaDbClient.changeStream` after the event
stream's `started` event, waiting `startedWaitMs` (3000) for a server that sends none.

```ts
const stream = await db.watchStarted(Customer.any().accounts());
const since = stream.start; // null before 0.6
for await (const change of stream.changes) { /* ... */ }
```

## Reading and searching agent state

`client.stateGetMany(namespace, keys)` reads up to 100 keys in one request (`POST /v1/state/get_many`, servers
from 0.6; one entry per key, `null` where there is none) and reads key by key on a server without the route.
`stateSearch` also takes `lexical` (BM25 alone), `only_matches` (only items that share a word with the query)
and `min_score` (cut hits on the scale of the mode).

## Busy servers

`NativeClient` sends a request again while the server answers 503 `busy` (not run, so a write too), for at
most 10 s (`BUSY_RETRY_MS`), pausing 50 ms growing to 1 s. `busyRetry(ms)` changes the wait; 0 turns it off.

## Reading the cause of a refusal

`OliviaDbError.opIndex` is the place of the refused operation in the transaction (a single write is operation 0;
`undefined` when none is named) and `OliviaDbError.reason` the server's stable word for why (`exists`,
`unique-index`, `referenced`, `changed`, ...). Branch on the type and `reason`, not on `detail`.

## The 0.6 typed facade

`@olivia-db/client/v2` is the 0.6 typed facade beside the unchanged v1 surface (`Version`, `Decimal`, `Ref`,
`Change`, `Reported`, the retry controller). `Ref.codecOf<User>()` is the reference codec typed to its target, a
`Codec<Ref<User>>`; `Ref.codec` is unchanged. How to move generated code over: [Moving to the 0.6 typed
API](https://docs.olivia-db.com/migration-0.6/).

## Links

* Documentation: <https://docs.olivia-db.com/>
* Repository: <https://github.com/OliviaDB/oliviadb-js>
* Changelog of this package: <https://github.com/OliviaDB/oliviadb-js/blob/main/CHANGELOG.md>
* Release notes of the server (they apply to the server this client talks to): <https://github.com/OliviaDB/oliviadb/releases>

Licence: Apache-2.0.
