# @olivia-db/dli

DL/I calls from Node.js on OliviaDB, over the same C ABI as the Python and Java libraries: a local
store or a DL/I server, DBDGEN and PSBGEN source, PSB scheduling, calls with SSAs, status codes,
sync points and backout.

On npm from 0.7.0, with the library for Linux and macOS (x86_64 and arm64) in the package:

```sh
npm install @olivia-db/dli
```

The example takes a directory `dli` with the `PARTDB.dbd` and `PARTPSB.psb` of the
[DL/I quick start](https://docs.olivia-db.com/dli-quickstart/) (`PARTNO` is 6 bytes) and makes a store
in `store`. On a new store the call answers `GE`, no such segment.

```ts
import { Buffer } from "node:buffer";
import { Library, Runtime, Ssa } from "@olivia-db/dli";

const sys = await Library.load().open("store"); // or .connect("host:7655", { key, caFile })
await sys.loadLibrary("dli"); // PARTDB.dbd, PARTPSB.psb
const program = await sys.schedule("PARTPSB", Runtime.ASCII_BE, { lockWaitMs: 30_000 });
const io = Buffer.alloc(program.ioSize(1), " ");
const part = new Ssa("PART").qual("PARTNO", "=", Buffer.from("P00001")).build();
const status = await program.call(1, "GU", io, [part]); // "  ", "GE", ...
await program.terminate(); // commit; abort() backs out
await sys.close();
```

- A status code is the call's result; `AbendError`, `LockWaitError`, `LostError` (client mode),
  `LibraryError` and `ArgumentError` are thrown.
- Each scheduled program makes its calls on a worker thread of its own: a call that waits holds
  neither the event loop nor another program. A local store answers at once when another program
  holds the lock; `lockWaitMs` tries the call again for that long (0: `LockWaitError` at once).
- The library is an N-API addon (`dli.node`, the core's `oliviadb-dli-node`), found at
  `OLIVIADB_DLI_NODE_LIB` or in the package's `native/<os>-<arch>/`.

## Errors

A refusal of the library is `LibraryError`; its `status` is the HTTP status a DL/I server refused
with, else `undefined`. Two have a class of their own: `StoreDamagedError` (the store's directory is
damaged or incomplete: restore it, do not try again; `path` is the directory or file the library names) and `ForbiddenError` (403), whose `scope` is the
missing one, `oliviadb.read` or `oliviadb.write`. A database mapped with `mapDatabase` whose
directory holds a store's files but no `CURRENT` is refused by the mapping (a library of 0.7.1 or
later; an earlier one refuses the first `schedule` that uses it). A mapped directory that does not
exist is a new, empty database: check the path before you map it.

## Who holds the lock

A call that needs a lock another program holds throws `LockWaitError`. A host with locks of its
own needs to know who holds it, to see a deadlock that goes through both kinds of lock (C ABI 23):

```js
const a = await system.schedule("CUSTPSB", Runtime.ASCII_BE, { owner: "A" });
const b = await system.schedule("CUSTPSB", Runtime.ASCII_BE, { owner: "B" });
// ... a changes customer 0001 ...
try {
  await b.call(1, "GHU", io, [ssa]);
} catch (e) {
  if (e instanceof LockWaitError) console.log(e.holders); // ["A"]: owners, or Program objects
}
await b.waitingFor(); // the same question at any later time: the holder can change
```

It names the programs that hold a lock the call needs and the programs queued before it (as
PostgreSQL's `pg_blocking_pids` does); both keep the call waiting. An empty list: nothing blocks
it any more, call again. A program that makes another call instead of repeating the refused one
gives up its place in the queue; one that neither calls again nor ends keeps it and is named.
Cycles among DL/I programs alone need none of this: the call that would close one ends with
`U0777`. In client mode a call waits in the server and never throws `LockWaitError`, so the host
cannot see such a cycle there; the server's lock wait limit is the way out, and `waitingFor`
throws.
