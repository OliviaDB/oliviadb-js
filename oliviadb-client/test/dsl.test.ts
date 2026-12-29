// SPDX-License-Identifier: Apache-2.0
// The typed layer's runtime without a server: values as the network API writes them
// (docs/network-api.md, "Values"), paths as spec/path-keys.md encodes them, and decoding by the
// tables generated code gives (a layout other than the generated one is read by field number, a conflicting one is
// SchemaMismatchError;
// a field the answer does not show is a DecodeError naming it, never a default). The typed code
// against a live server is tested in the core (tests/codegen_ts.rs).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DecodeError,
  Decimal,
  Instant,
  Path,
  PlainDate,
  SchemaMismatchError,
  NeedLayout,
  V,
  adapt,
  compatible,
  decode,
  defaultOf,
  encodeFields,
  changeOf,
  cutsOf,
  twinSuffix,
  type FieldDef,
  type ModelType,
} from "../src/dsl.ts";

test("decimals, dates and timestamps as the network API writes them", () => {
  const d = Decimal.parse("-12.50");
  assert.deepEqual([d.unscaled, d.scale], [-1250n, 2]);
  assert.equal(d.toString(), "-12.50");
  assert.ok(d.equals(Decimal.parse("-12.5")));
  assert.equal(d.neg().toString(), "12.50");
  assert.equal(Decimal.parse("0.05").toString(), "0.05");
  assert.equal(Decimal.parse("1.5").add(Decimal.parse("-0.25")).toString(), "1.25");
  assert.throws(() => Decimal.parse("1.2.3"), DecodeError);
  assert.throws(() => Decimal.parse(""), DecodeError);
  // 2000-03-01 is day 11017 (30 years of 365 days and 7 leap days, then 59 + 1 days of 2000).
  assert.equal(PlainDate.of(2000, 3, 1).days, 11017);
  assert.equal(PlainDate.parse("2000-03-01").days, 11017);
  assert.equal(PlainDate.fromEpochDays(11017).toString(), "2000-03-01");
  assert.equal(PlainDate.fromEpochDays(-1).toString(), "1969-12-31");
  const t = Instant.parse("1970-01-02T00:00:01.5Z");
  assert.equal(t.micros, 86_401_500_000n);
  assert.equal(t.toString(), "1970-01-02T00:00:01.500000Z");
  assert.equal(new Instant(-1n).toString(), "1969-12-31T23:59:59.999999Z");
});

test("paths encode key parts", () => {
  // spec/path-keys.md: parts percent-encoded and joined by ","; "~" then the ordinal.
  const p = Path.root("Customer").key("C 4/x").child("Txn").key(Instant.parse("2026-01-02T03:04:05Z"), 1);
  assert.equal(p.text, "Customer/C%204%2Fx/Txn/2026-01-02T03:04:05.000000Z,1");
  assert.equal(Path.root("Customer").key("C1").child("Note").level("").ordinal("02").text, "Customer/C1/Note/~02");
  assert.equal(twinSuffix({ ord: "0a" }) + twinSuffix({ at: 2 }), "~0a@2");
});

interface Account {
  number: string;
  balance: Decimal;
  kind: { kind: "a"; x: string } | { kind: "b" };
}
const f = (name: string, conv: FieldDef["conv"], required = true): FieldDef => ({ name, conv, required });
const kind: FieldDef = {
  ...f("kind", V.oneOf(["a", "b"] as const)),
  cases: { a: { x: f("x_val", V.str) }, b: {} },
};
const ACCOUNT: ModelType<Account> = {
  type: "Customer/Account",
  layout: "sha256:aa",
  numbered: [
    [1, "balance", "decimal(18,2)"],
    [2, "kind", '{"enum":[{"name":"a","value":"A"},{"name":"b","value":"B"}]}'],
    [3, "x_val", "string(4)"],
    [5, "memo", "string(10)"],
  ],
  key: { number: f("number", V.str) },
  twin: false,
  fields: { balance: f("balance", V.dec), kind },
  children: {},
  decl: { balance: f("balance", V.dec), kind },
  writable: ["balance", "kind"],
};

test("a node of another layout is a schema mismatch; a missing field an error naming it", () => {
  const v = {
    type: "Account",
    layout: "sha256:aa",
    key: { number: "1" },
    fields: { balance: "1.00", kind: "a", x_val: "y" },
  };
  const a = decode(ACCOUNT, v);
  assert.equal(a.number, "1");
  assert.ok(a.balance.equals(new Decimal(100n, 2)));
  assert.deepEqual(a.kind, { kind: "a", x: "y" });
  assert.throws(() => decode(ACCOUNT, { ...v, layout: "sha256:bb" }), SchemaMismatchError);
  assert.throws(
    () => decode(ACCOUNT, { ...v, fields: { kind: "b" } }),
    (e: unknown) => e instanceof DecodeError && e.message.includes("Account.balance"),
  );
  // A masked value is not of the field's type.
  assert.throws(() => decode(ACCOUNT, { ...v, fields: { ...v.fields, balance: "****" } }), DecodeError);
});

