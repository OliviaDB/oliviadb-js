<!-- SPDX-License-Identifier: Apache-2.0 -->
<p align="center"><img src="docs/assets/logo.png" alt="OliviaDB" width="200"></p>

<h1 align="center">OliviaDB for JavaScript and TypeScript</h1>

<p align="center">
  <a href="https://github.com/OliviaDB/oliviadb-js/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/OliviaDB/oliviadb-js/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/OliviaDB/oliviadb-js/releases"><img alt="Release" src="https://img.shields.io/github/v/release/OliviaDB/oliviadb-js?include_prereleases&sort=semver"></a>
  <a href="LICENSE"><img alt="Licence: Apache-2.0" src="https://img.shields.io/badge/licence-Apache--2.0-blue"></a>
  <a href="https://api.reuse.software/info/github.com/OliviaDB/oliviadb-js"><img alt="REUSE status" src="https://api.reuse.software/badge/github.com/OliviaDB/oliviadb-js"></a>
  <a href="https://docs.olivia-db.com/"><img alt="Docs" src="https://img.shields.io/badge/docs-docs.olivia--db.com-informational"></a>
  <img alt="Node 22.18+" src="https://img.shields.io/badge/node-22.18%2B-orange">
</p>

<p align="center">
  <a href="https://olivia-db.com/">Website</a> ·
  <a href="https://docs.olivia-db.com/">Docs</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

