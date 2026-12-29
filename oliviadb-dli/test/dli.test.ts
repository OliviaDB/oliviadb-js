// SPDX-License-Identifier: Apache-2.0
// The scenario of the core's C ABI test tests/c/basic.c through this package, as the Python and
// Java bindings run it, with the same statuses and bytes: load a HIDAM database, LC for a root
// out of sequence (Messages and Codes, Volume 4, "LC"), GU with a qualified SSA and its key
// feedback, GNP, a packed field compared byte by byte (System Utilities, "FIELD statement",
// TYPE=), GN, GE and AC. Needs OLIVIADB_DLI_NODE_LIB or the package's copy; without it the tests
// are skipped, said so, unless OLIVIADB_REQUIRE_DLI=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ArgumentError,
  Library,
  LibraryError,
  LoadError,
  LockWaitError,
  Runtime,
  Ssa,
  type System,
} from "../src/index.ts";

const fixture = (name: string) => readFileSync(new URL(`dli/${name}`, import.meta.url), "utf8");
const DBD = fixture("bankdb.dbd");
const PSBL = fixture("loadpsb.psb");
const PSBA = fixture("readpsb.psb");

const required = process.env.OLIVIADB_REQUIRE_DLI === "1";
let found: Library | undefined;
try {
  found = Library.load();
} catch (e) {
  if (required || !(e instanceof LoadError)) throw e;
}
const skip = found ? false : "the DL/I library is not found (OLIVIADB_DLI_NODE_LIB)";

const b = (s: string) => Buffer.from(s, "latin1");
const text = (x: Uint8Array) => Buffer.from(x).toString("latin1");

