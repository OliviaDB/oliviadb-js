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
the network API defines.

## Links

* Documentation: <https://docs.olivia-db.com/>
* Repository: <https://github.com/OliviaDB/oliviadb-js>

Licence: Apache-2.0.