[OliviaDB](https://olivia-db.com) is the next-generation database for the agentic enterprise, where business
applications and AI agents operate on the same transactional data. This is its TypeScript client: your own classes
as business records, ACID transactions, queries, history and change streams, together with memory and
state for AI agents and adapters for the agent frameworks. Apache-2.0 (`LICENSE`).

## Quick start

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

`baseUrl` may list every node of a high-availability pair; the client follows the primary.
Failures throw `OliviaDbError` (an RFC 9457 problem document); retryable ones are retried
as the network API defines. Transaction times and ids above 2^53 - 1 arrive as strings
(`u64()` gives a bigint). Give
`caFile` the certificate of a server that signed its own.

## Native protocol

`@olivia-db/client/native` (Node.js) speaks OliviaDB's native protocol: one long-lived
connection (TCP, TLS or a Unix socket) carrying many requests at once. Reads come back in
rows (each node's key and value bytes, decoded only when a field is read); writes are
acknowledged in JSON (the HTTP route's status and answer); agent memory and state stay on
HTTP (`OliviaDbClient`).

```ts
import { NativeClient } from "@olivia-db/client/native";
// TLS (the image's native port, OLIVIADB_NATIVE=1); caFile for its self-signed certificate.
const db = await NativeClient.connectTls("localhost", 7655, "token", apiKey, { caFile: "oliviadb-ca.pem" });
const rows = await db.get("Shelf/s1", { tree: "true" });
for (const n of rows.nodes()) console.log(n.desc.typeName, n.str(n.desc.field("label")!));
db.close();
```

## Concurrency and lifecycle

JavaScript runs your code on one thread; "concurrent" here means many requests in flight at
once (`Promise.all`, or several handlers of a server awaiting at the same time).

| Object | Shared? | How many | Closing, reconnecting |
|---|---|---|---|
| `OliviaDbClient` (HTTP) | yes: every request in flight uses it at once | one per process | nothing to close (fetch keeps its connections); the next request after a server restart connects again; with several nodes it fails over |
| `NativeClient` | yes: each request travels on its own stream and resolves with its own answer | one per process (per server); one per worker thread (`node:worker_threads`): it cannot cross threads | `close()` when the application stops (an open connection keeps Node.js running); a PING every 60 s keeps it open through quiet periods (`keepalive(ms)`); one that ended is not reconnected: requests reject, `closed` is true, connect again |
| `Db` (typed) | yes | one per process, over one of the two clients | its client's |
| the `txn` callback's argument | no: it collects one transaction, sent when the callback returns | one per transaction | sent with the transaction |
| `watchStream` / `changes` iterators (on either transport; over HTTP they poll `GET /v1/changes` every `pollMs`) | one consumer each | one per watch | stopping the iteration (`break`, `return()`) cancels it |

Do not pool clients: fetch keeps its connections, and one native connection carries many
requests at once. `oliviadb-client/test/concurrency.test.ts` runs transactions and reads on one
client of each kind with many requests in flight and checks that each answer is its own.

## Your classes as the model

Read and write objects of your own classes, with no generated code. Guides: [ten minutes to a first object](https://docs.olivia-db.com/latest/sdk2/typescript/start/), and Next.js, NestJS, Express and Fastify, on [the model's pages](https://docs.olivia-db.com/latest/sdk2/).

## Typed models and queries

`oliviadb codegen --lang ts --api 2` writes one module from a schema and a profile: a read type, a
draft, a patch, a condition and a key for each node type, used with `Db2` of
`@olivia-db/client/v2` over HTTP or the native protocol. An operation the profile does not grant
does not type-check.

```ts
import { OliviaDbClient } from "@olivia-db/client";
import { Db2 } from "@olivia-db/client/v2";
// oliviadb codegen bank.olv --lang ts --profile app --api 2 --out .
import { AccountKey, AccountPatch, CustomerKey, CustomerSubtree, Decimal, findAccountByNumber } from "./bank_app_v2.ts";

const db = new Db2(new OliviaDbClient({ baseUrl, apiKey })); // or a NativeClient
const customer = CustomerKey.at({ id: "42" });
const tree = (await db.getTree(CustomerSubtree, [customer])).value; // the customer and everything under it
await db.runTxn((t) => {
  t.update({ addBalance: Decimal.parse("-10.00") }, AccountPatch, [customer, AccountKey.at({ number: "1001" })]);
  t.update({ addBalance: Decimal.parse("10.00") }, AccountPatch, [customer, AccountKey.at({ number: "1002" })]);
});
const hits = (await db.find(findAccountByNumber("1001"))).hits; // hits[0].root is the Customer
```

A listing is a value: `db.list(listing)` reads a page, `db.all(listing)` every item; a page's `cursor`
goes to `.after(..)`, `.descending()` reads in reverse key order and `.from(..)` starts at a key.
`db.count`, `db.sum` and `db.groupBy` total a listing in one read.

### Transactions and conditions: what to know

- `db.runTxn(f)` runs `f` again on a 412 for a version `f` read with `t.read`, so `f` **may run
  several times** (`t.attempt` is the number of the run, from 1; `db.runTxn(f, { retries: 1 })`
  sets how often, default 3): do not send mail, write files or count metrics inside it, do those
  after `runTxn` returns. `db.transaction(f)` runs `f` once. `t.read` makes the commit depend on the
  node; `t.peek` is a plain read.
- Conditions stated in the write: `update` takes `where`, `after`, `ifVersion` and `returning`, for
  example `db.update(patch, AccountPatch, keys, { after: [{ name: "funds", cond:
  AccountCond.toCond({ balance: { ge: Decimal.parse("0.00") } }) }] })`. A refusal is a
  `ConditionFailedError` with the condition's name.

A change stream waits for the server's acknowledgement: `NativeClient.changesStarted` and `OliviaDbClient.changeStream` resolve after it, and the stream of the typed `db.changes(..)` (either protocol) has `start` and `startConfirmed`. Over the native protocol against a server older than 0.6.0 the start is unconfirmed (no position, `start_confirmed` false); the [typed clients page](https://docs.olivia-db.com/latest/typed-clients/) has the same for the four clients.

A certificate the client does not trust is an `UnavailableError` (the request did not reach the server, not retryable), not `OutcomeUnknownError`. `Ref.codecOf<T>()` of `@olivia-db/client/v2` is the reference codec typed to its target.

## What is here

| Directory | What |
|---|---|
| `oliviadb-client/` | `@olivia-db/client`: memory, paths, agent state, native aggregates, change streams, on `fetch`; a list of node URLs with failover to the primary |
| `adapters/ai-sdk/` | Vercel AI SDK tools |
| `adapters/langgraph/` | LangGraph.js checkpointer and store (the layout of the Python package) |
| `adapters/mastra/` | Mastra memory |
| `adapters/letta-code/` | Letta Code mod: archival memory |
| `adapters/n8n/` | n8n community node: memory and state |
| `docs/adapters.md` | what each adapter maps and how it was measured |

The contract is the network API of the specification repository (`oliviadb-spec`,
`oliviadb-api.openapi.json`); `COMPATIBILITY.md` there lists which server versions each
release of this client works with.

## Testing

`@olivia-db/client/testing` has `OliviaDbContainer`: the server with your schema and keys in a Docker
container (the `docker` command, no other package), a client of each protocol per principal, `restartWith`,
`cli`, restart-free `freshTenant` and NDJSON fixtures. Three ways to a server in a test (the core's
[testing page](https://docs.olivia-db.com/latest/testing/) has the details):

```ts
import { OliviaDbContainer } from "@olivia-db/client/testing";

// 1. A container: data survives restartWith(...), for tests of a schema's evolution.
const db = new OliviaDbContainer("ghcr.io/oliviadb/oliviadb:0.7.1", { schema: "ledger.olv" });
db.addKey("teller");
await db.start();

// 2. An ephemeral container (server 0.6.0 or newer): the store is a temporary directory, no syncs,
//    thrown away when the server ends. restartWith is refused.
const fast = new OliviaDbContainer("ghcr.io/oliviadb/oliviadb:0.7.1", { schema: "ledger.olv", ephemeral: true });
```

Host ports are random (20000-29999) and the Docker container has no name unless you give them: `ports: { http: 21100,
native: 21101 }` (on 127.0.0.1) or `portRange: { from: 21100, to: 21200 }`, and `name: "ledger-it-1"`
(`docker create --name`); the same as `.ports(http, native)`, `.portRange(from, to)` and `.name(name)` before `start()`.

3. **A process, no Docker:** `OliviaDbServer` runs the release's `oliviadb-server` binary in its ephemeral mode (the
   file is `binary` or `OLIVIADB_SERVER_BIN`; `openssl` makes the test certificate). It is ready in a fraction of a
   second, has the connection side of the container (`http()`, `connect()`, `caFile`, `key`), a port range and a
   name, and `stop()` stops it and removes its directory:

   ```ts
   import { OliviaDbServer } from "@olivia-db/client/testing";

   const srv = await OliviaDbServer.start({
     name: "ledger-it-1",
     portRange: { from: 21100, to: 21200 },
     schema: "ledger.olv",
     principal: "teller",
   });
   try {
     const http = srv.http();
   } finally {
     await srv.stop();
   }
   ```

   There is no embedded mode for aggregates in JavaScript (the engine is the server's, in Rust); the in-process mode
   is the Rust crate `oliviadb-embedded`.

## Checks

`./check.sh` builds and type-checks the packages, runs ESLint and Prettier, the client's and
the adapters' tests against a live server (`tools/test-server.sh`): `OLIVIADB_SERVER_URL` with `OLIVIADB_API_KEY` (and
`OLIVIADB_ADMIN_KEY`); or `OLIVIADB_IMAGE=<image>`, a Docker image of OliviaDB given a certificate made by
the script; otherwise `OLIVIADB_CORE` (default `../oliviadb`, a clone beside this repository), from which
`oliviadb-server` is built with cargo. Node 22.18 or later (the tests run `.ts` files directly).

## Licence

Apache-2.0 (`LICENSE`, `NOTICE`). The OliviaDB core is Apache-2.0 too; OliviaDB Enterprise is a
separate commercial product. The Apache License does not give rights to the name or the logo
"OliviaDB" (its section 6): see `TRADEMARKS.md` of the core repository.
