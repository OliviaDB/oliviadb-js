// SPDX-License-Identifier: Apache-2.0
// Code-first schemas (src/schema.ts): the builder emits the .olv text, which `oliviadb schema check`
// accepts, a server deploys, `oliviadb codegen` turns back into equivalent models, and whose
// incompatible changes are refused. The expected text (test/fixtures/bank.olv) is the canonical
// layout of `oliviadb schema fmt`, written out by hand. The CLI and the server come from
// OLIVIADB_CLI and OLIVIADB_SERVER_BIN (tools/test-server.sh sets them); the tests that need them
// are skipped without them, or fail with OLIVIADB_REQUIRE_CLI=1.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregate, child, f, k, schema, SchemaError, t, type Schema } from "../src/schema.ts";
import { DEV_DEPLOY_ENV, DeployRefused, deployDev, main as schemaCliMain, plan } from "../src/schema-tools.ts";

const CLI = process.env.OLIVIADB_CLI;
const SERVER = process.env.OLIVIADB_SERVER_BIN;
const REQUIRE = process.env.OLIVIADB_REQUIRE_CLI === "1";
const skip = !CLI || !SERVER ? "OLIVIADB_CLI / OLIVIADB_SERVER_BIN not set" : false;
if (skip && REQUIRE) throw new Error("OLIVIADB_CLI and OLIVIADB_SERVER_BIN are required (OLIVIADB_REQUIRE_CLI=1)");

