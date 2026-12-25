<!-- SPDX-License-Identifier: Apache-2.0 -->
# @olivia-db/mastra

[OliviaDB](https://olivia-db.com/) storage for [Mastra](https://mastra.ai/) memory: the
`MemoryStorage` domain (`OliviaDBMemoryStorage`) keeps threads, messages, resources and
working memory in OliviaDB, so they outlive the process and every instance that reaches the
server shares them. A concurrent change is reported (`OliviaDbConflictError`), never lost.
Pending signals are safe within one storage object in a process; across two storage objects over
one root, a claim racing with `closeSignalRun` can lose signals (OliviaDB/oliviadb#405, follow-up
comment).
Tested with @mastra/core 1.87.0 and 1.91.0, @mastra/memory 1.42.0 and 1.45.0; both are peer dependencies (`>=1.87.0 <2`, `>=1.42.0 <2`), so the application's copy is the one used.

## Install

```sh
npm install @olivia-db/mastra @olivia-db/client @mastra/core @mastra/memory
```

## Example

```ts
import { OliviaDbClient } from "@olivia-db/client";
import { OliviaDBMemoryStorage } from "@olivia-db/mastra";
import { MastraCompositeStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";

const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: process.env.OLIVIADB_API_KEY });
const storage = new MastraCompositeStore({
  id: "oliviadb",
  domains: { memory: new OliviaDBMemoryStorage(client, ["mastra", "support"]) },
});
const memory = new Memory({ storage, options: { lastMessages: 10 } });
const thread = await memory.createThread({ resourceId: "user-1", title: "Support" });
console.log(thread.id);
```

Give the same `memory` to a Mastra `Agent`.

## Links

* Documentation: <https://docs.olivia-db.com/>
* Repository: <https://github.com/OliviaDB/oliviadb-js> (`adapters/mastra`)
* Changelog of this package: <https://github.com/OliviaDB/oliviadb-js/blob/main/CHANGELOG.md>
* Release notes of the server (they apply to the server this client talks to): <https://github.com/OliviaDB/oliviadb/releases>

Licence: Apache-2.0.
