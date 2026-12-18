# @olivia-db/embedded

The OliviaDB aggregate engine in the Node.js process, as SQLite is for relational code: for tests and
tools, one store per `Embedded.open`, one tenant per `freshTenant`, no socket, no container, no server
process. No TLS, no high availability, never a network listener.

```ts
import { readFileSync } from "node:fs";
import { Db } from "@olivia-db/client/dsl";
import { Embedded } from "@olivia-db/embedded";

const store = Embedded.open(readFileSync("ledger.olv", "utf8"));
const client = store.freshTenant("svc"); // a tenant no other client sees
client.loadNdjson(readFileSync("seed.ndjson", "utf8"));
const db = new Db(client); // generated typed code runs unchanged
store.close();
```

- A refusal rejects with the `OliviaDbError` subclass the HTTP client throws (status, problem document). A
  failure of the library itself (not found, another C ABI version, a refused schema, a closed store) is an
  `EmbeddedError`.
- The engine is an N-API addon the package carries for Linux and macOS, x86_64 and aarch64
  (`native/<os>-<arch>/embedded.node`); `OLIVIADB_EMBEDDED_LIB=FILE` loads another file.
- Not available: the change stream (`watch`); use `OliviaDbServer` or the container for it.
- Tests: `test/embedded.test.ts` skips when the addon is absent and fails when `OLIVIADB_REQUIRE_EMBEDDED=1`
  (CI sets it).

The core repository's `docs/embedded-aggregates.md` is the reference page (C ABI, all languages).
