<!-- SPDX-License-Identifier: Apache-2.0 -->
# @olivia-db/client

The TypeScript client of [OliviaDB](https://olivia-db.com/), the next-generation database for the agentic
enterprise, where business applications and AI agents operate on the same transactional data. Your own
classes are business records, saved and read as a whole, changed in ACID transactions, queried, with
history and change streams; the same server keeps memory and state for AI agents. The native protocol is
`@olivia-db/client/native` (Node.js: one connection, many requests). A list of node URLs fails over to
the primary of a high-availability pair.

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

A change stream holds the server to the reader's pace ([Change streams](#change-streams)). Against a
server older than 0.6, which does not, a native stream keeps at most `highWaterMark` frames (default
4096, `CHANGE_BUFFER`) and then fails with 503 `change buffer full`.

A version (`asOf`, `unchangedSince`, `getVersioned`) is a `bigint` or its decimal text, never a
`number`: it is above 2^53 - 1 and would round.

## Example

You write two classes and a program that saves an account, withdraws money in a transaction and is
refused when the balance would go below zero. You need Node.js 22.18 or later (it runs TypeScript files
as they are) and Docker.

```sh
npm init -y && npm pkg set type=module
npm install @olivia-db/client@^0.7.1
```

`bank.ts`. A node says what is stored: the key, the fields, the children and the conditions. A class that
extends `entity(node)` is what you read and write. The profile says what the program may do.

```ts
import { aggregate, child, condition, f, k, schema, t } from "@olivia-db/client/schema";
import { entity, type Refusal } from "@olivia-db/client/model";

/** What the condition `funds` raises when it refuses a write. */
export class InsufficientFunds extends Error {
  constructor(_refusal: Refusal) {
    super("insufficient funds");
  }
}

const posting = child("Posting", {
  key: [k("ref", t.string(36))],
  unique: true,
  fields: { amount: f(t.decimal(12, 2)) },
});

const account = aggregate("Account", {
  key: [k("number", t.string(12))],
  fields: { owner: f(t.string(80)), balance: f(t.decimal(12, 2)) },
  children: { postings: posting },
  conditions: { funds: condition("after balance >= 0", { raises: InsufficientFunds }) },
});

export class Account extends entity(account) {}
export class Posting extends entity(posting) {}
export const CLASSES = [Account, Posting];

export default schema("bank", 1, {
  aggregates: [account],
  profiles: [
    {
      name: "app",
      service: "dev",
      settings: ["consistency strong", "idempotency keep 1d"],
      grants: ["get Account/{id}/**", "insert Account", "update Account/{id}", "insert Account/{id}/Posting"],
    },
  ],
});
```

`app.ts`:

```ts
import { OliviaDbClient } from "@olivia-db/client";
import { Decimal, EntityDb, type Tx } from "@olivia-db/client/model";
import SCHEMA, { Account, CLASSES, InsufficientFunds, Posting } from "./bank.ts";

const client = new OliviaDbClient({
  baseUrl: "https://localhost:8443",
  apiKey: process.env.OLIVIADB_API_KEY!,
  caFile: "server.pem",
});
const db = await EntityDb.open(client, SCHEMA, CLASSES); // fails here if classes and schema differ
const accounts = db.repository(Account);
const ann = db.ref(Account, "A-1"); // an address: nothing is read yet

await db.insert(new Account({ number: "A-1", owner: "Ann", balance: Decimal.parse("100.00") }));

const account = await accounts.get(ann);
account.owner = "Ann Baker";
await db.save(account); // refused if somebody else changed the account since it was read

function withdraw(tx: Tx, amount: Decimal, ref: string): void {
  tx.increment(ann, (a) => a.balance, amount.neg());
  tx.require(ann, (a) => a.funds); // balance >= 0 after the transaction, or nothing is written
  tx.insertUnder(ann, new Posting({ ref, amount: amount.neg() }));
}

await db.runTxn(async (tx) => withdraw(tx, Decimal.parse("30.00"), "p-1"));
try {
  await db.runTxn(async (tx) => withdraw(tx, Decimal.parse("500.00"), "p-2"));
} catch (refused) {
  if (!(refused instanceof InsufficientFunds)) throw refused;
  console.log("refused:", refused.message);
}

const read = await accounts.get(ann, { fetch: (a) => [a.postings] });
const postings = [];
for await (const p of read.postings) postings.push(`${p.ref} ${p.amount}`);
console.log(read.owner, String(read.balance), postings);
```

Write the schema from the classes, start a server that has it (with a new key for the principal `dev`),
take the certificate it made and run the program. `docker rm -f oliviadb` removes the server with its data.

```sh
npx oliviadb-schema bank.ts --out schema.olv
export OLIVIADB_API_KEY=$(openssl rand -hex 24)
docker run -d --name oliviadb -p 127.0.0.1:8443:8443 \
  -e OLIVIADB_API_KEY -e OLIVIADB_PRINCIPAL=dev -e OLIVIADB_DEMO=0 \
  -e OLIVIADB_SCHEMA=/schema.olv -v "$PWD/schema.olv:/schema.olv:ro" \
  ghcr.io/oliviadb/oliviadb:0.7.1
until docker cp oliviadb:/data/tls/server.pem server.pem 2>/dev/null &&
  curl -fs --cacert server.pem -o /dev/null https://localhost:8443/readyz; do sleep 0.5; done
node app.ts
```

It prints:

```text
refused: insufficient funds
Ann Baker 70.00 [ 'p-1 -30.00' ]
```

The classes of your model go over HTTPS (`OliviaDbClient`).
[Ten minutes to a first object](https://docs.olivia-db.com/latest/sdk2/typescript/start/) explains every
step and shows the server without Docker (`oliviadb dev`).

## Your classes are the model

The [example](#example) above is such a model: a class extends the node of a [code-first schema](#links)
and is what the client reads, writes and returns. No decorators, so it runs under Node's type stripping.

In a transaction, first read, then write: what `tx.get` and `tx.find` read is checked again at the
commit, and `work` runs again when it changed. With `runTxn(work, { key })` the work of a key that has
committed is not run again (`AlreadyCommitted` carries its stored result). Listings take the options of
the typed facade (`from`, `to`, `limit`, `after`, `descending`, `where`, `asOf`, `snapshot`);
`fetch: (c) => [c.orders]` reads a node with its children at one version.

### What the key may read and write

`EntityDb.open` compares each class with what the server's data catalog says of the key's profile
(a server with the capability `catalog.fields`, 0.7.1):

* A field that the profile neither reads nor writes, or a masked field whose type is not a string,
  is a `SchemaError` that names it. A field the profile does not show is never read as `null`.
* A key that may only read part of a node uses a projection (`projection(customerNode, ["name"])`),
  given to `open` in place of the class.
* A field that one grant shows and another leaves out throws `NotLoaded` where a read did not give
  it. Where row rules apply, `NotFoundError` says that the node may be hidden.
* Idempotency keys are made only where the profile declares `idempotency keep`.

Against an older server, or with a key without the read scope, the fields are not checked and `open`
says so in one warning. Over the native protocol the catalog itself is `NativeClient.catalog()`
(capability `catalog.native`).

## Loading many rows with the typed layer

`db.insertMany(rows, toFields)` of `Db2` takes rows of a draft and the keys of its node, and
`db.insertManyAuto(drafts, toFields, EntryKey, [customer])` nodes whose last key part the server
assigns. **It is not one transaction**: the rows are cut into transactions of at most `chunk`
(default 100), each all or none, and the first that fails stops the rest. For all or nothing use
`db.transaction`.

```ts
const answer = await db.insertMany(rows, toFields, { idempotencyKey: "load-2026-12-25" });
if (!answer.allInserted)
  for (const part of answer.transactions) console.log(part.first, part.last, part.state, part.error);
```

With `idempotencyKey` the call can be run again after a lost connection: with the same key, rows
and `chunk`, what committed is replayed and the rest runs, so no row is stored twice, also not
with assigned keys. Other rows or another `chunk` under the key are refused (409
`idempotency-conflict`). The rows are then also cut where the root changes. If the server still
refuses a transaction as too large, the call stops and `answer.advice` says how to go on. The
profile must say `idempotency keep`, and a repeat is safe only within that time. Without a key a
repeat after a failure inserts again.

## Access tokens that expire

With OAuth, give a function instead of the string. It is asked shortly before the token's `exp` and
after a 401, once for all requests that wait:

```ts
const client = new OliviaDbClient({ baseUrl, token: () => identity.accessToken() });
const native = ReconnectingNativeClient.tls(["db:7655"], "bearer", () => identity.accessToken(), { caFile });
```

A request refused with 401 is sent once more when the function then gives another token (a write too:
401 is answered before any work). The reconnecting native client opens a new connection before `exp`.
A single `NativeClient` asks once.

The function gives the service's own token, never the current user's: the client keeps the token until
shortly before it expires, or a 401, and shares it between all requests, so a function that reads the
signed-in user would send one user's token with another user's request.

The native clients also take named options, with the credential named as the HTTP client names it:
`NativeClient.connect({ host, port, token })`, `ReconnectingNativeClient.connect({ nodes, apiKey })`
(TLS unless `tls: false`).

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
* A listing with `where` gives at most `limit` **matches** a page; a page can hold fewer, even none,
  and still have a `next`: an empty page is not the end. `db.listAll` and `db.pages` follow `next` to the end; a loop
  of your own must stop on `next === undefined`, never on `nodes.length === 0`. `count`, `sum`, `min`
  and `max` use `limit` as a page size only and always read the whole listing.
* A listing takes `cursor` (a page's `next` as it is; not together with `after`), `from` (the first key, included)
  and `order: "desc"` (reverse key order: `db.list(Posting.of(acct), { order: "desc", limit: 20 })` are the last
  postings). `from` and `desc` need a server that offers `list.from` and `list.desc`; an older one refuses the request.

* `db.txn(f)` runs `f` again on a stale precondition (a 412 without a `field`), `retries` times
  (default 3), after a random pause (1 to 20 ms before the second run, the upper end doubling up
  to 200 ms). When `f` builds the same operations as the run that was refused (the version it gave
  `unchangedSince` came from the caller), the 412 is thrown after one request: the same request
  cannot succeed.
* `NativeClient` sends a request again while the server answers 503 `busy` (up to 10 s, `busyRetry(ms)`;
  0 turns it off), as `OliviaDbClient` does for 429 and 503.

Refs OliviaDB/oliviadb#338, #339, #340, #341, #350, #262.

## Change streams

`db.watchStream(paths)` (also `db.changes`, `db.watchStarted` and the version 2 handle's `db.changes`) is one
stream, the same over HTTP and the native protocol. `watchStarted` and `Db2.changes` resolve once the server has
fixed its start, so a write made after that is on the stream. The loop's pace is the flow control: at most
`buffer` changes (default 256) are held, a slow loop slows the stream and nothing is dropped. `position` is where
to open it again with `from`. The stream resumes by itself after the server's `stream-paused`, a lost connection
and a busy or stopping server; `PositionExpired` says the changes after the position are gone (read the data
again, then open from `now`). `break`, `close()` or the `signal` end it.

```ts
await using stream = await db.watchStarted(Customer.any().accounts(), { from: stored ?? "now" });
for await (const change of stream) {
  await publish(change);
  await store(stream.position);
}
```

Over HTTP it is a paged pull of `GET /v1/changes` (`pollMs`, 500, is the wait after an empty answer); the server
holds nothing for it. `NativeClient.changes`, `changesStarted` and `OliviaDbClient.changeStream` are the raw
streams, not resumed. A server older than 0.6 does no credit: a native stream then keeps at most
`highWaterMark` frames (4096) and fails with `change buffer full`.

A result of a version 2 write and a change record say what happened in one set of words
(the type `Outcome`): `result.outcome`, `change.outcome` is `"inserted"`, `"updated"`, `"deleted"`,
`"checked"`, `"read"`, `"moved"` or `"copied"`; a word of a newer server keeps its text.

A result and a change record give the node's key as the generated key class, so no code takes a
path apart: `const step = t.lastStep()` after a step of the transaction, then
`written.nodeKey(step, NoteKey)`, also for a key the server assigned and for a twin's identity;
`change.nodeKey(NoteKey)` likewise.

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
API](https://docs.olivia-db.com/latest/migration-0.6/).

## Memory and state for agents

The same server and client keep what an agent learns, beside the business data. It needs no schema; this
program uses the key and the certificate of the server above (or of any server).

```ts
import { OliviaDbClient } from "@olivia-db/client";

const db = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: process.env.OLIVIADB_API_KEY, caFile: "server.pem" });
await db.remember({ thread: "t1", step_id: "ann-1", text: "Ann works at Acme.",
  facts: [{ entity: "Ann", attr: "employer", value: "Acme" }] });
console.log((await db.recall({ query: "Where does Ann work?", budget: 300 })).text);
console.log((await db.stateUpdate({ namespace: ["demo"], key: "visits", ops: [{ op: "inc", path: "/n", by: 1 }] })).value);
```

## Failures, retries and certificates

Failures throw `OliviaDbError` (an RFC 9457 problem document); retryable ones are retried as
the network API defines. A refusal is of a subclass a caller can handle apart: `NotFoundError`,
`ConflictError`, `PreconditionFailedError`, `ForbiddenError`, `AuthenticationError` (401), `InvalidRequestError`,
`UnavailableError` (not done: sending it again is safe) and `OutcomeUnknownError` (a write that
was sent and whose answer did not come: read before you write again); the problem's members are
`e.index`, `e.existing`, `e.grant`, `e.limit`, `e.field` and `e.target`. Transport failures are
these errors too (the `TypeError` of `fetch` is their `cause`). After a request was sent and no
answer came, reads, `remember` with a `step_id` and writes under an idempotency key are sent again
(to the next node); any other write ends as `OutcomeUnknownError`. A request gives up after `timeoutMs` (30 s). A server
with a certificate of its own: `caFile` (or `ca`); `NODE_TLS_REJECT_UNAUTHORIZED=0` does not turn
the certificate check off. `client.close()` (or `using client = ..`) ends
the client.

The native protocol (`NativeClient`) times out too (`timeout(ms)`, 30 s) and fails the same way: a
JSON frame with an error status and an ERROR frame are one error. `ReconnectingNativeClient`
(`ReconnectingNativeClient.tcp(["db1:7000", "db2:7000"], "token", key)`) connects again after a
restart or failover, trying the nodes in order: it sends again a request that never left and a
read, never a write that was sent.

## Links

* Documentation: <https://docs.olivia-db.com/>
* Repository: <https://github.com/OliviaDB/oliviadb-js>
* Changelog of this package: <https://github.com/OliviaDB/oliviadb-js/blob/main/CHANGELOG.md>
* Release notes of the server (they apply to the server this client talks to): <https://github.com/OliviaDB/oliviadb/releases>

Licence: Apache-2.0.
### Cases of a `variant on` as subclasses

A node with `discriminator` and `cases` is a base class and one class for each case; the application
writes no discriminator field:

```ts
const partyNode = aggregate("Party", {
  key: [k("id", t.string(32))],
  fields: { name: f(t.string(80)) },
  discriminator: "kind",
  cases: {
    person: { code: "P", fields: { born: f(t.date) } },
    company: { code: "C", fields: organisation }, // members that share one `fields` object
    trust: { code: "T", fields: organisation }, //   share one block of the variant
  },
});
class Party extends entity(partyNode) {}
class Person extends variant(Party, "person") {}
class Organisation extends variant(Party, "company", "trust") {}
class OtherParty extends unknownCase(Party) {} // a member a newer schema added
type AnyParty = Person | Organisation; // narrows on `kind`
```

Give `open` the base and every case class. `db.repository(Party)` reads each node as its case's
class; `db.repository(Person)` lists people only, and its `get` of a company throws `OtherCase`. A
case field cannot be optional. Without an unknown case, reading a member with no class is a
`SchemaError` naming the node; with it the node can be saved in its common fields and deleted.
Deploy `unknownCase` in a service that is released separately from the schema.

A save never changes the case. `db.changeCase(party, new Person({...}))` (also `tx.changeCase`)
sends one update guarded by what `party` was read at: the old case's fields and their index entries
are removed with it, `party` is stale and the new object is the node.

