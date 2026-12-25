// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#338, #339, #340, #341, #350: a write the client cannot express is refused, never
// dropped; an impossible date is refused, never rolled over; a filtered page can be empty and still
// have a next page. Expected values follow from the contract (docs/network-api.md "Writes"; the
// Gregorian calendar; native-protocol.md 4.6 for `limit` with `where`), not from this client's output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Decimal, Instant, Path, PlainDate, V, type CanGet, type CanList, type CanUpdate } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

const account = {
  type: "Account",
  layout: "sha256:00",
  numbered: [],
  key: { number: { name: "number", conv: V.str, required: true } },
  twin: false,
  fields: {
    balance: { name: "balance", conv: V.int, required: true },
    status: { name: "status", conv: V.str, required: true },
    overdraft: { name: "overdraft", conv: V.int, required: false, optional: true },
  },
  writable: ["balance", "overdraft", "status"],
  children: {},
  decl: {
    balance: { name: "balance", conv: V.int, required: true },
    status: { name: "status", conv: V.str, required: true },
    overdraft: { name: "overdraft", conv: V.int, required: false, optional: true },
  },
} as never;

function fixture(listPages: object[] = []) {
  const sent: { url: string; body: unknown }[] = [];
  const pages = [...listPages];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    let body: object;
    if (u.endsWith("/v1/txn")) body = { version: 8, results: [] };
    else if (pages.length > 0) body = pages.shift()!;
    else
      body = {
        path: "Account/a",
        version: 7,
        type: "Account",
        layout: "sha256:00",
        key: { number: "a" },
        fields: { balance: 10, status: "open", overdraft: 500 },
      };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = new Db(
    new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 }),
  );
  const node = { type: account, path: Path.root("Account").key("a") } as unknown as CanGet<{
    number: string;
    balance: bigint;
    status: string;
    overdraft?: bigint | null;
  }> &
    CanUpdate<
      { number: string; balance: bigint; status: string; overdraft?: bigint | null },
      { set?: { balance?: bigint; overdraft?: bigint | null } }
    >;
  const coll = { type: account, path: Path.root("Account") } as never;
  return { db, sent, node, coll, txns: () => sent.filter((s) => s.url.endsWith("/v1/txn")) };
}

// ---- #338 ----
test("#338: a patch that sets a field to undefined is refused, null clears it", async () => {
  const { db, node, sent } = fixture();
  await assert.rejects(db.update(node, { set: { overdraft: undefined } }), /undefined is not a value/);
  assert.equal(sent.length, 0, "nothing is sent");
  await db.update(node, { set: { overdraft: null } });
  assert.deepEqual(sent[0].body, { fields: { overdraft: null } });
});

test("#338: updateChecked clears an optional field set to null or removed", async () => {
  for (const edit of [
    (a: { overdraft?: unknown }) => {
      a.overdraft = null;
    },
    (a: { overdraft?: unknown }) => {
      a.overdraft = undefined;
    },
    (a: { overdraft?: unknown }) => {
      delete a.overdraft;
    },
  ]) {
    const { db, node, txns } = fixture();
    await db.txn(async (t) => {
      await t.updateChecked(node, edit);
    });
    assert.deepEqual((txns()[0].body as { ops: unknown[] }).ops, [
      { op: "unchanged", path: "Account/a", since: 7 },
      { op: "update", path: "Account/a", fields: { overdraft: null } },
    ]);
  }
});

test("#338: updateChecked refuses to remove a required field", async () => {
  const { db, node, txns } = fixture();
  await assert.rejects(
    db.txn(async (t) => {
      await t.updateChecked(node, (a) => {
        (a as { status?: unknown }).status = undefined;
      });
    }),
    /status/,
  );
  assert.equal(txns().length, 0);
});

// ---- #339 ----
test("#339: updateChecked refuses a change of the key instead of dropping it", async () => {
  const { db, node, txns } = fixture();
  await assert.rejects(
    db.txn(async (t) => {
      await t.updateChecked(node, (a) => {
        (a as { number: string }).number = "B2";
      });
    }),
    /"number" cannot be changed/,
  );
  assert.equal(txns().length, 0, "nothing is sent");
});

