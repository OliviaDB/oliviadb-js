<!-- SPDX-License-Identifier: Apache-2.0 -->
# Node.js examples

[Native shelf](native-shelf.ts) inserts, reads and deletes one record of the SDK
test server's `Shelf` aggregate. From the workspace:

```sh
npm ci
npm run build --workspace oliviadb-client
node examples/native-shelf.ts
```

Use Node.js 22.18 or later. Set `OLIVIADB_NATIVE_ADDR` and `OLIVIADB_API_KEY` for
a profile that grants the shelf reads and writes. With TLS set
`OLIVIADB_NATIVE_TLS=1` and, for a test CA, `OLIVIADB_CA_FILE`.
The repository's `check.sh` starts the test server and runs the example in CI.

> **Ask your agent:** Change the example to read one of our aggregate types,
> keeping the same connection for the write and read.
