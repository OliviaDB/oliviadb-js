# Changelog

Notable changes of the packages of this repository (`@olivia-db/client`, `@olivia-db/embedded`,
`@olivia-db/ai-sdk`, `@olivia-db/langgraph`, `@olivia-db/mastra`), in the format of
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/) (`oliviadb-spec` `COMPATIBILITY.md` maps them to
server releases).

## [Unreleased]

## [0.6.4] - 2026-12-21

0.6.4 is the release of 0.6.2, 0.6.3 and 0.6.4 together: their changes are listed below.

### Fixed

- The release workflow publishes the tarballs the build job packed (with the four native addons of `@olivia-db/embedded`) instead of packing a fresh checkout, and checks after the publish that each package's npm integrity equals its release tarball's; `tools/check_publish_list.py` refuses `npm publish --workspace`. 0.6.1 had put `@olivia-db/embedded` on npm without its addons. Refs OliviaDB/oliviadb#534
- `@olivia-db/langgraph`: a fork of a thread written by 0.6.0 or earlier (integer channel versions) is refused with `LegacyThreadForkError` instead of silently overwriting the original branch's channel values; continuing and reading such a thread work as before. Test: `test/requests.test.ts`. Refs OliviaDB/oliviadb#545

### Added

- `OliviaDbClient.stateClear(namespace)` (OliviaDB/oliviadb#538): deletes exactly one namespace (not the ones below it) in one request and all or nothing on a 0.6.2 server (`state_delete` with `all`), as `state_clear` of the Python client; a server that answers 422 `unknown argument` gets the per-document delete. Test: `oliviadb-client/test/state-clear.test.ts`.
- `OliviaDbClient.statePutMany({namespace, items})` (OliviaDB/oliviadb#550): up to 1,000 documents of one namespace in one `state_put` with `items`, one transaction on a 0.6.2 server (all stored or none; an item without `key` is appended under a fresh increasing key); a server of an earlier release answers 422 `unknown argument`. Test: `oliviadb-client/test/state-put-many.test.ts`.
## [0.6.1] - 2026-12-20

### Changed

- The repository is REUSE 3.3 compliant (`REUSE.toml`, `LICENSES/`, a `reuse lint` step in `check.sh` and CI) and has a REUSE badge.

### Fixed

- `RecallArgs.thread_only` says what a server older than 0.6.0 does (it refuses the argument with 412, it does not ignore it), and `StateItem.revision` is optional: the answers of such a server have `version` only. Refs OliviaDB/oliviadb#609
- `@olivia-db/langgraph`: the cross-language run of OliviaDB/oliviadb#546 in the direction not yet run (a thread Python interrupted resumes with `Command({ resume })`; a failing node written by Python is read and retried) is a test (`test/cross.test.ts`, `test/py_side.py`) and is green with no adapter change. Documented limit: `getState().tasks[].interrupts` of a Python-written thread is empty (task ids differ between LangGraph and LangGraph.js). Refs OliviaDB/oliviadb#546
- `@olivia-db/langgraph`: the saver's serde reads the type `null` that LangGraph for Python writes for `None` (`JsonPlusSerializer` of checkpoint 1.2.3 threw `Unknown serialization type: null`, so a thread with a fan-out written with Python's default serde or an older `JsonSerde` could not be read), and a value of type `msgpack` is refused with a message that names `JsonSerde`; the source comment said the package read `null` and it did not. Test: `adapters/langgraph/test/python_data.test.ts` (fails on the old code). Not done here: the cross-language run of the issue was not repeated against a server. Refs OliviaDB/oliviadb#546
- `@olivia-db/client/testing`: the keys of `OliviaDbServer`, `serverConfig` and `OliviaDbContainer.addKey` are written with the 0.6 member `scopes` and default to `["read", "write"]` (they were `profiles: ["read", "memory"]`, the deprecated names); the option `scopes` is new and `profiles` stays as its deprecated alias. `OliviaDbServer.start({ readyTimeoutMs })` (default 20000, was fixed) sets how long it waits for the ports. The ephemeral server and container now say they need OliviaDB 0.6.0. Refs OliviaDB/oliviadb#571
- The test server helper `tools/spawn-server.py` wrote `instance.json` in place, so a test that read it under load could see half of it; it is now written to a temporary file and renamed (a test in `tools/test_spawn_server.py` stops the writer half way and looks at the file).
- `@olivia-db/embedded`: a store that is not closed (a test that failed before its cleanup, a forgotten `close()`) is closed by an exit handler when the process ends normally, so its directory (8 MB or more) does not stay in `os.tmpdir()`. `removeStaleStores()` is exported. The library's own store directory (`oliviadb-embedded-<pid>-<n>`) is made by the core's C library; a process that is killed (`kill -9`, a CI timeout) cannot clean up after itself, so `open` also removes the store directories of processes that no longer run once they have not been written for ten minutes (the age keeps a store of a process in another PID namespace, in a container that shares the temporary directory, that is in use). The C library itself (a store made through the C ABI) is unchanged: a core change is needed for it to remove its directory on its own. Refs OliviaDB/oliviadb#622
- `@olivia-db/langgraph`: `list()` with an empty thread id or one holding NUL or U+0001 is refused before any request (it sent a namespaces request and returned nothing, while `getTuple` and `put` refused it), and so is `deleteThread` with such an id; `OliviaDBStore.search` with a `limit` over 1000 (the server answered 422) follows the server's cursors, as the Python package does, so any `offset` and `limit` work; `@langchain/core` and `@langchain/langgraph-checkpoint` are peer dependencies (`>=1.5.5 <2`, `>=1.2.3 <2`) instead of exact runtime dependencies, so an application on another 1.x release no longer gets a second copy of `@langchain/core`: install them beside the package (the README's install line already names both). Refs OliviaDB/oliviadb#551
- `@olivia-db/client/testing` `OliviaDbServer`: `portRange` includes `to`, as the error message read (`{ from: 18592, to: 18593 }`, two ports, starts a server; the pick was from `[from, to)`, so a range of two ports had one candidate and failed with `no free port in 18592-18592`). `to` may be 65535. `OliviaDbContainer.portRange` stays `[from, to)`, as its documentation says. Refs OliviaDB/oliviadb#571
- `@olivia-db/ai-sdk` `rememberFact` returned `remembered` whatever the server decided. The server answers each fact with a decision, and a fact it refuses (`Rejected`: a value that does not occur in the episode text, an empty field) is not stored, though the episode is. The tool result now reads `not remembered as a fact (the text is kept as an episode): <the server's reason>`, so the model can send the fact again with the value in the text. Refs OliviaDB/oliviadb#542
- `@olivia-db/client` generated `X.node(model)` checked only the last level of the model's `path` against the model's own key, so a model whose `path` named another parent (`Account.node({ ...account, path: "Customer/OTHER/Account/A1" })`) was accepted, a typed write went to another customer's node, and an ordered type (no key) was not checked at all. `decode` now remembers, by the model object, the path the server named, and `requireServerPath(model, typeName)` (exported from `@olivia-db/client/dsl`; code generated by `oliviadb codegen` of 0.6.1 calls it first in `node`) refuses a model whose `path` was changed after the read, at every level and for every type. A copy of the model (`{ ...model }`), a model built by the program and one made from JSON have no server path and are refused too: read the node again. The typed path classes keep their public constructors. Refs OliviaDB/oliviadb#557
- `@olivia-db/ai-sdk` `saveChat`: another save's orphan sweep no longer deletes the pieces of a save still in progress. A piece's age is taken from the server (`created_ms` against the head's `updated_ms`), not from the writer's `Date.now()` in the generation id, and a save that finds a piece gone after writing its head writes the chat again instead of returning with a head that names missing pieces (`loadChat` threw "a piece of chat is missing"). Refs OliviaDB/oliviadb#540
- `@olivia-db/langgraph`: a fork (`updateState` from an older checkpoint, then a run) no longer overwrites the channel values of the original branch. `getNextVersion` returns a string with a random fraction, as the Python saver's does, instead of LangGraph.js's integer `current + 1`, which made a fork's versions equal the original branch's later ones and its puts replace their blobs. Threads with integer versions (written by 0.6.0 and earlier) keep integers and so keep the old behaviour. `@langchain/langgraph` is a dev dependency for the fork test. Refs OliviaDB/oliviadb#545

- The release publishes `@olivia-db/embedded` on npm: 0.6.0 built and attached it to the GitHub Release but left it out of the npm publish loop, so `npm i @olivia-db/embedded` found nothing. `tools/check_publish_list.py` (in `check.sh`) fails when a package that is not private is missing from that loop.

### Added

- `adapters-latest` workflow: a daily run of the adapters' tests on the newest framework releases (reports only); the root `@types/node` dev dependency is an exact version.

## [0.6.0] - 2026-12-18

### Added

- `Ref<T, K>`: `ref.key()` gives the typed key of the target (`MerchantKey`, the typed path `Merchant.key("M1")`) for a field the generated code types `Ref<Merchant, MerchantKey>`, which `db.get` takes; `Ref.to(path).key()` is that path; it throws for a reference built from text. The decoded parts, `ref.key` before, are `ref.keyParts`. Upgrade: rename `ref.key` to `ref.keyParts`. Needs code generated by the matching `oliviadb codegen`. Refs OliviaDB/oliviadb#344
- `Ref.key` (a getter; `key()` on the v2 `Ref`): the target's key parts decoded, in order across the levels, to compare with the target's own key. `Ref.isNone()` is deprecated: no reference is `null` (or absent) on an optional field and a required reference is never `""` (the server refuses it); an empty text is still read. Upgrade: test the field for `null` instead of calling `isNone()`. Refs OliviaDB/oliviadb#344
- `Ref.to(path)`: a reference built from a typed node path (`Ref.to(Customer.key(id))`); the path encodes the key parts, so a key with `,` or `/` needs no `enc` by the caller and the reference equals the one read back; `Ref#equals`. Refs OliviaDB/oliviadb#344
- `statePut` takes `expected_revision` (`expected_version` is the deprecated name and is sent as it; both is an error); `StateItem.revision` beside `version`. Refs OliviaDB/oliviadb#257
- `Find`, `FindAnswer`, `FindHit` in `@olivia-db/client/v2`: the runtime of the typed `find` that generated v2 code (`oliviadb codegen --api 2`) builds for each index a profile may use; reads the answer of `GET /v1/find/{type}` into the generated model. Refs OliviaDB/oliviadb#114
- `OliviaDbClient.find` (`GET /v1/find/{type}`) and `find` on the reconnecting native client; a FIND request is a read for the retry rules (route 0x15 was counted as a possible write). Refs OliviaDB/oliviadb#114
- `NativeClient.find(type, by, key, params)`: ask a node type by the value of its fields (native route `FIND`, `GET /v1/find/{type}`); the server chooses the index. Refs OliviaDB/oliviadb#114.

### Changed

- `@olivia-db/ai-sdk` and `@olivia-db/mastra` take `ai` and `@mastra/core`, `@mastra/memory` as peer dependencies with tested ranges (`ai >=7.0.188 <8`, `@mastra/core >=1.87.0 <2`, `@mastra/memory >=1.42.0 <2`) instead of exact pins, so the application and the adapter share one copy; tested at the lowest and the highest version of each range. Refs OliviaDB/oliviadb#404.

### Added

- `ListOptions.cursor` (a page's `next` as a string), `from` (inclusive start key) and `order: "desc"` (reverse key order) for `db.list`, `listAll` and `pages`. Refs OliviaDB/oliviadb#353
- `OliviaDbError.opIndex` and `.reason`: the place of the refused operation in a transaction and the server's stable word for why (`exists`, `unique-index`, `referenced`, `changed`, ...), the members `op_index` and `reason` of a problem (spec `native-protocol.md` 4.11). Refs OliviaDB/oliviadb#326, Refs OliviaDB/oliviadb#330
- `@olivia-db/client`: `Db.getMany([a, b] as const)` types `items[i]` by the i-th path, so a customer and a posting are read in one snapshot without a cast (`TupleBatch`, `ModelOfPath`); an array of one model types as before. Refs OliviaDB/oliviadb#361
- `@olivia-db/client`: `Db.watchStream` works over HTTP too (the changes read as batches of `GET /v1/changes`, polled every `pollMs`, default 1000), so moving a `Db` between the transports no longer breaks it; `Db.watch` (one batch) is still HTTP only and its error over the native protocol names `changes()` and `watchStream()`. Refs OliviaDB/oliviadb#354

- `@olivia-db/langgraph`: `OliviaDBStore` option `defaultTtl` (minutes, applied to every put); `OliviaDBSaver.list` without a thread orders by checkpoint id over all threads. Refs OliviaDB/oliviadb#431

- `@olivia-db/client`: `stateGetMany(namespace, keys)` reads up to 100 keys per request with `POST /v1/state/get_many` (servers from 0.6; one entry per key, `null` where there is none) and reads key by key on a server without the route; `stateSearch` takes `lexical`, `only_matches` and `min_score`. Refs OliviaDB/oliviadb#430, Refs OliviaDB/oliviadb#429
- `@olivia-db/langgraph`: the saver reads a checkpoint's channels with one `stateGetMany`, and `putWrites` sends one compare-and-set per write (a read first only for a value in pieces); `OliviaDBStore` takes `searchMode` (`"hybrid"`, `"semantic"`, `"lexical"`: BM25 alone on a 0.6 server) and `minScore`; an empty or NUL/U+0001 thread id, key or namespace component is refused before any request. Refs OliviaDB/oliviadb#430, Refs OliviaDB/oliviadb#429, Refs OliviaDB/oliviadb#431

- New package `@olivia-db/embedded`: the aggregate engine in the Node.js process, for tests and tools (`Embedded.open(schema)`, `freshTenant(principal)`, `EmbeddedClient.loadNdjson`), as an N-API addon (`embedded.node`, per platform in the package, or `OLIVIADB_EMBEDDED_LIB`); `new Db(client)` runs generated typed code unchanged over it. `Db` takes any `HttpTransport` (`request`, `requestRead`), which `OliviaDbClient` is. CI sets `OLIVIADB_EMBEDDED_LIB` and `OLIVIADB_REQUIRE_EMBEDDED=1`, so the tests run there and do not skip. Refs OliviaDB/oliviadb#212
- `NativeClient` sends a request again while the server answers 503 `busy` (not carried out, so a write too), for at most 10 s (`BUSY_RETRY_MS`; `busyRetry(ms)`, 0 turns it off), as the Python client does; before, the same `Db` call was retried over HTTP and not over the native protocol. Refs OliviaDB/oliviadb#262

- New package `@olivia-db/langgraph`: `OliviaDBSaver` (LangGraph.js checkpointer; passes the 720 tests of `@langchain/langgraph-checkpoint-validation` 1.2.1; pieces for values over 256 KiB, `singleWriter`, `deleteThread`) and `OliviaDBStore` (`BaseStore`), in the storage layout of the Python package `oliviadb-langgraph`, tested in both directions (Python writes and JavaScript reads, and the reverse). Refs OliviaDB/oliviadb#383
- `@olivia-db/client/testing`: `OliviaDbServer`, an `oliviadb-server` process in its ephemeral mode with the connection side of `OliviaDbContainer` (`http()`, `connect()`, `caFile`, `key`), `portRange` and `name`, no Docker; `stop()` removes its directory. Refs OliviaDB/oliviadb#119
- Code-first: `f(n, type, { optional: true })` declares an `optional` field (the keyword follows the type in the emitted `.olv`). Refs OliviaDB/oliviadb#272
- Change streams wait for the server's acknowledgement: HELLO offers `change_started=1`; `NativeClient.changesStarted` returns after `STARTED` with `start` and `startConfirmed`, and `OliviaDbClient.changeStream` does the same for the event stream's `started` event (it waits `startedWaitMs`, 3 s, for a server that sends none). A write made after the call resolves is on the stream; against a server without the acknowledgement the start is unconfirmed and the behaviour is as before. Refs OliviaDB/oliviadb#379
- `@olivia-db/client/v2`, the 0.6 typed facade beside the frozen v1 surface: `Version` (unsigned 64-bit, canonical text, lossless `parseJson`), `Decimal` (bigint-backed, up to 63 digits, `rescale` with an explicit mode, `number` refused), key text (RFC 3986 encoding, `~` encoded), the retry controller (`runRetry`: one send by default, writes with an unknown outcome never sent again), `Reported`, `Masked`, `Ref`, `Change`, and `PlainDate` without a public raw constructor. Refs OliviaDB/oliviadb#341, OliviaDB/oliviadb#344, OliviaDB/oliviadb#349

- Typed `Db.watchStarted(paths)`: the change stream opened now on either protocol, resolving when the server has fixed its start; `start` (null and `startConfirmed` false against a server older than 0.6), `changes`, `close()`. Refs OliviaDB/oliviadb#379
- `Ref.codecOf<T>()` in `@olivia-db/client/v2`: the reference codec typed to its target, `Codec<Ref<T>>`; `Ref.codec` is unchanged. Refs OliviaDB/oliviadb#349

### Breaking

- `@olivia-db/client`: `Cmp<T>` (compile time only) refuses what the server answers with a 422: an empty `{}`, and `gt`/`ge`/`lt`/`le` on a reference or a boolean field. Upgrade: give at least one comparison; use `eq`/`ne` for references and flags. Refs OliviaDB/oliviadb#361

- `@olivia-db/client`: the `PlainDate` constructor is private (it took raw days since 1970-01-01, so `new PlainDate(2026)` was 1975-07-20) and throws `TypeError` at run time. Upgrade: replace `new PlainDate(2026)`-style calls with `PlainDate.of(year, month, day)` or `PlainDate.parse("2026-12-16")` (both check the date), and `new PlainDate(n)` for raw days with `PlainDate.fromEpochDays(n)`; `@olivia-db/client/v2` already had only these factories. Refs OliviaDB/oliviadb#341

### Fixed

- `@olivia-db/ai-sdk`: `saveChat` of a chat over 256 K characters deletes the pieces it wrote when it fails, and ends by sweeping the pieces that no head names and that are older than `sweepGraceMs` (60 s by default), so concurrent saves no longer leave pieces behind for ever; a generation id starts with its time. Refs OliviaDB/oliviadb#402
- `@olivia-db/client`: `insertMany` (and the fixture loader) sends a chunk that the server refuses with 413 `txn-too-large` (above `txn scope ... max N records`, nothing applied) again in halves, down to one node, as the Rust client does; the chunk was failed whole before. Refs OliviaDB/oliviadb#269

- `@olivia-db/ai-sdk`: `rememberFact` derives its `step_id` from the entity, attribute and value too, so a correction with the same text is recorded (it was refused with 422). Refs OliviaDB/oliviadb#401
- `@olivia-db/ai-sdk`: the memory middleware does not remember a stream that finishes as `error` or `interrupted`, nor a step without text (a tool call); a failed write is reported to `onRememberError` (default `console.error`) and the model's answer is still returned. Refs OliviaDB/oliviadb#403
- `@olivia-db/mastra`: pending signals (`enqueuePendingSignal`, `claimPendingSignals`, `listPendingSignals`, `cancelPendingSignals`, `setSignalRun`, `getSignalRun`, `closeSignalRun`, `releaseQueuedRows`) are kept in OliviaDB with the other rows. Refs OliviaDB/oliviadb#405
- `@olivia-db/client`: `RememberArgs.step_id` is required in the types (the server refuses a remember without it). Refs OliviaDB/oliviadb#414
- `@olivia-db/client`: a certificate the client does not trust is an `UnavailableError` that says the request did not reach the server and is not retryable, not `OutcomeUnknownError`. Refs OliviaDB/oliviadb#400
- `Db.txn` does not send again a request it just had refused: a function that builds the same operations (a version the caller gave `unchangedSince`) throws the 412 after one request, not four. Refs OliviaDB/oliviadb#262
- `Instant.parse` accepts a lower-case `t` and `z` as RFC 3339 section 5.6 allows. Refs OliviaDB/oliviadb#341.

## [0.5.5] - 2026-12-16

### Changed

- The three packages declare `homepage` and `bugs` in their `package.json`, and their READMEs link this changelog and the server's release notes. Refs OliviaDB/oliviadb#366

### Fixed

- `db.update`, `t.update` and `t.updateAs` refuse a patch that sets and adds the same field with `RequestRefusedError` before anything is sent (it reached the server's 422), as the Rust and Java clients do. Refs OliviaDB/oliviadb#338
- `listAll`, `pages`, `next`, `count`, `sum`, `min`, `max` and `lookupCount` read the pages after the first at the first page's version only while the profile allows `as_of`: on the 403 of a profile without `as_of allowed` they read that page again without it, as the Java client does, and the following pages are not pinned. `listAll` takes `{ snapshot: false }` like `pages`. `OliviaDbError.refusesAsOf` tells that 403. Refs OliviaDB/oliviadb#252, OliviaDB/oliviadb#266
- The HTTP client waits the exact `retry-after-ms` a 429 carries (`Retry-After` is whole seconds, at least 1) and logs the first 429 with `console.warn`. Refs OliviaDB/oliviadb#319
- A native change stream reads the erased CHANGE frame of a server older than 0.5.4 too: a frame that ends at `parent`, with no node, is an erasure whose `path` and `type` are empty; a mixed deployment (0.5.5 client, 0.5.2 server) no longer fails at it with "a frame shorter than its fields". Reading the frame with the node's identity needs a server of 0.5.4 or later. The typed `Change` has an `erased` member (`before` and `after` are absent; a plain delete has `erased: false`). Refs OliviaDB/oliviadb#308
- `db.watchStream` and `db.changes` refuse a path that cannot match (a key `"*"` encoded as a literal, `%2A`) when they are called, not at the first `next()` of the iterator, and the message names the codegen release that has `.any()` below the root (`oliviadb codegen` 0.5.4 or later). Refs OliviaDB/oliviadb#311
- `db.update`, `t.update` and `t.updateAs` refuse a patch that sets and adds no field (`{}`, `{ set: {} }`) with `RequestRefusedError` instead of committing a new version that changes nothing, as the Rust client does. Refs OliviaDB/oliviadb#338
- `Instant.parse` accepts RFC 3339 offsets (`2026-12-16T10:00:00+02:00`) and normalises them to UTC. `PlainDate.of(y, m, d)` and `PlainDate.parse(iso)` are the checked factories; `new PlainDate(days)` (raw days since 1970-01-01, so `new PlainDate(2026)` is 1975-07-20) is deprecated and kept working, `PlainDate.fromEpochDays(n)` is its explicit form. Refs OliviaDB/oliviadb#341
- A test pins that code generated for a newer schema reads an optional field a server on the older schema does not have as absent, not as `""` (the TypeScript decoder already did; the Rust and Java clients did not). Refs OliviaDB/oliviadb#316
- `NodePath` and `CollPath` refuse a path that does not name their type (`RequestRefusedError`), so `X.node(model)` with a path taken from a request body (`Path.fromText`) cannot steer a get, update or delete to another type or level. Refs OliviaDB/oliviadb#343
- `db.txn(f, { retries })` makes the retry count a per-call setting, `t.attempt` is the number of the run, and the docs say that `f` may run again after a 412 (keep side effects out of it) and that `t.get` is not part of the transaction (`unchangedSince` or `updateChecked` make the commit depend on a read). Refs OliviaDB/oliviadb#351
- An update, delete, `updateAs` or `updateChecked` of a path addressed by position (`{ at: n }`, `@n`) is refused with `RequestRefusedError`: it names whichever child is n-th when the write arrives, so two concurrent "delete the first note" deleted two notes. Address the child by its ordinal. Refs OliviaDB/oliviadb#352

## [0.5.4] - 2026-12-16

Not published as a whole: the core release, the engine crates, Maven Central and PyPI were not built (the macOS release runners were unavailable). Everything listed here ships in 0.5.5.

### Fixed

- A patch (`db.update`, `t.update`) given `undefined` for a field throws instead of sending nothing (`null` clears an optional field), and `t.updateChecked` clears an optional field its function sets to `null`/`undefined` or removes, and refuses to remove a required one. Refs OliviaDB/oliviadb#338
- `t.updateChecked` throws `RequestRefusedError` for an edit an update cannot express (a key, a path, a child listing) instead of dropping it, and its function gets a model whose ungranted fields are `readonly` (TS2540 at compile time, was a 403 at commit). Refs OliviaDB/oliviadb#339
- An empty filtered page with a `next` is not the end: `listAll` and `pages` are tested to follow it, and the README says `limit` is the nodes examined with `where` and a page size for `count`/`sum`/`min`/`max`. The `Page` redesign (items returned, opaque cursor) follows in 0.6.0. Refs OliviaDB/oliviadb#340
- `PlainDate.of`/`parse`, `Instant.parse` and `Decimal` refuse impossible values (`2026-02-31`, month 13, `24:61:99`, a negative scale) instead of rolling them over. Refs OliviaDB/oliviadb#341
- An insert or a patch with a property the type does not declare (a typo, a spread DTO) throws `RequestRefusedError` naming it instead of dropping it. Refs OliviaDB/oliviadb#350
- `@olivia-db/client` works from CommonJS projects (the NestJS default): the package ships a CommonJS build next to the ES modules (`dist/cjs`), the `exports` map has a `require` condition for every subpath and `typesVersions` serves `moduleResolution: node10`; a test requires and type-checks the package from a CommonJS consumer under `commonjs`/`node10` and `node16`. `ReconnectingNativeClient` has `count`, so `new Db(reconnecting)` compiles without a cast (`count`, `sum`, `min` and `max` work over it). Refs OliviaDB/oliviadb#315
- A change stream's client-side queue is bounded: `NativeClient.changes(paths, from, { highWaterMark })` and `Db.changes`/`watchStream` (default `CHANGE_BUFFER`, 4096 frames) keep that many frames for a reader that is not waiting; past it the iteration yields the frames kept, then throws `OliviaDbError` 503 `change buffer full`, and the stream is cancelled on the server. Server-side flow control is not part of this. Refs OliviaDB/oliviadb#310
- Typed paths name a wildcard below the root with a pattern (`Customer.any().accounts().any().postings()`, generated): `Customer.any()` is a `CustomerPattern`, which only `db.changes`, `watch` and `watchStream` take, so `delete`, `update` and `get` of it do not compile; those watches refuse a path with the key `"*"` encoded as a literal (`%2A`) instead of delivering nothing. Needs code generated by the matching `oliviadb codegen`. Refs OliviaDB/oliviadb#311, OliviaDB/oliviadb#345
- `asOf` and `unchangedSince` take a version as a `bigint` or its decimal text (`Version`), not a `number`: every version is above 2^53 - 1 and `Number(etag)` rounds it; a `number` from untyped code throws `TypeError` (`asVersion`) instead of reading another version. The opaque `Version` type follows in 0.6.0. Refs OliviaDB/oliviadb#349
- `OliviaDbContainer` (`@olivia-db/client/testing`) takes its host ports and a Docker container name: the options `ports`, `portRange` and `name` (the ports were always random in 20000-29999 and the container had no name). Refs OliviaDB/oliviadb#119
- `db.lookup(...)` on an index that is not unique returns every hit, over HTTP and the native protocol: it follows the server's `next` page by page (150 hits were 100: the cursor was dropped); a `next` that does not advance is a `DecodeError`. Refs OliviaDB/oliviadb#306
- A native change stream does not fail on the change of an erased data subject: the CHANGE frame has no node (the erased flag, then the node's path, type and key after `parent`, `native-protocol.md` 6.2), and `Change.toJson()` gives the HTTP record with `erased: true`, no `before` or `after`; it threw "a change without a node" at the same frame at every resubscribe. Refs OliviaDB/oliviadb#308
- A typed `put` of an optional field given as `null` or `undefined`, or left out, clears it on a node that exists (it was left out of the body and the old value stayed), as the Python client does. Refs OliviaDB/oliviadb#256
- A typed tree read that the server cut (`each`, or the 1000 nodes of a tree) leaves `isTree` false, so an empty child list of a cut tree is no longer read as "no children"; `getCuts` returns the cut listings and where each goes on. Refs OliviaDB/oliviadb#266
- `loadNdjson` (also the container's and a fresh tenant's) and `insertMany`: a batch that the default `txn scope aggregate` refuses because it writes several aggregate records (403, nothing applied) is sent again as one transaction for each run of the same root, so a fixture or a bulk insert of several roots loads instead of failing whole. Refs OliviaDB/oliviadb#269

## [0.5.2] - 2026-12-15

### Changed

- `sum`, `min` and `max` fold each page's value into one accumulator as the page arrives instead
  of keeping one value per page, so memory stays constant over a long listing; results, errors
  (including a `next` that does not advance) and the UTF-8 byte order of text are unchanged.
  Refs OliviaDB/oliviadb#233

## [0.5.1] - 2026-12-15

### Fixed

- `sum`, `min` and `max` over a listing stop with an error when the server's `next` does not advance, as the
  Python client does, instead of reading the same page forever. A test pins that text `min` and `max` follow the
  server's UTF-8 byte order across pages. Refs OliviaDB/oliviadb#232.

## [0.5.0] - 2026-12-14

### Breaking

- A unique `lookup` returns `LookupHit` (`path`, `record`, `root`) instead of the root alone. Migration: read
  `hit.root` (or `hit.record`) where the root was used. Refs OliviaDB/oliviadb#150.
- `NativeClient.aggEraseSubject(aggregate, subject, requestState?)` requires a second admin principal's
  confirmation (the first call answers 202 with `request_state`). Migration: call again with the returned
  `requestState` after another admin confirms.
- Regenerate typed code with the 0.5.0 generator (`oliviadb codegen --lang ts`): models gain `path` and listings
  use the profile's limit.

### Added

- Typed listing aggregates `db.sum`, `db.min`, and `db.max` (`db.sum(Note.all(), NoteFields.amount)`): `OrdField`
  and `SumField` handles generated per stored field the profile shows (`sum` only for integer `bigint` and exact
  `Decimal` fields, `undefined` when empty, pages combined at one `as_of` version). Refs OliviaDB/oliviadb#114.
- Typed queries beyond keys (`native-protocol.md` 4.5, 4.6): `db.list(coll, { where })` and `db.count(coll, { where })`
  with generated where types (`CanFilter`), and `db.lookupPage` / `db.lookupCount` on `Index.nameRange(..)` of a
  non-unique index. Refs OliviaDB/oliviadb#114.
- Observability, OpenTelemetry, `diagnostics_channel`, and lifecycle hooks (Refs OliviaDB/oliviadb#111):
  - `traceparent` callback on `OliviaDbClient` and `NativeClient.observe`, `newTraceparent(sampled)`,
    `otelTraceparent(api)` reading the active `@opentelemetry/api` context, `onRequest` accepting one hook or an
    array of hooks, `RequestEvent.pathTemplate` / `pathTemplate(path)`, and `RequestEvent.outcomeUnknown`.
  - `onRetry` (`RetryEvent` with `pathTemplate`, `attempt`, `error`, `waitMs`) and
    `ReconnectingNativeClient.onReconnected(hook)` (`ReconnectEvent`).
  - `diagnostics_channel` `oliviadb:request`: publishes a `RequestEvent` for every completed HTTP and native
    request on Node.js with zero measurement overhead when nobody subscribes.
- Optional fields: native protocol descriptor `presence` section (absent fields decode as `null`), generated
  `T | null` models, and `{ set: { x: null } }` clearing an optional field (refusing `null` on required fields).
  Refs OliviaDB/oliviadb#148.
- Code-first schemas: `@olivia-db/client/schema` builder emits `.olv` text; `@olivia-db/client/schema/tools` and
  `oliviadb-schema` plan it with `oliviadb schema plan`; `deployDev` provides opt-in
  (`OLIVIADB_DEV_AUTO_DEPLOY=1`) development-only deploy refusing incompatible changes.
- `@olivia-db/client/testing`: `OliviaDbContainer` for tests (schema, keys, TLS, `restartWith`, `cli`). Refs
  OliviaDB/oliviadb#119.
- `OliviaDbContainer.freshTenant` (a tenant of its own per test: a bearer JWT of the container's test issuer, no restart
  or new key; `TenantSession` with `http`, `connect`, `loadNdjson`), `jwtClaims`, and an NDJSON fixture loader. Refs
  OliviaDB/oliviadb#119.
- `db.insertMany(coll, items, { chunk, concurrency, signal })`: chunked inserts (one transaction per chunk) with
  per-node outcomes (`InsertedMany`, `ItemOutcome`). Refs OliviaDB/oliviadb#117.
- `db.getMany(paths, { asOf, tree, each })` (`POST /v1/aggregates:batchGet`, native `BATCH_GET`, returning
  `Batch` with per-path items/errors) and `db.listInclude(Account.all(), (a) => a.customer, Customer.of)`
  (`{ page, targets, failed, get(ref) }`, compile-time read check via generated `of(ref)`). Refs
  OliviaDB/oliviadb#116.
- Paging, `for await` streams, and resumable backfills: `db.next(page)`, `db.listAll(coll, options, { signal })`,
  `db.pages(coll, opts, { signal })` (pinned snapshot by default, or `{ snapshot: false }` with
  `after: { next: stored }` for resumable backfills), `db.changes(paths, { from, limit, pollMs, signal })`, and
  `watchStream` `AbortSignal` support. Refs OliviaDB/oliviadb#104, #105, #118.
- `db.with({ signal, timeoutMs })` and per-request `RequestOptions` on `OliviaDbClient.request` and
  `NativeClient` methods (aborted reads throw the signal reason without failover; aborted sent writes reject
  with `OutcomeUnknownError`). Refs OliviaDB/oliviadb#109.
- `db.put(coll, new)` and `t.put`: upsert in one transaction gated by `CanPut`, with `Written.op` and
  `Written.ops` reporting `insert` or `update`. Refs OliviaDB/oliviadb#115.
- `stringify(model)` and `jsonReplacer` for JSON serialisation of `bigint` fields, bytes, and references. Refs
  OliviaDB/oliviadb#112.
- Client-side constraint validation (`encodeFields`, `FieldDef.limit`, `checkLimit`) checking `string(n)`,
  `decimal(p,s)`, integer ranges, and `bytes(n)` before sending (`InvalidRequestError`). Refs
  OliviaDB/oliviadb#120.
- `Written.resultsOmitted` for committed writes whose native reply exceeded `max_frame`. Refs
  OliviaDB/oliviadb#171.
- Typed tree reads (`Db.getCuts`, `Cut`, `cutsOf`, empty `after: { next: "" }`). Refs OliviaDB/oliviadb#15.
- Typed DSL parity and conformance: model `path` and `X.node(model)`, `CollPath.grantLimit` client-side check,
  `Txn.check`, `Txn.updateAs` / `Txn.insertBound`, `Bound.valueIn(written)`, `Written.values`, and the
  specification's cross-language conformance cases (`conformance/value-text.json`). Refs OliviaDB/oliviadb#150.
- `NativeClient.unref()` / `ref()`, `[Symbol.asyncDispose]` (`await using`), and `ReconnectingNativeClient.tls(...)`
  with exponential reconnect back-off (50 ms doubling to 2 s). Refs OliviaDB/oliviadb#106.
- Adapters: `@olivia-db/ai-sdk` `withOliviaDbMemory` remembers `streamText` exchanges (`wrapStream`) and chunks
  `saveChat` / `loadChat` / `deleteChat` payloads over 256 K characters; `@olivia-db/mastra` storage retries
  operations whose rows changed concurrently. Refs OliviaDB/oliviadb#167.

### Changed

- `SchemaMismatchError` on a node read with older generated code names the node
  (`node Customer/C1/Account/A2: ...`), not only the type. Refs OliviaDB/oliviadb#85.
- Dependency updates: updated `prettier` 3.10.2, `ai` 7.0.188, `@mastra/core` 1.87.0, and `@mastra/memory`
  1.42.0 (holding `typescript` at 5.9.3 and `@types/node` at 22.20.7 for Node 22 and ESLint compatibility).

### Fixed

- Oversized HTTP requests with `ca` / `caFile` (own HTTPS agent): bodies over 64 K characters wait for
  `100 Continue` so server refusals reject with HTTP 413 instead of `OutcomeUnknownError`, and an unsent write
  on a server-closed keep-alive socket retries on a fresh connection. Refs OliviaDB/oliviadb#175.
- `NativeClient.connectTcp` / `connectTls` reject with retryable `UnavailableError` on connect failure or
  timeout (`timeoutMs`, default `CONNECT_TIMEOUT_MS` 30 s) and accept an `AbortSignal`. Refs
  OliviaDB/oliviadb#106, #159.
- HTTP client and typed layer import no Node.js built-ins at module load (`node:https`/`node:fs` loaded via
  `process.getBuiltinModule` only for `ca`/`caFile`), enabling browser and edge bundling (Node.js 22.18+). Refs
  OliviaDB/oliviadb#109.
- Errors print with their own class name, and `DecodeError`, `SchemaMismatchError`, and `NativeProtocolError`
  extend `OliviaDbError` (status 0).
- Node reads leave child lists empty (`[]`) with `isTree: false` instead of `undefined`; `dsl.ts` documents
  masked text fields. Refs OliviaDB/oliviadb#153.
- Transactions are sealed when `Db.txn` sends them: late mutations throw `TxnClosedError`, and `Db.txn` refuses
  to send while an un-awaited helper operation is still running; README documents
  `@typescript-eslint/no-floating-promises`. Refs OliviaDB/oliviadb#107.
- Native tree reads cut by `each` or tree limit no longer fail with protocol error P13 (`Rows.cuts` reads flag
  bit 5 and populates tree JSON `next`). Refs OliviaDB/oliviadb#15, #84.
- Code generated before an enum was widened reads known members and throws `SchemaMismatchError` (naming node,
  field, member, and layout) only on nodes holding a new member. Refs OliviaDB/oliviadb#85.
- `NativeClient` honours `max_frame` (local 413 without closing the shared connection) and `max_streams` (queues
  in-flight requests instead of receiving 429) from `READY`. Refs OliviaDB/oliviadb#175, #176.
- `OliviaDbClient` retries unfinished requests for `retryForMs` (default 15 s) as well as `retries` rounds,
  whichever ends later, to cover failovers. Refs OliviaDB/oliviadb#158.
- `ReconnectingNativeClient` retries only unsent requests or refusals marked `retryable` (no longer re-sending
  a write after a non-retryable 503 followed by connection close).

### Security

- Printing or serializing an `OliviaDbClient` (`util.inspect`, `JSON.stringify`) no longer exposes its token or
  API key.
- A `caFile` without a PEM certificate is refused (`OliviaDbClient`, `NativeClient.connectTls`), and passing `ca`
  or `caFile` alongside a custom `fetch` is refused.

## [0.4.0] - 2026-12-10

### Breaking

- A JSON frame of the native protocol with an error status rejects like an ERROR frame instead of resolving as `[status, body]`.
- A native request on an ended connection rejects as `UnavailableError` (not sent: nothing was applied). Failures are `OliviaDbError` subclasses.
- A write that was sent and got no answer rejects as `OutcomeUnknownError` and is not sent to another node.

### Changed

- Failures are `OliviaDbError` subclasses (`NotFoundError`, `ConflictError`, `PreconditionFailedError`, `ForbiddenError`, `InvalidRequestError`, `UnavailableError`, `OutcomeUnknownError`) with the problem's members `index`, `existing`, `grant`, `limit`, `field`, `target`. Transport failures of `OliviaDbClient` and `NativeClient` are these errors, not `TypeError` or `Error` (OliviaDB/oliviadb#39).
- `OliviaDbClient` no longer sends a write to the next node after it was sent and got no answer: it ends as `OutcomeUnknownError`. Reads and `remember` with a `step_id` still are.
- A JSON frame of the native protocol with an error status rejects like an ERROR frame instead of resolving as `[status, body]`.

### Added

- `OliviaDbClient` options `timeoutMs` (30 s), `ca` and `caFile`; `close()` and `Symbol.dispose`.
- `NativeClient.timeout(ms)` (30 s default): a request that gets no answer rejects instead of waiting for ever; `Symbol.dispose`.
- `ReconnectingNativeClient`: a native connection that connects again after a restart or failover (OliviaDB/oliviadb#51).
- Proposals (core `docs/proposals.md`): submit, list, inspect, approve, reject and withdraw an agent's proposed change set (`proposal_submit`, `proposals`, `proposal`... in the native protocol client, route `0x08`).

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
