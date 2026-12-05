# Changelog

Notable changes of the packages of this repository (`@olivia-db/client`,
`@olivia-db/ai-sdk`, `@olivia-db/mastra`), in the format of
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/) (`oliviadb-spec` `COMPATIBILITY.md` maps them to
server releases).

## [Unreleased]

### Added
- Agent state read whole through the server's cursors (spec `server-limits.md` 9): `iterStateList`,
  `iterStateNamespaces`, `iterStateSearch` (async iterators following each page's `next`) and
  `stateListPage`, `stateNamespacesPage`, `stateSearchPage`; `stateNamespaces` and `stateSearch`
  take `after`. The Mastra storage loads its tables through them.
- `NativeClient.keepalive(ms)` and `closed`: a quiet connection sends PING every 60 s
  (`KEEPALIVE_MS`), as spec `native-protocol.md` section 3 asks of clients, so that the
  server's `idle_timeout` (300 s by default) does not close a shared connection; the timer does
  not keep the process running.
- Concurrency and lifecycle of every object, in the README and the module documentation;
  tests with many transactions and reads in flight at once on one `NativeClient`, one
  `OliviaDbClient` and a `Db` over each.
- The client's test files run one after another (`--test-concurrency=1`): the comparison of a
  native tree read with the HTTP one failed when the concurrency test's writers committed
  between the two reads (the answers' `version` differed).

### Fixed
- `NativeClient.close()` rejected the requests in flight with "the server closed the
  connection"; they now say "closed by the client".
- Tests: a transaction over two records (two shelves, all or none) through the native
  client's `txn`, which the typed `Db.txn` sends, against a live server whose test profile now
  says `txn scope cross max 4 records` (spec `schema.md` 6.2); the runtime needed no change.

## [0.1.3] - 2026-12-04

No changes; released in lockstep with the Java client fix.

## [0.1.2] - 2026-12-04

### Added
- `@olivia-db/client/dsl` reads a node written with an older layout of its type by field number
  (`adapt`, the table's `numbered`): the writer layout's fields from the native descriptor
  (`NativeClient.layoutFields`) or `GET /v1/layouts/{id}`; `SchemaMismatchError` only for a
  field whose type conflicts, naming it and both types.
- `@olivia-db/client/dsl`: the runtime of typed models and queries (`oliviadb codegen --lang ts`,
  the specification's `sdk-dsl.md`): `Db` over `OliviaDbClient` or `NativeClient`, `get`,
  `list`, `lookup`, `search`, `insert`, `update`, `delete`, `txn` with `updateChecked`,
  `getUntyped` and `listUntyped`; `Decimal`, `PlainDate`, `Instant`, `Ref`, `Path`;
  `SchemaMismatchError` for a node written with a layout the generated code does not know.
- `@olivia-db/client/dsl` watch: `db.watch(paths, { from, limit })` (a batch over HTTP) and
  `db.watchStream(paths, { from })` (the native protocol's stream), each change's sides decoded
  into the models of the watched type and the types under it; `Written.path`.
- `OliviaDbClient.request`: any route of the network API, with the client's retries and failover.

## [0.1.1] - 2026-12-04

### Added
- A README in every package, shown on its npm page: what it is, install, an example, links.

### Changed
- npm publishes from the release workflow by trusted publishing (OIDC) with a pinned npm CLI
  that supports it (11.21.2).

## [0.1.0] - 2026-12-03

### Added
- `@olivia-db/client/native` (Node.js): the native protocol (reads in rows, writes acknowledged in JSON);
  over TLS with `connectTls` (the platform's roots on Node 22.15+ or a CA file, the server name checked,
  ALPN `oliviadb/1` required).
- `@olivia-db/client`: the client of OliviaDB's network API on `fetch` (agent memory, paths,
  agent state, native aggregates, change streams; failover over a list of nodes).
- `@olivia-db/ai-sdk` (Vercel AI SDK tools, memory middleware, chat persistence) and
  `@olivia-db/mastra` (Mastra memory storage).

### Changed
- The packages are npm workspaces and publish built JavaScript with declarations
  (`dist/`); the adapters depend on `@olivia-db/client` by version.
- `StateItem.value` is `unknown` (was `any`): narrow it to the shape you stored.
