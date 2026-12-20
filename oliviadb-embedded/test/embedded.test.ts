// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#212: the aggregates in the Node.js process through the N-API addon. The expected
// answers follow from the schema below and the documented routes (docs/network-api.md of the core
// repository): a created node is 201 and reads back, a node of another tenant is 404, a field outside the
// profile's grant is 403 and is the error the HTTP client throws. With OLIVIADB_REQUIRE_EMBEDDED=1 (CI) a
// missing library fails the tests instead of skipping them.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ForbiddenError, NotFoundError } from "@olivia-db/client";
import { Db, GET, NodePath, Path, V, type CanGet, type FieldDef, type ModelType } from "@olivia-db/client/dsl";
import { Embedded, EmbeddedError, available } from "../src/index.ts";

const SCHEMA = `schema ledger version 1
aggregate Shelf {
  key id: string(4)
  1 count: int32
  2 label: string(20)
  3 note: string(20)
}
profile svc for service "svc" {
  txn scope cross
  get Shelf/{id}
  insert Shelf
  update Shelf/{id} fields(count, label)
  list Shelf limit 50
}
`;

const required = process.env.OLIVIADB_REQUIRE_EMBEDDED === "1";
const skip = !required && !available() ? "the embedded library is not found (OLIVIADB_EMBEDDED_LIB)" : false;

interface Shelf {
  id: string;
  count: number;
  label: string;
}
const f = (name: string, conv: FieldDef["conv"]): FieldDef => ({ name, conv, required: true });
const SHELF: ModelType<Shelf> = {
  type: "Shelf",
  layout: "sha256:00",
  // The writer layout of the schema above, by field number: the answer names its own layout hash.
  numbered: [
    [1, "count", "int32"],
    [2, "label", "string(20)"],
    [3, "note", "string(20)"],
  ],
  key: { id: f("id", V.str) },
  twin: false,
  fields: { count: f("count", V.int), label: f("label", V.str) },
  children: {},
  decl: { count: f("count", V.int), label: f("label", V.str) },
  writable: ["count", "label"],
};
class ShelfPath extends NodePath<Shelf> implements CanGet<Shelf> {
  readonly [GET] = true as const;
}

test("the engine is available when the tests are required to run", { skip: false }, () => {
  if (required) assert.ok(available(), "OLIVIADB_REQUIRE_EMBEDDED=1 and the embedded library is not found");
});

test("requests are answered as the server answers and tenants are apart", { skip }, async () => {
  const store = Embedded.open(SCHEMA);
  try {
    const a = store.freshTenant("svc");
    const b = store.freshTenant("svc");
    assert.notEqual(a.tenant, b.tenant);
    const fields = { count: 1, label: "x", note: "n" };
    assert.equal(a.exchange("POST", "/v1/aggregates/Shelf/A1", { fields }).status, 201);
    const read = await a.request<{ fields: { count: number } }>("GET", "/v1/aggregates/Shelf/A1");
    assert.equal(read.fields.count, 1);
    await assert.rejects(b.request("GET", "/v1/aggregates/Shelf/A1"), (e: unknown) => {
      assert.ok(e instanceof NotFoundError);
      assert.equal(e.status, 404);
      return true;
    });
    await assert.rejects(
      a.request("PATCH", "/v1/aggregates/Shelf/A1", { fields: { note: "y" } }),
      (e: unknown) => e instanceof ForbiddenError && e.status === 403,
    );
  } finally {
    store.close();
  }
});

test("the typed Db runs over the embedded client", { skip }, async () => {
  const store = Embedded.open(SCHEMA);
  try {
    const c = store.freshTenant("svc");
    await c.request("POST", "/v1/aggregates/Shelf/B2", { fields: { count: 7, label: "typed", note: "n" } });
    const s = await new Db(c).get(new ShelfPath(Path.root("Shelf").key("B2"), SHELF));
    assert.deepEqual([s.id, s.count, s.label], ["B2", 7, "typed"]);
  } finally {
    store.close();
  }
});

test("NDJSON fixtures load and a bad line is an error", { skip }, async () => {
  const store = Embedded.open(SCHEMA);
  try {
    const c = store.freshTenant("svc");
    const n = c.loadNdjson('{"op":"insert","path":"Shelf/C3","fields":{"count":3,"label":"n","note":"m"}}\n');
    assert.equal(n, 1);
    const v = await c.request<{ fields: { label: string } }>("GET", "/v1/aggregates/Shelf/C3");
    assert.equal(v.fields.label, "n");
    assert.throws(() => c.loadNdjson("{not json}\n"), EmbeddedError);
  } finally {
    store.close();
  }
});

test("a refused schema and a closed store are errors", { skip }, () => {
  assert.throws(() => Embedded.open("schema"), EmbeddedError);
  const store = Embedded.open(SCHEMA);
  const c = store.freshTenant("svc");
  store.close();
  store.close(); // twice does nothing
  assert.throws(() => c.exchange("GET", "/v1/aggregates/Shelf/A1"), /closed/);
});

// OliviaDB/oliviadb#622: a store that is not closed does not outlive the process.
const stores = (pid: number): string[] =>
  readdirSync(tmpdir()).filter((n) => new RegExp(`^oliviadb-embedded-${pid}-\\d+$`).test(n));

test("a store left open is closed when the process ends", { skip }, () => {
  const lib = process.env.OLIVIADB_EMBEDDED_LIB;
  const script = `
    import { Embedded } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
    Embedded.open(${JSON.stringify(SCHEMA)}).freshTenant("svc");`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, ...(lib ? { OLIVIADB_EMBEDDED_LIB: lib } : {}) },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(stores(r.pid), []);
});

test("open removes the stores of processes that are gone, once they are idle, and no others", { skip }, () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid; // a pid that ran and ended
  const make = (name: string, ageMs: number): string => {
    const d = join(tmpdir(), name);
    mkdirSync(d);
    writeFileSync(join(d, "f"), "x");
    const t = new Date(Date.now() - ageMs);
    utimesSync(d, t, t);
    return d;
  };
  const tag = process.pid + "0";
  const idleDead = make(`oliviadb-embedded-${dead}-${tag}`, 3600_000);
  const recentDead = make(`oliviadb-embedded-${dead}-${tag}1`, 1000);
  const other = make(`oliviadb-embedded-lib-${tag}`, 3600_000);
  // A store in use is one whose owner lock its process holds (the core library's sweep, OliviaDB/oliviadb#622):
  // a real open store, not written for an hour, must survive the next open.
  const mine = `oliviadb-embedded-${process.pid}-`;
  const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith(mine)));
  const held = Embedded.open(SCHEMA);
  const heldDir = readdirSync(tmpdir())
    .filter((n) => n.startsWith(mine) && !before.has(n))
    .map((n) => join(tmpdir(), n));
  assert.equal(heldDir.length, 1, "the open store has one directory");
  const old = new Date(Date.now() - 3600_000);
  utimesSync(heldDir[0], old, old);
  try {
    Embedded.open(SCHEMA).close();
    assert.equal(existsSync(idleDead), false, "a gone process's idle store is removed");
    assert.equal(existsSync(recentDead), true, "a recent one may be in use from another PID namespace");
    assert.equal(existsSync(heldDir[0]), true, "a running process's store stays");
    assert.equal(existsSync(other), true, "what is not a store stays");
  } finally {
    held.close();
    for (const d of [idleDead, recentDead, other]) rmSync(d, { recursive: true, force: true });
  }
});
