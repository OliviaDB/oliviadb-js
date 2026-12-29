// SPDX-License-Identifier: Apache-2.0
// A committed transaction never looks like a failure: a returned value that cannot be read throws from
// `receipt.value`, not from the write (a caller would repeat it, and the write would be done twice).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { Written2 } from "../src/v2.ts";
import { OliviaDbClient } from "../src/index.ts";
import { AlreadyCommitted, Decimal, EntityDb, StaleEntity, entity } from "../src/model.ts";
import { aggregate, f, k, schema, t, value } from "../src/schema.ts";
import { BIN, ModelServer, skip } from "./model-server.ts";

const SERVER_SCHEMA = `schema bank version 1

aggregate Account {
  key number: string(40)
  owner: string(80)
  balance: decimal(12,2)
  status: enum { ACTIVE = "ACTIVE", DORMANT = "DORMANT" }
}

profile app for service "app" {
  txn scope cross max 8 records
  consistency strong
  idempotency keep 1d
  get Account/{id}/**
  insert Account
  update Account/{id}
}
`;

const SAID = /the change is committed at version \d+ and must not be repeated; its returned value cannot be read: /;

// This build of the application does not know DORMANT.
const account = aggregate("Account", {
  key: [k("number", t.string(40))],
  fields: { owner: f(t.string(80)), balance: f(t.decimal(12, 2)), status: f(t.enum({ ACTIVE: "ACTIVE" })) },
});
class Account extends entity(account) {}

// The application's own converter refuses the value.
const checked = aggregate("Account", {
  key: [k("number", t.string(40))],
  fields: {
    owner: f(t.string(80)),
    balance: f(t.decimal(12, 2)),
    status: f(
      value(
        t.enum({ ACTIVE: "ACTIVE", DORMANT: "DORMANT" }),
        (s: string) => {
          if (s !== "ACTIVE") throw new Error(`the application's own check refuses ${s}`);
          return s;
        },
        (s: string) => s,
      ),
    ),
  },
});
class Checked extends entity(checked) {}

const committed = (of: RegExp) => (e: unknown) =>
  e instanceof Error && SAID.test(e.message) && of.test(e.message) && e.cause instanceof Error;

describe("a committed write is never reported as failed", { skip: BIN ? false : skip }, () => {
  let server: ModelServer;
  let client: OliviaDbClient;
  let db: EntityDb;
  before(async () => {
    server = await ModelServer.start(SERVER_SCHEMA);
    client = new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" });
    db = await EntityDb.open(client, schema("bank", 1, { aggregates: [account] }), [Account]);
  });
  after(async () => {
    client.close();
    await server.close();
  });

  const txn = (op: object) => client.request("POST", "/v1/txn", { ops: [op] });
  const balance = async (n: string) =>
    (await client.request<{ fields: { balance: string } }>("GET", `/v1/aggregates/Account/${n}`)).fields.balance;
  const open = async () => {
    const n = randomUUID().replaceAll("-", "");
    await txn({ op: "insert", path: `Account/${n}`, fields: { owner: "Ann", balance: "100.00", status: "ACTIVE" } });
    return n;
  };
  const dormant = (n: string) => txn({ op: "update", path: `Account/${n}`, fields: { status: "DORMANT" } });
  /** An account that another, newer application marked DORMANT. */
  const marked = async () => {
    const n = await open();
    await dormant(n);
    return n;
  };
  const less = Decimal.parse("-30.00");

  test("runTxn resolves and the value says committed", async () => {
    const n = await marked();
    const receipt = await db.runTxn((tx) => tx.increment(db.ref(Account, n), (a) => a.balance, less));
    assert.equal(await balance(n), "70.00");
    assert.equal(receipt.outcome, "updated");
    assert.ok(receipt.version);
    assert.throws(() => receipt.value, committed(/DORMANT/));
    // A read is unchanged.
    await assert.rejects(db.repository(Account).get(db.ref(Account, n)), /DORMANT/);
  });

  test("a converter that throws after the commit", async () => {
    const n = await marked();
    const own = await EntityDb.open(client, schema("bank", 1, { aggregates: [checked] }), [Checked]);
    const receipt = await own.runTxn((tx) => tx.increment(own.ref(Checked, n), (a) => a.balance, less));
    assert.equal(await balance(n), "70.00");
    assert.throws(() => receipt.value, committed(/own check refuses DORMANT/));
  });

  test("every receipt is filled after one that cannot be read", async () => {
    const [bad, good] = [await marked(), await open()];
    const [first, second] = await db.runTxn((tx) => [
      tx.increment(db.ref(Account, bad), (a) => a.balance, less),
      tx.increment(db.ref(Account, good), (a) => a.balance, less),
    ]);
    assert.equal(String(first.version), String(second.version));
    assert.equal(String(second.value?.balance), "70.00");
    assert.throws(() => first.value, committed(/DORMANT/));
  });

  test("save outside a transaction resolves and the object is stale", async () => {
    const n = await open();
    const loaded = await db.repository(Account).get(db.ref(Account, n));
    await dormant(n);
    loaded.balance = Decimal.parse("70.00");
    const receipt = await db.saveByField(loaded);
    assert.equal(await balance(n), "70.00");
    assert.throws(() => receipt.value, committed(/DORMANT/));
    loaded.balance = Decimal.parse("40.00");
    await assert.rejects(db.saveByField(loaded), StaleEntity);
    assert.equal(await balance(n), "70.00");
  });

  test("a repeat under the caller's key answers as for a readable one", async () => {
    const n = await marked();
    const key = randomUUID().replaceAll("-", "");
    const work = () => db.runTxn((tx) => void tx.increment(db.ref(Account, n), (a) => a.balance, less), { key });
    await work();
    let again: AlreadyCommitted | undefined;
    await assert.rejects(work(), (e) => {
      again = e as AlreadyCommitted;
      return e instanceof AlreadyCommitted;
    });
    for (const result of [again!.result, (await db.txnResult(key))!]) {
      assert.equal(result.receipts.length, 1);
      assert.equal(result.receipts[0].replayed, true);
      assert.throws(() => result.receipts[0].value, committed(/DORMANT/));
    }
    assert.equal(await balance(n), "70.00");
  });
});

test("the typed layer's returned node says committed", () => {
  const written = new Written2({ version: "7", results: [{ op: "update", values: { x: "a" } }] });
  const read = {
    fromWire: (): never => {
      throw new Error("field x: not a number");
    },
  };
  assert.throws(() => written.get({ index: 0, read, keys: [{ wire: {} }] } as never), committed(/field x/));
});
