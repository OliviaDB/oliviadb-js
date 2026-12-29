# @olivia-db/embedded

OliviaDB in the Node.js process, as SQLite is for relational code: a database on disk that stays, or a
temporary one for tests. No socket, no container, no server process, never a network listener.

Install: `npm install @olivia-db/embedded @olivia-db/client` (Node 22.18+).

A database on disk. The directory is the data directory of `oliviadb-server`, and a commit is on disk when
its promise resolves:

```ts
import { readFileSync } from "node:fs";
import { Embedded } from "@olivia-db/embedded";

const db = await Embedded.openAt("ledger.db", readFileSync("ledger.olv", "utf8")); // create it, or open it
const client = db.client("acme", "svc"); // tenant, principal
await client.request("POST", "/v1/aggregates/Account/A1", { fields: { balance: "10.50" } });
await db.close();
```

`{ mode: "create" }` or `"open"` narrows what the call may do. `db.admin()` erases data subjects, backs up
and releases history. The calls run on Node's thread pool, not on the event loop. A database belongs to the
thread that opened it and is closed when that thread ends: it cannot be posted to a worker, and a second open
of the directory, by a worker or a `cluster` process, is refused. Send requests to the thread that has it.

A temporary database for tests, removed when it is closed:

```ts
import { readFileSync } from "node:fs";
import { Db2 } from "@olivia-db/client/v2";
import { Embedded } from "@olivia-db/embedded";

const store = Embedded.open(readFileSync("ledger.olv", "utf8"));
const client = store.freshTenant("svc"); // a tenant no other client sees
client.loadNdjson(readFileSync("seed.ndjson", "utf8"));
const db = new Db2(client); // generated code (--api 2) runs unchanged
store.close();
```

- A refusal rejects with the `OliviaDbError` subclass the HTTP client throws (status, problem document). A
  failure of the library itself (not found, another C ABI version, a refused schema or directory, a closed
  database) is an `EmbeddedError`.
- The engine is an N-API addon the package carries for Linux and macOS, x86_64 and aarch64
  (`native/<os>-<arch>/embedded.node`); `OLIVIADB_EMBEDDED_LIB=FILE` loads another file.
- There are no event streams (`watch`): ask `GET /v1/changes` for a batch, or use `OliviaDbServer`.
- Tests: `test/embedded.test.ts` and `test/disk.test.ts` skip when the addon is absent and fails when `OLIVIADB_REQUIRE_EMBEDDED=1`
  (CI sets it).

The core repository's `docs/embedded-database.md` is the reference page (guarantees, limits, all languages).