test("a patch writes a discriminator with its case's fields", () => {
  assert.deepEqual(encodeFields(ACCOUNT.decl, { kind: { kind: "a", x: "z" }, balance: Decimal.parse("2.5") }), {
    kind: "a",
    x_val: "z",
    balance: "2.5",
  });
});

test("a change record decodes each side", () => {
  // docs/network-api.md, "Change stream": before and after are the node's fields, the record
  // names its type, node key and layout.
  const v = {
    key: "k1",
    position: "agg_7",
    path: "Customer/C1/Account/A1",
    type: "Account",
    op: "replace",
    version: 7,
    node_key: { number: "A1" },
    before: { balance: "1.00", kind: "b" },
    after: { balance: "2.00", kind: "b" },
    layout: "sha256:aa",
  };
  type C = { type: "Account"; node: Account };
  const c = changeOf<C>(v, { Account: ["Account", ACCOUNT] });
  assert.deepEqual(
    [c.op, c.before?.node.balance.toString(), c.after?.node.balance.toString()],
    ["replace", "1.00", "2.00"],
  );
  assert.equal(c.outcome, "updated");
  const d = changeOf<C>({ ...v, op: "delete", after: undefined }, { Account: ["Account", ACCOUNT] });
  assert.equal(d.after, undefined);
  assert.throws(() => changeOf<C>({ ...v, type: "Card" }, { Account: ["Account", ACCOUNT] }), DecodeError);
});

test("a node of an older layout is read by field number; a conflicting type is a mismatch naming it", () => {
  // Written: balance under an older name, kind with one member less, a field the model lacks; the
  // model adds field 5 (spec/schema.md 4.5: a new field reads as its type's default).
  const written = [
    [1, "bal", "decimal(18,2)"],
    [2, "kind", '{"enum":[{"name":"a","value":"A"}]}'],
    [3, "x_val", "string(4)"],
    [4, "gone", "text"],
  ] as const;
  const layouts = { fields: (id: string) => (id === "sha256:old" ? written : null) };
  const v = {
    type: "Account",
    layout: "sha256:old",
    key: { number: "1" },
    fields: { bal: "1.00", kind: "a", x_val: "y", gone: "z" },
  };
  assert.deepEqual(adapt(ACCOUNT, v, layouts).fields, { balance: "1.00", kind: "a", x_val: "y", memo: "" });
  assert.ok(decode(ACCOUNT, v, layouts).balance.equals(new Decimal(100n, 2)));
  // Not fetched yet: the caller fetches it and decodes again.
  assert.throws(() => decode(ACCOUNT, v, { fields: () => undefined }), NeedLayout);
  // Unknown to the connection: a mismatch, never a guess.
  assert.throws(() => decode(ACCOUNT, { ...v, layout: "sha256:other" }, layouts), SchemaMismatchError);
  const conflict = { fields: () => [[1, "balance", "decimal(18,3)"]] as const };
  assert.throws(
    () => decode(ACCOUNT, v, conflict),
    (e: unknown) =>
      e instanceof SchemaMismatchError &&
      e.message.includes("balance (field 1)") &&
      e.message.includes("decimal(18,3)") &&
      e.message.includes("decimal(18,2)"),
  );
});

test("code a version behind reads nodes of a widened enum; a new member is a mismatch naming it", () => {
  // Core issue 85: `schema plan` called the change "enum widened"; the model has one member less
  // than the layout the nodes were written with.
  const written = [
    [1, "balance", "decimal(18,2)"],
    [2, "kind", '{"enum":[{"name":"a","value":"A"},{"name":"b","value":"B"},{"name":"frozen","value":"F"}]}'],
    [3, "x_val", "string(4)"],
  ] as const;
  const layouts = { fields: (id: string) => (id === "sha256:new" ? written : null) };
  const ok = { type: "Account", layout: "sha256:new", key: { number: "1" }, fields: { balance: "1.00", kind: "b" } };
  assert.equal(decode(ACCOUNT, ok, layouts).kind.kind, "b");
  const frozen = { ...ok, path: "Customer/C1/Account/A2", fields: { balance: "1.00", kind: "frozen" } };
  assert.throws(
    () => decode(ACCOUNT, frozen, layouts),
    (e: unknown) =>
      e instanceof SchemaMismatchError &&
      e.message.includes("kind (field 2)") &&
      e.message.includes("frozen") &&
      e.message.includes("node Customer/C1/Account/A2: "),
  );
});

