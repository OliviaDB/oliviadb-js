// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#565: the version 2 handle sends keys, drafts, patches and finds. Request shapes are those of spec
// native-protocol.md 4.11 (`POST /v1/txn` operations: `path`, `fields`, `where`, `if_version`, `scope`, `returning`,
// `idempotency_key`). The key and read objects below have the shape of what `oliviadb codegen --api 2 --lang ts` writes.
import { checkLimit, compatible } from "../src/dsl.ts";
import { InvalidRequestError } from "../src/index.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbError, OutcomeUnknownError } from "../src/index.ts";
import {
  Db2,
  Decimal,
  Version,
  W,
  condValue,
  nodePath,
  required,
  type Handle,
  type NodeKey,
  Written2,
} from "../src/v2.ts";
import type { CanDelete, CanInsert, CanPut, CanUpdate } from "../src/v2.ts";

// A generated key of a type every write is granted on.
type Granted = NodeKey & CanInsert & CanUpdate & CanDelete & CanPut;

const CustomerKey = {
  at: (k: { id: string }): Granted =>
    ({ tpath: "Customer", wire: { id: W.string.encode(k.id) } }) as unknown as Granted,
};
const AccountKey = {
  tpath: "Customer/Account",
  names: ["number"] as const,
  at: (k: { number: string }): Granted =>
    ({
      tpath: "Customer/Account",
      wire: { number: W.string.encode(k.number) },
      names: ["number"],
    }) as unknown as Granted,
} as { tpath: string; names: readonly ["number"]; at: (k: { number: string }) => Granted } & CanInsert;
interface Account {
  readonly number: string;
  readonly balance: Decimal;
}
const Account = {
  fromWire(node: unknown): Account {
    const n = node as { key: { number: string }; fields: unknown };
    return { number: n.key.number, balance: required(n.fields, "balance", W.decimal) };
  },
};
const draft = (d: { balance: Decimal }): Record<string, unknown> => ({ balance: W.decimal.encode(d.balance) });

function fixture(answer: unknown) {
  const sent: { method: string; url: string; body: unknown }[] = [];
  const client = {
    request: (method: string, url: string, body?: unknown) => {
      sent.push({ method, url, body });
      return Promise.resolve(answer);
    },
    requestRead: () => Promise.reject(new Error("unused")),
  };
  return { db: new Db2(client as never), sent };
}

test("a node is named by the keys of its levels", () => {
  assert.equal(
    nodePath(CustomerKey.at({ id: "C 1" }), AccountKey.at({ number: "A,1" })),
    "Customer/C%201/Account/A%2C1",
  );
  assert.throws(() => nodePath(), /at least one key/);
});

test("an insert is one operation with the draft's fields and the idempotency key", async () => {
  const { db, sent } = fixture({ version: "7", results: [{ op: "insert", path: "Customer/C1/Account/A1" }] });
  const { written: w } = await db.insert(
    { balance: Decimal.parse("5.00") },
    draft,
    [CustomerKey.at({ id: "C1" }), AccountKey.at({ number: "A1" })],
    { idempotencyKey: "open:A1" },
  );
  assert.deepEqual(sent[0], {
    method: "POST",
    url: "/v1/txn",
    body: {
      ops: [{ op: "insert", path: "Customer/C1/Account/A1", fields: { balance: "5.00" } }],
      idempotency_key: "open:A1",
    },
  });
  assert.equal(w.results[0].path, "Customer/C1/Account/A1");
});

test("an update states its conditions and gives the typed read back", async () => {
  const { db, sent } = fixture({
    version: "8",
    replayed: false,
    results: [{ op: "update", values: { balance: "9.50" } }],
  });
  const r = await db.update(
    { balance: Decimal.parse("9.50") },
    draft,
    [CustomerKey.at({ id: "C1" }), AccountKey.at({ number: "A1" })],
    {
      where: [{ name: "funded", cond: { balance: { ge: "0" } } }],
      ifVersion: Version.parse("7"),
      aggregate: true,
      returning: Account,
    },
  );
  const op = (sent[0].body as { ops: Record<string, unknown>[] }).ops[0];
  assert.equal(op.path, "Customer/C1/Account/A1");
  assert.deepEqual(op.where, [{ name: "funded", cond: { balance: { ge: "0" } } }]);
  assert.deepEqual([op.if_version, op.scope, op.returning], ["7", "aggregate", true]);
  assert.equal(r.value!.balance.toString(), "9.50");
  assert.equal(r.written.replayed, false);
});

