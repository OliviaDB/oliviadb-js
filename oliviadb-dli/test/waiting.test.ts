// SPDX-License-Identifier: Apache-2.0
// LockWaitError.holders and Program.waitingFor() (C ABI 23): the host of two programs sees a
// deadlock that goes through a lock of its own, and resolves it. Skipped without the library,
// said so, unless OLIVIADB_REQUIRE_DLI=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { Library, LoadError, LockWaitError, Runtime } from "../src/index.ts";

const DBD = `         DBD   NAME=CUSTDB,ACCESS=(HIDAM,VSAM)
         SEGM  NAME=CUST,PARENT=0,BYTES=8
         FIELD NAME=(CNO,SEQ,U),BYTES=4,START=1,TYPE=C
`;
const PSB = `         PCB   TYPE=DB,DBDNAME=CUSTDB,PROCOPT=A,KEYLEN=4
         SENSEG NAME=CUST,PARENT=0
         PSBGEN LANG=COBOL,PSBNAME=CPSB
`;
const ONE = [Buffer.from("CUST    (CNO     = C001)", "latin1")];

let found: Library | undefined;
try {
  found = Library.load();
} catch (e) {
  if (process.env.OLIVIADB_REQUIRE_DLI === "1" || !(e instanceof LoadError)) throw e;
}
const skip = found ? false : "the DL/I library is not found (OLIVIADB_DLI_NODE_LIB)";

async function refused(call: Promise<unknown>): Promise<LockWaitError> {
  try {
    await call;
  } catch (e) {
    assert.ok(e instanceof LockWaitError, String(e));
    return e;
  }
  assert.fail("the call did not wait");
}

test("a host sees a cycle through a lock of its own", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-dli-js-"));
  const sys = await found!.open(dir);
  try {
    await sys.define(DBD);
    await sys.define(PSB);
    const load = await sys.schedule("CPSB", Runtime.ASCII_BE);
    await load.call(1, "ISRT", Buffer.from("C001AAAA"), [Buffer.from("CUST     ")]);
    await load.terminate();

    const a = await sys.schedule("CPSB", Runtime.ASCII_BE, { owner: "A" });
    const b = await sys.schedule("CPSB", Runtime.ASCII_BE, { owner: "B" });
    const io = Buffer.alloc(8);
    await a.call(1, "GHU", io, ONE);
    await a.call(1, "REPL", io);
    assert.deepEqual((await refused(b.call(1, "GHU", Buffer.alloc(8), ONE))).holders, ["A"]);
    assert.deepEqual(await a.waitingFor(), []);
    assert.deepEqual(await b.waitingFor(), ["A"]);
    await b.abort();
    await a.terminate();

    // Shared holders, one without an owner; one of them ends during the wait.
    const c = await sys.schedule("CPSB", Runtime.ASCII_BE);
    const d = await sys.schedule("CPSB", Runtime.ASCII_BE, { owner: "D" });
    const e = await sys.schedule("CPSB", Runtime.ASCII_BE);
    await c.call(1, "GU", Buffer.alloc(8), ONE);
    await d.call(1, "GU", Buffer.alloc(8), ONE);
    const holders = (await refused(e.call(1, "GHU", Buffer.alloc(8), ONE))).holders;
    assert.equal(holders.length, 2);
    assert.ok(holders.includes(c) && holders.includes("D"));
    await d.terminate();
    assert.deepEqual(await e.waitingFor(), [c]);
    await c.terminate();
    assert.deepEqual(await e.waitingFor(), []);
    await e.call(1, "GHU", Buffer.alloc(8), ONE);
    await e.terminate();
  } finally {
    await sys.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
