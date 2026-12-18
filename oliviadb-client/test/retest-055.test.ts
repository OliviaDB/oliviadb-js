// SPDX-License-Identifier: Apache-2.0
// Fixes of the 0.5.4 retest. Expected values follow from the contract, not from this client's output:
// the erased CHANGE frame of a 0.5.2 server (67 bytes, ends at `parent`, native-protocol.md 6.2 of that
// release) is an erasure (OliviaDB/oliviadb#308); the watch is refused when it is called and names the
// codegen release with `.any()` (#311); an empty patch is refused as the Rust client does (#338); RFC 3339
// section 5.6 offsets are normalised to UTC (#341); `PlainDate` is made from checked factories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Instant, Path, PlainDate, V, changeOf, decode, type CanUpdate, type CanWatch } from "../src/dsl.ts";
import { Change } from "../src/native.ts";

function lp(s: string): number[] {
  const b = [...Buffer.from(s)];
  assert.ok(b.length < 128);
  return [b.length, ...b];
}

// A 0.5.2 frame: flags, position, version, op delete, 16 byte id, the (empty) parent. Nothing after.
function oldErasedFrame(flags: number): Uint8Array {
  return Uint8Array.from([
    flags,
    ...lp("agg_77_0"),
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    77,
    3,
    ...new Array(16).fill(0xab),
    ...lp(""),
  ]);
}

test("the erased CHANGE frame of a 0.5.2 server decodes as an erasure (#308)", () => {
  for (const flags of [0, 4]) {
    const j = new Change(oldErasedFrame(flags), new Map() as never).toJson() as Record<string, unknown>;
    assert.deepEqual([j.op, j.erased, j.path, j.position], ["delete", true, "", "agg_77_0"]);
    assert.equal("before" in j || "after" in j, false);
  }
});

test("a typed change tells an erasure from a delete (#308)", () => {
  const erased = new Change(oldErasedFrame(0), new Map() as never).toJson();
  const c = changeOf<unknown>(erased, {});
  assert.equal(c.erased, true);
  assert.equal(c.op, "delete");
  assert.equal(c.before, undefined);
  const plain = changeOf<unknown>(
    { key: "k", position: "p", path: "Customer/C1", type: "Customer", op: "delete", version: 7 },
    { Customer: ["Customer", {} as never] },
  );
  assert.equal(plain.erased, false);
});

function watched(path: Path): CanWatch<unknown> {
  return { path, watchTypes: () => ({}) } as unknown as CanWatch<unknown>;
}

test("a watch that cannot match is refused when watchStream or changes is called (#311)", () => {
  const fetch: typeof globalThis.fetch = async () => new Response("{}", { status: 200 });
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const literal = watched(Path.root("Customer").level("*").child("Account").level("%2A").child("Posting"));
  // Thrown by the call itself, before any next().
  assert.throws(() => db.watchStream(literal), /0\.5\.4/);
  assert.throws(() => db.changes(literal), RangeError);
});

const account = {
  type: "Account",
  layout: "sha256:00",
  numbered: [],
  key: { number: { name: "number", conv: V.str, required: true } },
  twin: false,
  fields: { balance: { name: "balance", conv: V.int, required: true } },
  writable: ["balance"],
  children: {},
  decl: { balance: { name: "balance", conv: V.int, required: true } },
} as never;

test("an empty update is refused, as in the Rust client (#338)", async () => {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    sent.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
    return new Response(JSON.stringify({ version: 8, results: [] }), { status: 200 });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const node = { type: account, path: Path.root("Account").key("a") } as unknown as CanUpdate<
    object,
    { set?: { balance?: bigint } }
  >;
  await assert.rejects(db.update(node, {}), /no field/);
  await assert.rejects(db.update(node, { set: {} }), /no field/);
  await assert.rejects(
    db.txn((t) => {
      t.update(node, { set: {} });
    }),
    /no field/,
  );
  assert.equal(sent.length, 0, "nothing is sent");
});

test("a patch that sets and adds the same field is refused before it is sent (#338)", async () => {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    sent.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
    return new Response(JSON.stringify({ version: 8, results: [] }), { status: 200 });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const node = { type: account, path: Path.root("Account").key("a") } as unknown as CanUpdate<
    object,
    { set?: { balance?: bigint }; add?: { balance?: bigint } }
  >;
  await assert.rejects(
    db.update(node, { set: { balance: 1n }, add: { balance: 2n } }),
    /balance is both set and added/,
  );
  await assert.rejects(
    db.txn((t) => {
      t.update(node, { set: { balance: 1n }, add: { balance: 2n } });
    }),
    /balance is both set and added/,
  );
  assert.equal(sent.length, 0, "nothing is sent");
});

test("Instant.parse accepts RFC 3339 offsets and normalises them to UTC (#341)", () => {
  const z = Instant.parse("2026-12-16T08:00:00Z");
  assert.ok(Instant.parse("2026-12-16T10:00:00+02:00").equals(z));
  assert.ok(Instant.parse("2026-12-16T02:30:00.000000-05:30").equals(z));
  assert.equal(Instant.parse("2026-12-16T01:00:00+02:00").toString(), "2026-12-15T23:00:00.000000Z");
  for (const bad of [
    "2026-12-16T10:00:00+24:00",
    "2026-12-16T10:00:00+02:60",
    "2026-12-16T10:00:00+0200",
    "2026-12-16T10:00:00",
  ])
    assert.throws(() => Instant.parse(bad), /timestamp/, bad);
});

test("PlainDate has checked factories; the epoch-days constructor stays working (#341)", () => {
  assert.equal(PlainDate.of(2026, 12, 16).toString(), "2026-12-16");
  assert.equal(PlainDate.parse("2026-12-16").toString(), "2026-12-16");
  assert.throws(() => PlainDate.of(2026, 2, 31), RangeError);
  assert.equal(PlainDate.fromEpochDays(11017).toString(), "2000-03-01");
  // The raw constructor is private, in its type and at run time (OliviaDB/oliviadb#341).
  // @ts-expect-error the constructor is private
  assert.throws(() => new PlainDate(2026), TypeError);
  // @ts-expect-error the constructor is private
  assert.throws(() => new PlainDate(11017), /no public constructor/);
});

test("code of a newer schema reads an optional field a v3 server lacks as undefined, not '' (#316)", () => {
  // Generated for v4: `tier` (field 2) is optional and new; the node was written with the v3 layout.
  const v4 = {
    type: "Customer",
    layout: "sha256:v4",
    numbered: [
      [1, "name", "string(80)"],
      [2, "tier", "string(10)"],
    ],
    key: { id: { name: "id", conv: V.str, required: true } },
    twin: false,
    fields: {
      name: { name: "name", conv: V.str, required: true },
      tier: { name: "tier", conv: V.str, required: false, optional: true },
    },
    writable: ["name", "tier"],
    children: {},
    decl: {
      name: { name: "name", conv: V.str, required: true },
      tier: { name: "tier", conv: V.str, required: false, optional: true },
    },
  } as never;
  const layouts = { fields: (id: string) => (id === "sha256:v3" ? [[1, "name", "string(80)"]] : undefined) } as never;
  const node = { type: "Customer", layout: "sha256:v3", key: { id: "C1" }, fields: { name: "Ann" } };
  const c = decode<{ name: string; tier?: string | null }>(v4, node, layouts);
  assert.equal(c.name, "Ann");
  assert.ok(c.tier === undefined || c.tier === null, `tier is ${JSON.stringify(c.tier)}`);
});
