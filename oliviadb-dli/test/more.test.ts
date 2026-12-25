// SPDX-License-Identifier: Apache-2.0
// The rest of the C ABI, with the scenarios and expected statuses of the Python package's tests
// (test_call_group, test_call_layout, test_randomizer, test_replace): the DL/I rules of ISRT (II:
// the key exists, Messages and Codes, Volume 4, "DL/I status codes"), GU (GE: not found) and LC.
// The grouped calls need a DL/I server (tools/test-server.sh).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { ArgumentError, Library, LibraryError, LoadError, Runtime, Ssa, type System } from "../src/index.ts";

const fixture = (name: string) => readFileSync(new URL(`dli/${name}`, import.meta.url), "utf8");
const required = process.env.OLIVIADB_REQUIRE_DLI === "1";
let found: Library | undefined;
try {
  found = Library.load();
} catch (e) {
  if (required || !(e instanceof LoadError)) throw e;
}
const skip = found ? false : "the DL/I library is not found (OLIVIADB_DLI_NODE_LIB)";
const addr = process.env.OLIVIADB_DLI_TEST_SERVER;
if (required && !addr) throw new Error("OLIVIADB_DLI_TEST_SERVER is not set");
const skipServer = skip || (addr ? false : "no DL/I server (OLIVIADB_DLI_TEST_SERVER)");

const b = (s: string) => Buffer.from(s, "latin1");
const row = (s: string) => Buffer.from(s.padEnd(20), "latin1");
const CUST = () => b("CUST     ");

async function define(sys: System): Promise<void> {
  for (const f of ["bankdb.dbd", "loadpsb.psb", "readpsb.psb", "read2psb.psb"]) await sys.define(fixture(f));
}