async function withStore(f: (sys: System, lib: Library) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-dli-js-"));
  const sys = await found!.open(dir);
  try {
    await f(sys, found!);
  } finally {
    await sys.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function scenario(sys: System): Promise<void> {
  await sys.define(DBD);
  await sys.define(PSBL);
  await sys.define(PSBA);
  let p = await sys.schedule("LOADPSB", Runtime.ASCII_BE);
  assert.equal(p.pcbCount(), 2);
  assert.equal(text(p.pcb(1).dbdName), "BANKDB  ", "PCB DBD name at program start");
  const cust = new Ssa("CUST").build();
  const acct = new Ssa("ACCT").build();
  const custs = ["C00001ALPHA     XXXX", "C00002BRAVO     XXXX", "C00003CHARLIE   XXXX"];
  for (const c of custs) {
    assert.equal(await p.call(1, "ISRT", b(c), [cust]), "  ", "load customer");
    for (let a = 1; a <= 2; a++) {
      assert.equal(await p.call(1, "ISRT", b(`A00${a}\x00\x01\x23\x4c    `), [acct]), "  ", "load account");
    }
  }
  assert.equal(await p.call(1, "ISRT", b(custs[1]), [cust]), "LC");
  await p.terminate();

  p = await sys.schedule("READPSB", Runtime.ASCII_BE);
  const io = Buffer.alloc(64, " ");
  const q = new Ssa("CUST").qual("CUSTNO", "=", b("C00002")).build();
  assert.equal(text(q), "CUST    (CUSTNO   =C00002)");
  assert.equal(await p.call(1, "GU", io, [q]), "  ");
  assert.equal(text(io.subarray(0, 11)), "C00002BRAVO");
  let pcb = p.pcb(1);
  assert.equal(text(pcb.keyFeedback.subarray(0, 6)), "C00002", "key feedback");
  assert.equal(text(pcb.level), "01");
  assert.equal(text(pcb.segmentName), "CUST    ");

  assert.equal(await p.call(1, "GNP", io), "  ");
  assert.equal(text(io.subarray(0, 4)), "A001");
  pcb = p.pcb(1);
  assert.equal(text(pcb.keyFeedback), "C00002A001");
  assert.equal(pcb.keyFeedbackLength, 10);
  assert.equal(pcb.bytes[31], 10, "key feedback length, a big-endian fullword");

  // A packed field is compared byte by byte: +1234 with sign F does not equal the stored +1234
  // with sign C; with sign C it does.
  const qp = new Ssa("CUST").qual("CUSTNO", "=", b("C00003")).build();
  const qf = new Ssa("ACCT").qual("BAL", "=", b("\x00\x01\x23\x4f")).build();
  assert.equal(await p.call(1, "GU", io, [qp, qf]), "GE");
  const qc = new Ssa("ACCT").qual("BAL", "=", b("\x00\x01\x23\x4c")).build();
  assert.equal(await p.call(1, "GU", io, [qp, qc]), "  ");
  assert.equal(text(p.pcb(1).keyFeedback), "C00003A001");

  assert.equal(await p.call(1, "GN", io), "  ");
  assert.equal(text(io.subarray(0, 4)), "A002");

  const nf = new Ssa("CUST").qual("CUSTNO", "=", b("C00009")).build();
  assert.equal(await p.call(1, "GU", io, [nf]), "GE");
  assert.equal(await p.call(1, "GU", io, [new Ssa("NOSUCH").build()]), "AC");
  assert.equal(text(p.pcb(1).status), "AC", "status in the PCB");
  await p.abort();
}

test("the basic scenario on a local store", { skip }, async () => {
  assert.ok(found!.abiVersion() >= 14);
  await withStore(scenario);
});

const server = process.env.OLIVIADB_DLI_TEST_SERVER;
test(
  "the basic scenario through a DL/I server",
  { skip: skip || (!server && !required ? "OLIVIADB_DLI_TEST_SERVER is not set" : false) },
  async () => {
    assert.ok(server, "OLIVIADB_DLI_TEST_SERVER is not set");
    const sys = await found!.connect(server, {
      key: process.env.OLIVIADB_API_KEY!,
      caFile: process.env.OLIVIADB_CA_FILE!,
      serverName: "localhost",
    });
    assert.equal(await sys.isRemote(), true);
    await scenario(sys);
    if (found!.abiVersion() >= 24) {
      // A commit point that changed data, asked about by its program, also once ended.
      const p = await sys.schedule("LOADPSB", Runtime.ASCII_BE);
      await p.call(1, "ISRT", Buffer.from("C00009OUTCOME   XXXX"), [new Ssa("CUST").build()]);
      await p.terminate();
      assert.equal(await p.outcome(), true);
    }
    await assert.rejects(sys.define(DBD.replace("BYTES=20", "BYTES=24")), /BANKDB/);
    await assert.rejects(sys.mapDatabase("BANKDB", "/tmp/x"), /client mode/);
    await sys.close();
  },
);

test("terminate and sync commit; abort and backout do not", { skip }, async () => {
  await withStore(async (sys) => {
    await sys.define(DBD);
    await sys.define(PSBA);
    const cust = new Ssa("CUST").build();
    let p = await sys.schedule("READPSB", Runtime.ASCII_BE);
    assert.equal(await p.call(1, "ISRT", b("C00001ALPHA     XXXX"), [cust]), "  ");
    await p.terminate();
    p = await sys.schedule("READPSB", Runtime.ASCII_BE);
    assert.equal(await p.call(1, "ISRT", b("C00002BRAVO     XXXX"), [cust]), "  ");
    await p.abort();
    p = await sys.schedule("READPSB", Runtime.ASCII_BE);
    assert.equal(await p.call(1, "ISRT", b("C00003CHARLIE   XXXX"), [cust]), "  ");
    await p.sync();
    assert.equal(await p.call(1, "ISRT", b("C00004DELTA     XXXX"), [cust]), "  ");
    await p.backout();
    const io = Buffer.alloc(20);
    assert.equal(await p.call(1, "GN", io, [cust]), "  ");
    assert.equal(text(io), "C00001ALPHA     XXXX");
    assert.equal(await p.call(1, "GN", io, [cust]), "  ");
    assert.equal(text(io), "C00003CHARLIE   XXXX");
    // Only the committed roots: an unqualified GN reaches the end of the database, GB
    // (Messages and Codes, Volume 4, IMS 15.5, "GB", page 156).
    assert.equal(await p.call(1, "GN", io), "GB");
    await p.terminate();
  });
});

test("a call that waits for a lock leaves the event loop and the holder running", { skip }, async () => {
  await withStore(async (sys) => {
    await sys.define(DBD);
    await sys.define(PSBA);
    const cust = new Ssa("CUST").build();
    const holder = await sys.schedule("READPSB", Runtime.ASCII_BE);
    assert.equal(await holder.call(1, "ISRT", b("C00001ALPHA     XXXX"), [cust]), "  ");
    await holder.sync();
    const q = new Ssa("CUST").qual("CUSTNO", "=", b("C00001")).build();
    assert.equal(await holder.call(1, "GHU", Buffer.alloc(20), [q]), "  ");
    assert.equal(await holder.call(1, "REPL", b("C00001CHANGED   XXXX")), "  ");

    const atOnce = await sys.schedule("READPSB", Runtime.ASCII_BE);
    await assert.rejects(atOnce.call(1, "GHU", Buffer.alloc(20), [q]), LockWaitError);
    await atOnce.abort();

    // The waiter's call is tried again until the holder's commit point, which needs the event loop.
    const waiter = await sys.schedule("READPSB", Runtime.ASCII_BE, { lockWaitMs: 30_000 });
    const io = Buffer.alloc(20);
    let done = false;
    const waiting = waiter.call(1, "GHU", io, [q]).finally(() => (done = true));
    await sleep(50);
    assert.equal(done, false, "the call waits");
    await holder.terminate();
    assert.equal(await waiting, "  ");
    assert.equal(text(io), "C00001CHANGED   XXXX");
    await waiter.terminate();
  });
});

test("refusals", { skip }, async () => {
  await withStore(async (sys, lib) => {
    await assert.rejects(sys.define("         NOT A STATEMENT\n"), LibraryError);
    await assert.rejects(sys.schedule("NOSUCH", Runtime.ASCII_BE), LibraryError);
    await sys.define(DBD);
    await sys.define(PSBA);
    const p = await sys.schedule("READPSB", Runtime.ASCII_BE);
    await assert.rejects(p.call(5, "GU", Buffer.alloc(20)), ArgumentError);
    await assert.rejects(p.call(1, "TOOLONG", Buffer.alloc(20)), ArgumentError);
    await assert.rejects(sys.close(), /scheduled programs/);
    await p.abort();
    await assert.rejects(p.call(1, "GN", Buffer.alloc(20)), ArgumentError);
    const e = await sys.schedule("READPSB", Runtime.EBCDIC);
    await assert.rejects(e.call(1, "GU", Buffer.alloc(20)), ArgumentError);
    await e.abort();
    assert.throws(() => new Library("/nonexistent/dli.node"), LoadError);
    assert.ok(lib.path);
  });
});

test("SSA forms", () => {
  assert.equal(text(new Ssa("PART").build()), "PART     ");
  assert.equal(text(new Ssa("PART").commandCodes("D").build()), "PART    *D ");
  assert.equal(
    text(new Ssa("A").qual("F", "<", b("1")).and("G", "¬=", b("2")).independentAnd("H", "NE", b("3")).build()),
    "A       (F        <1*G       \xac=2#H       NE3)",
  );
  for (const bad of [
    new Ssa("TOOLONGNAME"),
    new Ssa("A").qual("F", "==", b("1")),
    new Ssa("A").commandCodes("d"),
    new Ssa("A").and("F", "=", b("1")),
  ]) {
    assert.throws(() => bad.build(), ArgumentError);
  }
});
