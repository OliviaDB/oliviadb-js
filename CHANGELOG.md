# Changelog

Notable changes of the packages of this repository (`@olivia-db/client`,
`@olivia-db/ai-sdk`, `@olivia-db/mastra`), in the format of
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/) (`oliviadb-spec` `COMPATIBILITY.md` maps them to
server releases).

## [Unreleased]

## [0.3.0] - 2026-12-09

### Changed

- The OliviaDB core is now licensed under Apache-2.0, like these packages. No client API changes.

## [0.2.3] - 2026-12-07

Version alignment with OliviaDB 0.2.3. No client API changes.

## [0.2.2] - 2026-12-06

Version alignment with OliviaDB 0.2.2. No client API changes.

## [0.2.1] - 2026-12-06

Version alignment with OliviaDB 0.2.1. No client API changes.

## [0.2.0] - 2026-12-06

### Added
- Agent state read whole through the server's cursors (spec `server-limits.md` 9):
  `iterStateList`, `iterStateNamespaces`, `iterStateSearch` (async iterators following each
  page's `next`) and `stateListPage`, `stateNamespacesPage`, `stateSearchPage`;
  `stateNamespaces` and `stateSearch` take `after`. A full page without `next` is refused as a
  server without cursors. The Mastra storage loads its tables through them, so any number of
  messages read back.
- `NativeClient.keepalive(ms)` and `closed`: a quiet connection sends PING every 60 s
  (`KEEPALIVE_MS`), as spec `native-protocol.md` section 3 asks of clients, so that the
  server's `idle_timeout` (300 s by default) does not close a shared connection; the timer does
  not keep the process running.
- Concurrency and lifecycle of every object (`OliviaDbClient`, `NativeClient`, `Db`, the `txn`
  callback's argument, change streams): what is shared and how, how many instances, closing and
  reconnecting, in the README and the module documentation.

### Changed
- The client's test files run one after another (`--test-concurrency=1`): the comparison of a
  native tree read with the HTTP one failed when another test's writers committed between the
  two reads.
- This release works with OliviaDB server 0.2.0; the adapters depend on `@olivia-db/client`
  0.2.0.

### Fixed
- `NativeClient.close()` rejected the requests in flight with "the server closed the
  connection"; they now say "closed by the client".

### Security
- Base URLs are trimmed in linear time: the regular expressions that removed trailing slashes
  and spaces were quadratic on a long run of slashes (CodeQL `js/polynomial-redos`).
- The DESCRIBE and ROWS decoders are fuzzed with fast-check (a nightly workflow with two
  million runs). Found and fixed: a node deeper than its parent allows and overlapping fixed
  strings decoded to garbage; both are protocol errors now.
- The release workflow installs no ad-hoc npm: the Node release bundles the npm that is
  checked in a step. `SECURITY.md` names the private reporting link, response times and
  supported versions.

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
