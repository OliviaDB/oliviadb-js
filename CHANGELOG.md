# Changelog

Notable changes of the packages of this repository (`@olivia-db/client`,
`@olivia-db/ai-sdk`, `@olivia-db/mastra`), in the format of
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/) (`oliviadb-spec` `COMPATIBILITY.md` maps them to
server releases).

## [Unreleased]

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