test("a transaction hands out typed results, and refuses what cannot work before sending", async () => {
  const { db, sent } = fixture({
    version: "9",
    results: [{ op: "insert" }, { op: "update", values: { balance: "1.00" } }],
  });
  let h: Handle<Account> | undefined;
  const w = await db.transaction((t) => {
    t.insert({ balance: Decimal.parse("0") }, draft, [CustomerKey.at({ id: "C1" }), AccountKey.at({ number: "B" })]);
    h = t.update(
      { balance: Decimal.parse("1") },
      draft,
      [CustomerKey.at({ id: "C1" }), AccountKey.at({ number: "A1" })],
      {
        returning: Account,
      },
    );
  });
  assert.equal(w.get(h!).balance.toString(), "1.00");
  assert.throws(() => w.get({ index: 0, read: Account, keys: [CustomerKey.at({ id: "C1" })] }), /no values/);
  const n = sent.length;
  await assert.rejects(
    db.transaction(() => {}),
    /no operation/,
  );
  await assert.rejects(
    db.update({}, () => ({}), [CustomerKey.at({ id: "C1" })]),
    /sets and adds no field/,
  );
  assert.equal(sent.length, n);
});

test("an add is sent as add, alone it is enough, and the generated patch object is the codec", async () => {
  const { db, sent } = fixture({ version: "4", results: [{ op: "update", values: { balance: "7.50" } }] });
  const AccountPatch = {
    toFields: (): Record<string, unknown> => ({}),
    toAdd: (p: { addBalance?: Decimal }): Record<string, unknown> =>
      p.addBalance === undefined ? {} : { balance: W.decimal.encode(p.addBalance) },
  };
  const r = await db.update({ addBalance: Decimal.parse("-2.50") }, AccountPatch, [CustomerKey.at({ id: "C1" })], {
    returning: Account,
  });
  const op = (sent[0].body as { ops: Record<string, unknown>[] }).ops[0];
  assert.deepEqual(op.add, { balance: "-2.50" });
  assert.equal("fields" in op, false);
  assert.equal(r.value!.balance.toString(), "7.50");
  await assert.rejects(db.update({}, AccountPatch, [CustomerKey.at({ id: "C1" })]), /sets and adds no field/);
});

test("a delete takes conditions and no after", async () => {
  const { db, sent } = fixture({ version: "3", results: [{ op: "delete" }] });
  await db.delete([CustomerKey.at({ id: "C1" })], { ifExists: true, ifVersion: Version.parse("2") });
  assert.deepEqual((sent[0].body as { ops: unknown[] }).ops, [
    { op: "delete", path: "Customer/C1", if_version: "2", if_exists: true },
  ]);
  await assert.rejects(db.delete([CustomerKey.at({ id: "C1" })], { after: [{ cond: {} }] }), /no after/);
});

// sdk-dsl.md 3.10, the table of the words of the server and the outcomes.
test("a result says what happened in the words of the outcome table", () => {
  const table: Array<[string, string]> = [
    ["insert", "inserted"],
    ["update", "updated"],
    ["delete", "deleted"],
    ["unchanged", "checked"],
    ["check", "checked"],
    ["read", "read"],
    ["move", "moved"],
    ["copy", "copied"],
    ["constructor", "constructor"],
  ];
  const w = new Written2({ version: "7", results: table.map(([op]) => ({ op })) });
  assert.deepEqual(
    w.results.map((r) => r.outcome),
    table.map(([, outcome]) => outcome),
  );
});

test("a typed condition member is a value or a comparison", () => {
  assert.deepEqual(condValue({ ge: Decimal.parse("0"), lt: Decimal.parse("10.5") }, W.decimal), {
    ge: "0",
    lt: "10.5",
  });
  assert.equal(condValue(Decimal.parse("1"), W.decimal), "1");
  assert.equal(condValue("open", W.string), "open");
});

test("an auto-key insert goes to + and the typed read takes its key from the answer's path", async () => {
  const { db, sent } = fixture({
    version: "9",
    results: [{ op: "insert", path: "Customer/C1/Account/A%2C7", values: { balance: "5.00" } }],
  });
  const r = await db.insertAuto({ balance: Decimal.parse("5.00") }, draft, AccountKey, [CustomerKey.at({ id: "C1" })], {
    returning: Account,
  });
  const op = (sent[0].body as { ops: Record<string, unknown>[] }).ops[0];
  assert.deepEqual([op.op, op.path, op.returning], ["insert", "Customer/C1/Account/+", true]);
  assert.equal(r.value?.number, "A,7");
});