test("#339: updateChecked does not compile an edit of a field the patch does not grant", async () => {
  const { db, node } = fixture();
  await db.txn(async (t) => {
    await t.updateChecked(node, (a) => {
      a.balance = 11n; // granted by the patch type
      // @ts-expect-error status is not granted by the patch type
      if (false as boolean) a.status = "frozen";
      // @ts-expect-error the key is not updatable
      if (false as boolean) a.number = "B2";
    });
  });
});

// ---- #350 ----
test("#350: an unknown property of an insert or a patch is refused, not dropped", async () => {
  const { db, node, coll, sent } = fixture();
  await assert.rejects(
    db.insert(coll, { number: "n", balance: 1n, status: "open", ovedraft: 5 }),
    /"ovedraft" is not a field/,
  );
  // @ts-expect-error excess property: the compiler refuses it too
  await assert.rejects(db.update(node, { set: { staus: "x" } }), /"staus" is not a field/);
  // @ts-expect-error excess property: the compiler refuses it too
  await assert.rejects(db.update(node, { add: { balanse: 1n } }), /"balanse" is not a field/);
  assert.equal(sent.length, 0);
});

// ---- #340 ----
test("#340: listAll and pages go on over an empty page that has a next", async () => {
  const node = (n: string) => ({
    path: `Account/${n}`,
    version: 7,
    type: "Account",
    layout: "sha256:00",
    key: { number: n },
    fields: { balance: 1, status: "closed" },
  });
  const empty = { nodes: [], next: "c1", version: 7 };
  const pagesOf = () => [empty, { nodes: [], next: "c2", version: 7 }, { nodes: [node("z")], version: 7 }];
  const { db } = fixture(pagesOf());
  const list = { type: account, path: Path.root("Account") } as unknown as CanList<{ number: string }>;
  const got: string[] = [];
  for await (const a of db.listAll(list, { limit: 1 })) got.push(a.number);
  assert.deepEqual(got, ["z"]);
  const f2 = fixture(pagesOf());
  let n = 0;
  for await (const page of f2.db.pages(f2.coll, { limit: 1 })) n += page.nodes.length >= 0 ? 1 : 0;
  assert.equal(n, 3);
});

// ---- #341 ----
test("#341: impossible dates are refused, not rolled over", () => {
  for (const s of ["2026-02-31", "2026-04-31", "2025-02-29", "2026-00-10", "2026-13-01", "2026-01-00"])
    assert.throws(() => PlainDate.parse(s), /date/, s);
  assert.equal(PlainDate.parse("2024-02-29").toString(), "2024-02-29");
  assert.equal(PlainDate.parse("2026-12-31").toString(), "2026-12-31");
  assert.throws(() => PlainDate.of(2026, 2, 31), RangeError);
  assert.throws(() => PlainDate.of(2026, 13, 45), RangeError);
  assert.throws(() => PlainDate.fromEpochDays(1.5), RangeError);
});

test("#341: impossible timestamps and decimal scales are refused", () => {
  assert.throws(() => Instant.parse("2026-01-01T24:61:99Z"), /timestamp/);
  assert.throws(() => Instant.parse("2026-02-31T10:00:00Z"), /date/);
  assert.equal(Instant.parse("2026-01-01T23:59:59Z").toString(), "2026-01-01T23:59:59.000000Z");
  assert.throws(() => new Decimal(5n, -2), RangeError);
  assert.throws(() => new Decimal(5n, 1.5), RangeError);
  assert.throws(() => new Decimal(5n, 64), RangeError);
  assert.throws(() => Decimal.parse(`0.${"0".repeat(63)}1`), RangeError);
  assert.equal(new Decimal(5n, 2).toString(), "0.05");
  assert.equal(Instant.fromDate(new Date("2026-12-16T10:00:00.123Z")).toString(), "2026-12-16T10:00:00.123000Z");
  assert.throws(() => Instant.fromDate(new Date(Number.NaN)), RangeError);
  assert.ok(Instant.now().micros > 1_700_000_000_000_000n);
});