async function withStore(f: (sys: System) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-dli-js-"));
  const sys = await found!.open(dir);
  try {
    await f(sys);
  } finally {
    await sys.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withServer(f: (sys: System) => Promise<void>): Promise<void> {
  const sys = await found!.connect(addr!, {
    key: process.env.OLIVIADB_API_KEY!,
    ...(process.env.OLIVIADB_CA_FILE ? { caFile: process.env.OLIVIADB_CA_FILE } : {}),
    serverName: "localhost",
  });
  try {
    await define(sys);
    await f(sys);
  } finally {
    await sys.close();
  }
}

const qualified = (key: string) => new Ssa("CUST").qual("CUSTNO", "=", b(key)).build();
const inserts = (...rows: string[]) => rows.map((r): ["ISRT", Buffer[]] => ["ISRT", [row(r), CUST()]]);

test("grouped calls are refused in process, and their arguments checked", { skip }, () =>
  withStore(async (sys) => {
    await define(sys);
    const p = await sys.schedule("READPSB", Runtime.ASCII_BE);
    await assert.rejects(p.callGroup(1, inserts("G00001ONE")), /requires a DL\/I server/);
    await assert.rejects(p.callGroupSync(1, inserts("G00001ONE")), /DL\/I server/);
    await assert.rejects(p.callGroup(1, []), ArgumentError);
    await assert.rejects(p.callGroup(0, inserts("G00001ONE")), ArgumentError);
    await assert.rejects(p.callGroup(1, [["ISRT", []]]), ArgumentError);
    await assert.rejects(p.callGroup(1, [["TOOLONG", [row("")]]]), ArgumentError);
    await assert.rejects(p.callReads([[1, "GU", [row("")]]]), ArgumentError);
    await p.abort();
    const two = await sys.schedule("READ2PSB", Runtime.ASCII_BE);
    await assert.rejects(
      two.callReads([
        [1, "GU", [row(""), CUST()]],
        [2, "GU", [row(""), CUST()]],
      ]),
      /DL\/I server/,
    );
    await two.abort();
  }),
);

test("a group, a group with a commit point, and independent reads", { skip: skipServer }, () =>
  withServer(async (sys) => {
    let p = await sys.schedule("READPSB", Runtime.ASCII_BE);
    const gu = (key: string) => p.call(1, "GU", Buffer.alloc(20), [qualified(key)]);
    const k = `N${process.pid % 1000}`.padEnd(5, "x");
    const id = (n: number) => `${k}${n}`;
    assert.deepEqual(await p.callGroup(1, inserts(`${id(1)}ONE`, `${id(2)}TWO`)), ["  ", "  "]);
    assert.equal(await gu(id(2)), "  ");
    await p.backout();
    assert.equal(await gu(id(1)), "GE");
    // A duplicate key (II) stops the group: the members after it do not run.
    assert.deepEqual(await p.callGroup(1, inserts(`${id(3)}THREE`, `${id(3)}AGAIN`, `${id(4)}FOUR`)), ["  ", "II"]);
    await p.backout();
    // With a commit point: every member blank, committed; a backout keeps them.
    let got = await p.callGroupSync(1, inserts(`${id(5)}FIVE`, `${id(6)}SIX`));
    assert.deepEqual(got, { statuses: ["  ", "  "], committed: true });
    await p.backout();
    assert.equal(await gu(id(5)), "  ");
    assert.equal(await gu(id(6)), "  ");
    got = await p.callGroupSync(1, inserts(`${id(7)}SEVEN`, `${id(5)}AGAIN`));
    assert.deepEqual(got, { statuses: ["  ", "II"], committed: false });
    await p.backout();
    assert.equal(await gu(id(7)), "GE");
    await p.terminate();

    p = await sys.schedule("READ2PSB", Runtime.ASCII_BE);
    const first = Buffer.alloc(20);
    const second = Buffer.alloc(20);
    assert.deepEqual(
      await p.callReads([
        [1, "GU", [first, qualified(id(5))]],
        [2, "GU", [second, qualified(id(6))]],
      ]),
      ["  ", "  "],
    );
    assert.deepEqual([first, second], [row(`${id(5)}FIVE`), row(`${id(6)}SIX`)]);
    assert.equal(p.pcb(1).segmentName.toString().trim(), "CUST");
    assert.equal(p.pcb(2).segmentName.toString().trim(), "CUST");
    // A member that fails (GE for a missing key) stops no other.
    const c = Buffer.alloc(20);
    assert.deepEqual(
      await p.callReads([
        [1, "GU", [Buffer.alloc(20), qualified("Z99999")]],
        [2, "GU", [c, qualified(id(5))]],
      ]),
      ["GE", "  "],
    );
    assert.deepEqual(c, row(`${id(5)}FIVE`));
    // Refused before anything runs: a PCB twice, a get hold.
    const q = () => [Buffer.alloc(20), qualified(id(5))];
    await assert.rejects(
      p.callReads([
        [1, "GU", q()],
        [1, "GU", q()],
      ]),
      LibraryError,
    );
    await assert.rejects(
      p.callReads([
        [1, "GHU", q()],
        [2, "GU", q()],
      ]),
      LibraryError,
    );
    await p.terminate();
  }),
);

// Segment CUST of bankdb.dbd in the canonical form of spec schema.md 4.1; its SHA-256 is the
// layout's id (4.2).
const CANONICAL =
  '{"fields":[{"encoding":"char(819)","length":6,"name":"CUSTNO","number":1,"offset":0},' +
  '{"encoding":"char(819)","length":14,"name":"REST","number":2,"offset":6}],' +
  '"length":20,"node_type":"CUST","variants":[]}';
const TEXT = "       01 CUST-REC.\n          05 CUSTNO PIC X(6).\n          05 REST   PIC X(14).\n";
const SOURCE = { kind: "copybook", name: "JSCALLST", text: TEXT };
const LAYOUT = CANONICAL.replace(',"variants"', `,"source":${JSON.stringify(SOURCE)},"variants"`);
const NOSEG = '{"fields":[],"length":4,"node_type":"NOSUCH","variants":[]}';

async function layouts(sys: System, keys: [string, string]): Promise<void> {
  const p = await sys.schedule("READPSB", Runtime.ASCII_BE);
  const n = await p.callLayout(1, LAYOUT);
  assert.ok(n >= 1);
  await assert.rejects(p.callLayout(2, LAYOUT), /PCB/);
  await assert.rejects(p.callLayout(1, NOSEG), LibraryError);
  assert.equal(await p.call(1, "ISRT", row(`${keys[0]}ONE`), [CUST()]), "  ");
  assert.equal(await p.callLayout(1, LAYOUT), n, "the same layout, the same number");
  assert.equal(await p.call(1, "ISRT", row(`${keys[1]}TWO`), [CUST()]), "  ");
  await p.terminate();
}

test("a call site's layout in process", { skip }, () =>
  withStore(async (sys) => {
    await define(sys);
    await layouts(sys, ["P00001", "P00002"]);
  }),
);

test("a call site's layout through a server keeps its source", { skip: skipServer }, async () => {
  const k = `L${process.pid % 1000}`.padEnd(5, "x");
  await withServer((sys) => layouts(sys, [`${k}1`, `${k}2`]));
  // GET /v1/admin/layouts/{id} (spec openapi): the layout with its source and text.
  const sha = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
  const url = new URL(`/v1/admin/layouts/${sha(CANONICAL)}`, process.env.OLIVIADB_SERVER_URL);
  const ca = process.env.OLIVIADB_CA_FILE ? readFileSync(process.env.OLIVIADB_CA_FILE) : undefined;
  const body = await new Promise<string>((resolve, reject) => {
    const get = url.protocol === "https:" ? https.get : http.get;
    get(url, { headers: { authorization: `Token ${process.env.OLIVIADB_ADMIN_KEY}` }, ca }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve(text));
    }).on("error", reject);
  });
  const got = JSON.parse(body) as { sources: { kind: string; name: string; digest: string; text: string }[] };
  const source = got.sources.filter((s) => s.name === "JSCALLST");
  assert.equal(source.length, 1, body);
  assert.deepEqual([source[0].kind, source[0].digest, source[0].text], ["copybook", sha(TEXT), TEXT]);
});