test("a put is one put operation with guards and a typed read", async () => {
  const { db, sent } = fixture({
    version: "9",
    results: [{ op: "update", path: "Customer/C1/Account/A1", values: { balance: "1" } }],
  });
  const r = await db.put(
    { balance: Decimal.parse("1") },
    draft,
    [CustomerKey.at({ id: "C1" }), AccountKey.at({ number: "A1" })],
    {
      ifVersion: Version.parse("7"),
      returning: Account,
    },
  );
  const op = (sent[0].body as { ops: Record<string, unknown>[] }).ops[0];
  assert.deepEqual(
    [op.op, op.path, op.fields, op.if_version],
    ["put", "Customer/C1/Account/A1", { balance: "1" }, "7"],
  );
  assert.equal(r.written.results[0].op, "update");
  assert.equal(r.value?.number, "A1");
});

// network-api.md, `POST /v1/txn`: a repeat under the key answers the stored result, so a keyed transaction of
// unknown outcome (504) is sent again, three times at most; one without a key never is.
test("a 504 is sent again under the key only, and not for ever", async () => {
  const run = async (failures: number, key: string | undefined) => {
    let sent = 0;
    const db = new Db2({
      request: () => {
        sent++;
        if (sent <= failures)
          return Promise.reject(OliviaDbError.of(504, { type: "outcome-unknown", retryable: false }));
        return Promise.resolve({ version: "8", replayed: true, results: [{ op: "delete" }] });
      },
      requestRead: () => Promise.reject(new Error("unused")),
    } as never);
    const out = await db
      .transaction((t) => t.delete([CustomerKey.at({ id: "C1" })]), { idempotencyKey: key })
      .catch((e: unknown) => e);
    return { sent, out };
  };
  const ok = await run(2, "pay-1");
  assert.equal(ok.sent, 3);
  assert.equal((ok.out as { replayed: boolean }).replayed, true);
  const unkeyed = await run(1, undefined);
  assert.equal(unkeyed.sent, 1);
  assert.ok(unkeyed.out instanceof OutcomeUnknownError);
  const forever = await run(99, "pay-2");
  assert.equal(forever.sent, 4);
  assert.ok(forever.out instanceof OutcomeUnknownError);
});

// RFC 3339 5.6 (hour 00-23, a full date and time with an offset; any number of fraction digits, past the sixth cut
// off): what is no such time is refused, not rolled over (OliviaDB/oliviadb#341). Every SDK refuses the same texts.
test("impossible and incomplete times are refused", () => {
  for (const text of [
    "2026-12-16T24:00:00Z",
    "2026-02-31T10:00:00Z",
    "2026-12-16T10:00:00",
    "2026-12-16 10:00:00Z",
    "2026-12-16T10:00Z",
    "20261216T100000Z",
    "2026-12-16T10:00:00+24:00",
  ])
    assert.throws(() => W.timestamp.decode(text), text);
  assert.equal(W.timestamp.decode("2026-12-16t10:00:00.1234567+02:00").toString(), "2026-12-16T08:00:00.123456Z");
});

// Scenario "chars" (OliviaDB/oliviadb#647; spec schema.md 4.17, sdk-dsl.md 1): a `chars` limit counts Unicode
// scalar values, so the same texts pass and fail in every SDK.
test("a string(n chars) limit counts code points, a string(n) limit bytes", () => {
  const smile = "\u{1F600}"; // 1 character, 2 UTF-16 units, 4 bytes
  const e = "e\u0301"; // 2 characters (a combining mark), 3 bytes
  const thumb = "\u{1F44D}\u{1F3FD}"; // 2 characters, 4 UTF-16 units, 8 bytes
  for (const limit of ["string(4 chars)", "string(4 chars,ebcdic(37))"]) {
    for (const ok of [smile.repeat(4), e + e, thumb + thumb, "abcd"]) checkLimit("nick", limit, ok);
    for (const bad of [smile.repeat(5), e + e + "e", "abcde"])
      assert.throws(
        () => checkLimit("nick", limit, bad),
        (x: unknown) => x instanceof InvalidRequestError && x.problem.field === "nick" && x.problem.limit === 4,
        bad,
      );
  }
  checkLimit("code", "string(4)", smile);
  checkLimit("code", "string(4,ebcdic(37))", "abcd");
  assert.throws(() => checkLimit("code", "string(4)", smile + "a"), InvalidRequestError);
  assert.throws(() => checkLimit("code", "string(4,ebcdic(37))", "abcde"), InvalidRequestError);
  // a widening to characters reads older nodes, and code a version behind reads newer ones
  assert.ok(compatible("string(4)", "string(4 chars)") && compatible("string(4)", "string(9 chars)"));
  assert.ok(compatible("string(4 chars)", "string(4)") && compatible("string(4 chars)", "string(9 chars)"));
  assert.ok(compatible("string(4,ebcdic(37))", "string(4 chars,ebcdic(37))"));
  assert.ok(!compatible("string(8)", "string(4 chars)") && !compatible("string(4)", "string(8)"));
  assert.ok(!compatible("string(4)", "string(4 chars,ebcdic(37))"));
});