test("defaults and compatible types", () => {
  assert.deepEqual(
    ["decimal(18,2)", "decimal(5,0)", "int32", "bytes(2)", "timestamp", "date", "bool", "text"].map(defaultOf),
    ["0.00", "0", 0, "0000", "1970-01-01T00:00:00.000000Z", "1970-01-01", false, ""],
  );
  const e1 = '{"enum":[{"name":"open","value":"O"}]}';
  const e2 = '{"enum":[{"name":"open","value":"O"},{"name":"closed","value":"C"}]}';
  assert.equal(defaultOf(e2), "open");
  // An enum one side widens is compatible both ways (new code reads an older node, code a
  // version behind a newer one); an enum whose members differ is not.
  assert.ok(compatible(e1, e2) && compatible(e2, e1));
  const e3 = '{"enum":[{"name":"open","value":"X"}]}';
  assert.ok(!compatible(e1, e3) && !compatible(e3, e1));
  assert.ok(!compatible("string(80)", "string(120)") && !compatible("int32", "int64"));
});

test("a cut tree names its cut listings, the empty next being a listing not started", () => {
  // docs/network-api.md, Reads: the tree node's `next` maps each cut listing's path to the next
  // of a plain listing; an empty text is a listing the 1000 nodes of a tree stopped before
  // its first child.
  const v = { path: "Customer/C9", next: { "Customer/C9/Note": "b~02", "Customer/C9/Card": "" } };
  assert.deepEqual(
    cutsOf(v).sort((a, b) => a.listing.localeCompare(b.listing)),
    [
      { listing: "Customer/C9/Card", next: "" },
      { listing: "Customer/C9/Note", next: "b~02" },
    ],
  );
  assert.deepEqual(cutsOf({ path: "Customer/C9" }), []);
});

test("a node read leaves the child lists empty and isTree false; a tree read fills them", () => {
  // docs/typed-clients.md: "a node read leaves them empty"; the other clients (Java, Rust, Python)
  // give an empty list too, with isTree/is_tree telling whether the subtree was read.
  interface Note {
    text: string;
  }
  interface Shelf {
    id: string;
    notes: Note[];
    isTree: boolean;
  }
  const NOTE: ModelType<Note> = {
    type: "Shelf/Note",
    layout: "sha256:bb",
    numbered: [],
    key: {},
    twin: true,
    fields: { text: f("text", V.str) },
    children: {},
    decl: { text: f("text", V.str) },
    writable: ["text"],
  };
  const SHELF: ModelType<Shelf> = {
    type: "Shelf",
    layout: "sha256:cc",
    numbered: [],
    key: { id: f("id", V.str) },
    twin: false,
    fields: {},
    children: { notes: ["Note", () => NOTE] },
    decl: {},
    writable: [],
  };
  const node = { type: "Shelf", layout: "sha256:cc", key: { id: "s" }, fields: {} };
  const read = decode(SHELF, node);
  assert.deepEqual([read.notes, read.isTree], [[], false]);
  const tree = decode(SHELF, {
    ...node,
    children: { Note: [{ type: "Note", layout: "sha256:bb", key: {}, fields: { text: "a" } }] },
  });
  assert.deepEqual([tree.notes.map((n) => n.text), tree.isTree], [["a"], true]);
  // OliviaDB/oliviadb#266: the 1000 nodes of a tree stopped it before its listing (`next` names the
  // cut listing, docs/network-api.md, Reads): an empty list there is not "no notes".
  const cut = decode(SHELF, { ...node, children: { Note: [] }, next: { "Shelf/s/Note": "" } });
  assert.deepEqual([cut.notes, cut.isTree], [[], false]);
});

// spec/sdk-dsl.md 1: a name under another number is read only when the server has the model's
// layout; else the schema was numbered in two places (schema.md 4.22).
test("a name the server numbers differently is refused unless it has the model's layout", () => {
  const mt = {
    type: "A",
    layout: "sha256:model",
    decl: {},
    numbered: [
      [1, "name", "string(8)"],
      [2, "memo", "string(8)"],
    ],
  };
  const model = mt as unknown as Parameters<typeof adapt>[0];
  const v = { type: "A", path: "A/1", layout: "sha256:server", fields: { memo: "m", name: "n" } };
  const server: Array<[number, string, string]> = [
    [1, "memo", "string(8)"],
    [2, "name", "string(8)"],
  ];
  const layouts = (own: Array<[number, string, string]> | null) => ({
    fields: (id: string) => (id === "sha256:server" ? server : own),
  });
  assert.throws(() => adapt(model, v, layouts(null)), /A\.name: field 1 .* field 2 /);
  assert.ok(adapt(model, v, layouts([[1, "name", "string(8)"]])));
});