// IMS places the roots of an HDAM database with the module its DBD names in RMNAME= (IMS Database
// Administration, "Determining which randomizing module to use (HDAM and PHDAM only)").
const HDB = `         DBD   NAME=HDB,ACCESS=(HDAM,VSAM),RMNAME=(DFSHDC40,2,5)
         SEGM  NAME=ROOT,PARENT=0,BYTES=12
         FIELD NAME=(RK,SEQ,U),BYTES=4,START=1,TYPE=C
`;
const HPSB = `         PCB   TYPE=DB,DBDNAME=HDB,PROCOPT=A,KEYLEN=4
         SENSEG NAME=ROOT,PARENT=0
         PSBGEN LANG=COBOL,PSBNAME=HPSB
`;

test("an HDAM module is refused until registered", { skip }, async () => {
  for (const module of [undefined, "*", "DFSHDC40"]) {
    await withStore(async (sys) => {
      await sys.define(HDB);
      await sys.define(HPSB);
      if (module) await sys.registerOlvhash1(module);
      const insert = async () => {
        const p = await sys.schedule("HPSB", Runtime.ASCII_BE);
        try {
          return await p.call(1, "ISRT", b("K001DATADATA"), [new Ssa("ROOT").build()]);
        } finally {
          await p.abort();
        }
      };
      if (module) assert.equal(await insert(), "  ", module);
      else {
        const got = await insert().catch((e: Error) => e.message);
        assert.notEqual(got, "  ", "the root is not placed with another module");
        if (got.length > 2) assert.match(got, /DFSHDC40/);
      }
    });
  }
});

const cust = (n: number): [string, Buffer] => [
  "CUST",
  row(`C${String(n).padStart(5, "0")}NAME${String(n).padStart(6, "0")}`),
];
const acct = (a: number): [string, Buffer] => ["ACCT", b(`A${String(a).padStart(3, "0")}\x00\x01\x23\x4c    `)];
const content = (n: number) => Array.from({ length: n }, (_, i) => [cust(i + 1), acct(1), acct(2)]).flat();

test("replace a database's records, check them, read them back", { skip }, () =>
  withStore(async (sys) => {
    await define(sys);
    assert.equal(await sys.replaceRecords("BANKDB", content(3)), 9);
    assert.deepEqual(await sys.exportRecords("BANKDB"), content(3));
    // Two roots with one unique key, a dependent without its parent, no such segment.
    for (const bad of [[cust(1), cust(1)], [acct(1)], [["NOSUCH", Buffer.alloc(20)] as [string, Buffer]]]) {
      await assert.rejects(sys.replaceRecords("BANKDB", bad), LibraryError);
      await assert.rejects(sys.checkRecords("BANKDB", bad), LibraryError);
      assert.deepEqual(await sys.exportRecords("BANKDB"), content(3), "the old content stays");
    }
    await assert.rejects(sys.replaceRecords("NOSUCHDB", content(1)), LibraryError);
    assert.equal(await sys.checkRecords("BANKDB", content(7)), 21);
    assert.deepEqual(await sys.exportRecords("BANKDB"), content(3));
    // A scheduled program sees the new content on its next call.
    const p = await sys.schedule("READPSB", Runtime.ASCII_BE);
    const io = Buffer.alloc(20);
    assert.equal(await p.call(1, "GU", io, [qualified("C00001")]), "  ");
    assert.equal(await sys.replaceRecords("BANKDB", [cust(7)]), 1);
    assert.equal(await p.call(1, "GU", io, [qualified("C00001")]), "GE");
    assert.equal(await p.call(1, "GU", io, [qualified("C00007")]), "  ");
    await p.terminate();
    assert.equal(await sys.replaceRecords("BANKDB", []), 0);
    assert.deepEqual(await sys.exportRecords("BANKDB"), []);
  }),
);
