<!-- SPDX-License-Identifier: Apache-2.0 -->
# n8n-nodes-oliviadb

An [n8n](https://n8n.io/) community node for [OliviaDB](https://olivia-db.com/): **Memory**
(remember, recall) and **State** (put, get, search, delete), with the credential type "OliviaDB
API". It is also usable as a tool of an n8n AI agent. Tested inside n8n 2.50.17.

A smoke test of the agent use (3 runs, n8n 2.50.17, OliviaDB 0.6.6, model
`nvidia/nemotron-3-ultra-550b-a55b:free` through OpenRouter): an AI Agent stored a fact with the
node as its tool, and an AI Agent in a later execution recalled it.

## Install

On npm from 0.7.0 as `n8n-nodes-oliviadb`: on a self-hosted n8n, Settings, Community nodes,
Install ([n8n's guide](https://docs.n8n.io/integrations/community-nodes/installation/)). It is
not a verified community node. From a checkout of
[oliviadb-js](https://github.com/OliviaDB/oliviadb-js) instead, build it and copy it beside n8n's
data:

```sh
npm ci && npm run build -w n8n-nodes-oliviadb
mkdir -p ~/.n8n/nodes/node_modules/n8n-nodes-oliviadb
cp -r adapters/n8n/package.json adapters/n8n/dist ~/.n8n/nodes/node_modules/n8n-nodes-oliviadb/
```

Restart n8n. In the credential give the server URL and an API key with the `read` and `write` scopes, never an admin key. For a private certificate set `NODE_EXTRA_CA_CERTS` to its PEM file
in n8n's environment.

[`examples/remember-and-recall.json`](examples/remember-and-recall.json) is a workflow to import
(set the credential on its nodes).

**One key for several people shares their memory: each of them can get the facts the others told
the agent.** The thread only ranks recall. Make one credential per person, each with a key that has a
`principal` of its own:

```json
{"sha256": "<sha256 of Ann's key>", "tenant": "acme", "principal": "ann", "scopes": ["read", "write"]},
{"sha256": "<sha256 of Ben's key>", "tenant": "acme", "principal": "ben", "scopes": ["read", "write"]}
```

## Behaviour

* **Step ID** makes a `remember` happen once: the default is made of the execution, the previous
  node and the item, so a retried item is not stored twice.
* A **Search** gives one item per document; namespaces are written `users/ann`.
  An empty level (`users/`, `users//ann`) is an error: `users/{{ $json.user }}` with no user never
  becomes a search over all users.
* Refusals of the server fail the node, or become an `error` item with "Continue On Fail".

## Test

`npm test` runs the node against a server (`OLIVIADB_SERVER_URL`, `OLIVIADB_API_KEY`);
`test/container.sh` runs the example twice inside n8n with the released images.

Licence: Apache-2.0.
