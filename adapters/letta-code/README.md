<!-- SPDX-License-Identifier: Apache-2.0 -->
# @olivia-db/letta-code

A [Letta Code](https://github.com/letta-ai/letta-code) mod that gives agents archival memory in
[OliviaDB](https://olivia-db.com/): the tools `archival_memory_insert` and
`archival_memory_search`, with the names and parameters of the Letta server's archival memory.
Tested with the mod engine of @letta-ai/letta-code 0.34.111.

The Python Letta server (0.16 and earlier) chooses its archival store from a fixed list, and
Letta's current source no longer holds that server, so there is no store to plug into there.

## Install

On npm from 0.7.0:

The mod runs inside Letta Code: it needs the Letta Code CLI (`npm install -g @letta-ai/letta-code`)
and a Letta login.

```sh
letta install npm:@olivia-db/letta-code
export OLIVIADB_URL=https://localhost:8443 OLIVIADB_API_KEY=...   # read and write, not an admin key
export NODE_EXTRA_CA_CERTS=$PWD/oliviadb-ca.pem                   # only for a private certificate
letta
```

From a checkout of [oliviadb-js](https://github.com/OliviaDB/oliviadb-js) the first command is
`letta install ./adapters/letta-code`.

A mod is trusted local code: it runs with your permissions and calls only the server named by
`OLIVIADB_URL`.

## What is stored where

One state document per passage, `{content, tags, created_at}`, under
`("letta", <agent id>, "archival")` (`OLIVIADB_LETTA_ROOT` replaces `"letta"`). Letta Code's own
memory (MemFS) and conversations stay where Letta keeps them.

## Behaviour

* Search is OliviaDB's hybrid ranking with the server's embedder (word matching unless the server
  has an embedding model), ten results by default; tags filter with `any` or `all`; a date without
  a time is the whole day, in UTC.
* An agent sees only its own passages, as the tools are written; the API key is the security
  boundary.
* A passage is at most about 1 MiB; a larger one is refused with an error.

Licence: Apache-2.0.