const tmp = mkdtempSync(join(tmpdir(), "olv-test-"));
const procs: ChildProcess[] = [];
after(async () => {
  // Wait for the servers to exit before removing their directory: a server still flushing
  // on SIGTERM writes files while rmSync walks the tree (ENOTEMPTY under load).
  await Promise.all(
    procs.map(
      (p) =>
        new Promise<void>((done) => {
          if (p.exitCode !== null || p.signalCode !== null) return done();
          const t = setTimeout(() => {
            p.kill("SIGKILL");
            done();
          }, 10_000);
          p.once("exit", () => {
            clearTimeout(t);
            done();
          });
          p.kill("SIGTERM");
        }),
    ),
  );
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function bank(version = 1): Schema {
  const Txn = child("Txn", {
    key: [k("posted", t.timestamp, { desc: true }), k("seq", t.int32)],
    fields: { amount: f(1, t.decimal(18, 2)) },
  });
  const Account = child("Account", {
    key: [k("number", t.string(20))],
    unique: true,
    fields: {
      currency: f(1, t.string(3)),
      balance: f(2, t.decimal(18, 2)),
      status: f(3, t.enum({ open: "O", closed: "C" })),
    },
    children: [Txn],
  });
  const Note = child("Note", { ordered: true, fields: { text: f(1, t.text) } });
  const Customer = aggregate("Customer", {
    key: [k("id", t.string(12))],
    fields: {
      name: f(1, t.string(80), { pii: "name", label: "Full name" }),
      email: f(2, t.string(120)),
      joined: f(3, t.date),
    },
    children: [Account, Note],
  });
  return schema("bank", version, {
    aggregates: [Customer],
    indexes: [{ name: "customer_by_email", on: Customer, fields: ["email"], unique: true }],
    profiles: [
      {
        name: "app",
        service: "bank-app",
        settings: ["consistency strong", "txn scope cross max 4 records"],
        grants: [
          "get Customer/{id}/**",
          "list Customer limit 100",
          "insert Customer",
          "lookup customer_by_email -> Customer",
        ],
      },
    ],
  });
}

const run = (...args: string[]) => spawnSync(CLI!, args, { encoding: "utf8" });
const write = (name: string, text: string): string => {
  const p = join(tmp, name);
  writeFileSync(p, text);
  return p;
};

test("the builder emits the reference text", () => {
  assert.equal(bank().olv(), readFileSync(new URL("./fixtures/bank.olv", import.meta.url), "utf8"));
});

test("an optional field is written with the keyword after its type", () => {
  const s = schema("x", 1, {
    aggregates: [
      aggregate("A", {
        key: [k("id", t.string(4))],
        fields: { nick: f(1, t.string(20), { optional: true, pii: true }), name: f(2, t.text, { optional: false }) },
      }),
    ],
  });
  // docs/schema-language.md "Optional fields": `2 phone: string(20) optional`; the keyword follows the type.
  assert.match(s.olv(), /^ {2}1 nick: string\(20\) optional pii$/m);
  assert.match(s.olv(), /^ {2}2 name: text$/m);
});

test("an index on a type outside the schema is refused", () => {
  const stray = child("Stray", { ordered: true, fields: { x: f(1, t.text) } });
  const s = schema("x", 1, {
    aggregates: [aggregate("A", { ordered: true, fields: { y: f(1, t.text) } })],
    indexes: [{ name: "i", on: stray, fields: ["x"] }],
  });
  assert.throws(() => s.olv(), /index on Stray: not a type of this schema/);
});

test("check and fmt accept the emitted text unchanged", { skip }, () => {
  const file = write("bank.olv", bank().olv());
  const r = run("schema", "check", file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 aggregates, 1 indexes, 1 profiles/);
  assert.equal(run("schema", "fmt", file).stdout, bank().olv());
});

test("codegen gives models with the same fields", { skip }, () => {
  const file = write("rt.olv", bank().olv());
  const out = join(tmp, "gen");
  mkdirSync(out);
  const r = run("codegen", file, "--lang", "ts", "--out", out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const src = readFileSync(join(out, "bank.ts"), "utf8");
  const extra = new Set(["path", "isTree", "ordinal", "accounts", "txns", "notes"]);
  const fieldsOf = (name: string): string[] => {
    const m = new RegExp(`export interface ${name} \\{([^}]*)\\}`).exec(src);
    assert.ok(m, `no interface ${name}`);
    return [...m[1].matchAll(/^ {2}(\w+)\??:/gm)].map((x) => x[1]).filter((n) => !extra.has(n));
  };
  assert.deepEqual(fieldsOf("Customer").sort(), ["email", "id", "joined", "name"]);
  assert.deepEqual(fieldsOf("Account").sort(), ["balance", "currency", "number", "status"]);
  assert.deepEqual(fieldsOf("Txn").sort(), ["amount", "posted", "seq"]);
  assert.deepEqual(fieldsOf("Note"), ["text"]);
  assert.match(src, /export type AccountStatus = "open" \| "closed";/);
});

test("plan accepts a compatible change and refuses an incompatible one", { skip }, () => {
  const deployed = write("deployed.olv", bank().olv());
  const ok = plan(bank(2), deployed, CLI);
  assert.equal(ok.code, 0, ok.text);
  assert.match(ok.text, /plan accepted/);
  const wide = write("wide.olv", bank(2).olv().replace("key id: string(12)", "key id: string(20)"));
  const bad = run("schema", "plan", wide, "--against", deployed);
  assert.equal(bad.status, 3, bad.stdout);
});

test("the development deploy is off by default and refuses an incompatible change", { skip }, () => {
  const target = join(tmp, "dev.olv");
  delete process.env[DEV_DEPLOY_ENV];
  assert.throws(() => deployDev(bank(), target, { oliviadb: CLI }), /dev auto-deploy is off/);
  assert.throws(() => existsFile(target), { code: "ENOENT" });
  process.env[DEV_DEPLOY_ENV] = "1";
  try {
    assert.equal(deployDev(bank(), target, { oliviadb: CLI }), true);
    assert.equal(deployDev(bank(), target, { oliviadb: CLI }), false);
    assert.equal(deployDev(bank(2), target, { oliviadb: CLI }), true);
    const before = readFileSync(target, "utf8");
    assert.match(before, /version 2/);
    const broken: Schema = {
      ...bank(3),
      olv: () => before.replace("version 2", "version 3").replace("string(12)", "string(20)"),
    };
    assert.throws(() => deployDev(broken, target, { oliviadb: CLI }), DeployRefused);
    assert.equal(readFileSync(target, "utf8"), before);
  } finally {
    delete process.env[DEV_DEPLOY_ENV];
  }
});

function existsFile(p: string): void {
  readFileSync(p);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function start(dir: string, text: string): Promise<{ proc: ChildProcess; port: number; log: () => string }> {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "schema.olv"), text);
  const hash = spawnSync(SERVER!, ["--hash-key", "k"], { encoding: "utf8" }).stdout.trim();
  const port = await freePort();
  writeFileSync(
    join(dir, "c.json"),
    JSON.stringify({
      listen: `127.0.0.1:${port}`,
      dir: join(dir, "data"),
      schema: join(dir, "schema.olv"),
      api_keys: [{ sha256: hash, tenant: "acme", principal: "bank-app", profiles: ["read", "memory", "admin"] }],
    }),
  );
  const proc = spawn(SERVER!, ["--config", join(dir, "c.json")], { cwd: dir });
  procs.push(proc);
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  return { proc, port, log: () => log };
}

const exited = (p: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => (p.exitCode !== null ? resolve(p.exitCode) : p.once("exit", resolve)));

async function ready(s: { proc: ChildProcess; port: number }): Promise<boolean> {
  for (let i = 0; i < 300 && s.proc.exitCode === null; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${s.port}/readyz`);
      if (r.ok) return true;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return false;
}

test("a server deploys the emitted schema and refuses an incompatible one", { skip }, async () => {
  const dir = join(tmp, "srv");
  const a = await start(dir, bank().olv());
  assert.ok(await ready(a), a.log());
  a.proc.kill("SIGTERM");
  await exited(a.proc);
  // The same data directory with a key part widened: the server does not start.
  const b = await start(dir, bank(2).olv().replace("key id: string(12)", "key id: string(20)"));
  assert.notEqual(await exited(b.proc), 0);
  assert.match(b.log(), /cannot replace the deployed schema/);
  // A compatible change (a version up) starts.
  const c = await start(dir, bank(2).olv());
  assert.ok(await ready(c), c.log());
});

test("numbers may be left to the lock file", () => {
  // schema.md 4.22: `name: type`, `renamed from`, `removed`.
  const a = aggregate("A", {
    key: [k("id", t.string(4))],
    removed: ["memo"],
    fields: { full: f(t.string(8), { renamedFrom: "name" }), born: f(t.date, { optional: true }) },
  });
  assert.equal(
    schema("s", 1, { aggregates: [a] }).olv(),
    "schema s version 1\n\naggregate A {\n  key id: string(4)\n  removed memo\n" +
      "  full: string(8) renamed from name\n  born: date optional\n}\n",
  );
});

test("emits the shared conformance fixture in schema fmt layout", () => {
  const Account = child("Account", {
    key: [k("number", t.string(20))],
    unique: true,
    fields: {
      balance: f(1, t.decimal(18, 2)),
      opened: f(2, t.date),
      updated: f(3, t.timestamp),
    },
  });
  const Customer = aggregate("Customer", {
    key: [k("id", t.string(12))],
    history: "7y",
    subject: "id",
    fields: {
      name: f(1, t.string(80), { pii: "name", label: "Full name" }),
      active: f(2, t.bool),
      email: f(3, t.string(120), { optional: true }),
      status: f(4, t.enum({ active: "A", closed: "C" })),
      Größe: f(5, t.int32),
    },
    children: [Account],
  });
  const s = schema("conformance", 1, {
    aggregates: [Customer],
    indexes: [
      { name: "customer_by_email", on: Customer, fields: ["email"], unique: true },
      { name: "account_by_opened", on: Account, fields: ["opened desc"], async: true },
    ],
    profiles: [
      {
        name: "app",
        service: "app",
        grants: ["get Customer/{id}/**", "list Customer limit 50"],
      },
    ],
  });
  const expected = readFileSync(new URL("./fixtures/conformance.olv", import.meta.url), "utf8");
  assert.equal(s.olv(), expected);
  if (CLI) {
    const file = write("conformance.olv", s.olv());
    const chk = run("schema", "check", file);
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    assert.equal(run("schema", "fmt", file).stdout, expected);
  }
});

test("builder validates duplicate numbers, fractional numbers, unknown types, and duplicate keys", () => {
  assert.throws(() => f(2.5, t.int32), SchemaError);
  assert.throws(() => f(0, t.int32), SchemaError);
  assert.throws(
    () =>
      schema("dup", 1, {
        aggregates: [
          aggregate("Dup", {
            key: [k("id", t.string(4))],
            fields: { a: f(1, t.string(3)), b: f(1, t.int32) },
          }),
        ],
      }).olv(),
    /field number 1 used twice/,
  );
  assert.throws(
    () =>
      schema("badtype", 1, {
        aggregates: [
          aggregate("Bad", {
            key: [k("id", t.string(4))],
            fields: { x: f(1, "strng(3)") },
          }),
        ],
      }).olv(),
    /unknown or malformed schema type/,
  );
  assert.throws(
    () =>
      schema("dupkey", 1, {
        aggregates: [
          aggregate("Bad", {
            key: [k("id", t.string(4)), k("id", t.string(4))],
          }),
        ],
      }).olv(),
    /duplicate key part id/,
  );
});

test("CLI handles --help, -h, unknown flags, model errors, and missing OLIVIADB_CLI cleanly", async () => {
  assert.equal(await schemaCliMain(["--help"]), 0);
  assert.equal(await schemaCliMain(["-h"]), 0);
  assert.equal(await schemaCliMain(["--bogus"]), 2);
  assert.equal(await schemaCliMain(["-x"]), 2);
  assert.equal(await schemaCliMain([]), 2);
  assert.equal(await schemaCliMain([join(tmp, "does-not-exist.ts")]), 1);
  // Missing OLIVIADB_CLI exits 1 without throwing.
  const okMod = write(
    "ok-cli-test.mjs",
    `export default { name: "x", version: 1, aggregates: [], indexes: [], profiles: [], olv() { return "schema x version 1\\n"; } };\n`,
  );
  const prev = process.env.OLIVIADB_CLI;
  process.env.OLIVIADB_CLI = "/nonexistent/oliviadb-bin";
  try {
    assert.equal(await schemaCliMain([okMod, "--plan", write("dep-cli.olv", "schema x version 1\n")]), 1);
  } finally {
    if (prev === undefined) delete process.env.OLIVIADB_CLI;
    else process.env.OLIVIADB_CLI = prev;
  }
});

test("a keyed child that says neither unique nor duplicate is named when the schema is emitted", () => {
  const said = (mark: { unique?: boolean; duplicate?: boolean }) => {
    const order = child("Order", { key: [k("number", t.string(8))], fields: {}, ...mark });
    const shop = aggregate("Shop", { key: [k("id", t.string(8))], fields: {}, children: [order] });
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => void warnings.push(m);
    try {
      return { text: schema("twins", 1, { aggregates: [shop] }).olv(), warnings };
    } finally {
      console.warn = warn;
    }
  };
  const neither = said({});
  assert.match(neither.text, /child Order \[number: string\(8\)\] duplicate \{/);
  assert.deepEqual(neither.warnings, [
    "Shop/Order: says neither unique nor duplicate; 0.7 emits duplicate, 0.8 will emit unique; write the one you mean",
  ]);
  assert.deepEqual(said({ unique: true }).warnings, []);
  assert.deepEqual(said({ duplicate: true }).warnings, []);
});
