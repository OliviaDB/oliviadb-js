// SPDX-License-Identifier: Apache-2.0
// The application's classes as the model (spec sdk-model.md), against a server: a ledger (#626), lost
// answers, two writers, listings, refusals as the application's exceptions. Expected values follow from
// the writes made here and from the specification's sections named at each test.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NotFoundError, ForbiddenError, OliviaDbClient, OliviaDbError, OutcomeUnknownError } from "../src/index.ts";
import { aggregate, child, condition, f, k, schema, SchemaError, t } from "../src/schema.ts";
import {
  AlreadyCommitted,
  ConcurrentUpdate,
  Decimal,
  DuplicateWrite,
  EntityDb,
  NotLoaded,
  ReadAfterWrite,
  Ref,
  StaleEntity,
  entity,
  projection,
  type Address,
  type Refusal,
  type Tx,
  InvalidCursorError,
  TxnClosedError,
  Cursor,
} from "../src/model.ts";
import { ModelServer, skip } from "./model-server.ts";

class Refused extends Error {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    super(refusal.kind);
    this.refusal = refusal;
  }
}
class AccountNotFound extends Refused {}
class DuplicateCustomer extends Refused {}
class DuplicateEmail extends Refused {}
class InsufficientFunds extends Refused {}

const dec = (s: string): Decimal => Decimal.parse(s);

const postingNode = child("Posting", {
  key: [k("ref", t.string(36))],
  unique: true,
  fields: { amount: f(t.decimal(12, 2)) },
});
const accountNode = child("Account", {
  key: [k("number", t.string(12))],
  unique: true,
  fields: { balance: f(t.decimal(12, 2)), status: f(t.string(8)), note: f(t.string(20), { optional: true }) },
  children: { postings: postingNode },
  conditions: { funds: condition("after balance >= 0", { raises: InsufficientFunds }) },
  version: "version",
  notFound: AccountNotFound,
});
const customerNode = aggregate("Customer", {
  key: [k("id", t.string(32))],
  fields: { name: f(t.string(40)), email: f(t.string(64)) },
  children: { accounts: accountNode },
  alreadyExists: DuplicateCustomer,
});
const cardNode = aggregate("Card", {
  key: [k("id", t.string(16))],
  fields: { account: f(t.ref<Account>("Customer/Account")) },
});

class Customer extends entity(customerNode) {}
class Account extends entity(accountNode) {}
class Posting extends entity(postingNode) {}
class Card extends entity(cardNode) {}
class Balance extends projection(accountNode, ["balance"]) {}
const CLASSES = [Customer, Account, Posting, Card];

const BANK = schema("bank", 1, {
  aggregates: [customerNode, cardNode],
  indexes: [
    { name: "customer_by_email", on: customerNode, fields: ["email"], unique: true, raises: DuplicateEmail },
    { name: "account_by_status", on: accountNode, fields: ["status", "balance"] },
  ],
  profiles: [
    {
      name: "app",
      service: "app",
      settings: ["consistency strong, as_of allowed", "idempotency keep 1d", "txn scope cross max 8 records"],
      grants: [
        "get Customer/{id}/**",
        "list Customer limit 100",
        "list Customer/{id}/Account limit 100",
        "list Customer/{id}/Account/{number}/Posting limit 100",
        "insert Customer",
        "insert Customer/{id}/Account",
        "insert Customer/{id}/Account/{number}/Posting",
        "update Customer/{id}",
        "update Customer/{id}/Account/{number}",
        "delete Customer/{id}",
        "lookup customer_by_email -> Customer",
        "lookup account_by_status -> Customer",
        "get Card/{id}",
        "insert Card",
      ],
    },
  ],
});

/** The server does what was sent and the answer is lost, `drop` times; `spy` sees every request. */
class Dropping extends OliviaDbClient {
  lose = 0;
  sent: unknown[] = [];
  refuse: ((path: string) => void) | undefined;
  keys: string[] = [];

  override async requestText(
    method: string,
    path: string,
    body?: object,
    headers?: Record<string, string>,
    resend?: boolean,
  ): Promise<string> {
    this.refuse?.(path);
    if (headers?.["idempotency-key"]) this.keys.push(headers["idempotency-key"]);
    const answer = await super.requestText(method, path, body, headers, resend);
    if (method !== "GET" && !path.includes(":batchGet") && this.lose) {
      this.lose -= 1;
      this.sent.push(body);
      throw new OutcomeUnknownError(504, { type: "outcome-unknown", detail: "the answer was lost" });
    }
    return answer;
  }
}

interface World {
  db: EntityDb;
  client: Dropping;
  cid: string;
  a: Address<InstanceType<typeof Account>>;
  b: Address<InstanceType<typeof Account>>;
  account: (cid: string, n: string) => Address<InstanceType<typeof Account>>;
  balance: (at: Address<InstanceType<typeof Account>>) => Promise<string>;
  move: (tx: Tx, at: Address<InstanceType<typeof Account>>, amount: Decimal, ref: string) => void;
  deposit: (at: Address<InstanceType<typeof Account>>, amount: string, ref: string) => Promise<void>;
}

async function world(server: ModelServer): Promise<World> {
  const client = new Dropping({ baseUrl: server.url, apiKey: "k-rw" });
  const db = await EntityDb.open(client, BANK, CLASSES);
  const cid = randomUUID().replaceAll("-", "");
  await db.insert(new Customer({ id: cid, name: "Ada", email: `${cid}@x` }));
  const account = (c: string, n: string) => db.ref(Customer, c).child(Account, n);
  for (const [n, start] of [
    ["1", "100"],
    ["2", "0"],
  ])
    await db.insertUnder(db.ref(Customer, cid), new Account({ number: n, balance: dec(start), status: "open" }));
  const move: World["move"] = (tx, at, amount, ref) => {
    tx.increment(at, (c) => c.balance, amount);
    tx.require(at, (c) => c.funds);
    tx.insertUnder(at, new Posting({ ref, amount }));
  };
  return {
    db,
    client,
    cid,
    account,
    a: account(cid, "1"),
    b: account(cid, "2"),
    balance: async (at) => (await db.repository(Account).get(at)).balance.toString(),
    move,
    deposit: (at, amount, ref) => db.runTxn((tx) => move(tx, at, dec(amount), ref)),
  };
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of items) out.push(x);
  return out;
}

test("a collection with the name of a field is a schema error (sdk-model 11)", () => {
  const item = child("Item", { key: [k("n", t.int32)], fields: {} });
  const bad = aggregate("Box", {
    key: [k("id", t.int32)],
    fields: { items: f(t.string(8)) },
    children: { items: item },
  });
  assert.throws(() => schema("s", 1, { aggregates: [bad] }).olv(), SchemaError);
});

test("the model against a server", { skip }, async (context: TestContext) => {
  const server = await ModelServer.start(BANK.olv());
  context.after(() => server.close());

  await context.test("save refreshes the object and the receipt says what happened", async () => {
    const w = await world(server);
    const a = await w.db.repository(Account).get(w.a);
    const before = a.version;
    a.note = "salary";
    const receipt = await w.db.save(a);
    assert.deepEqual([receipt.outcome, receipt.value === a, receipt.replayed], ["updated", true, false]);
    assert.equal(String(a.version), String(receipt.version));
    assert.notEqual(String(a.version), String(before));
    a.note = null;
    await w.db.save(a); // guarded by the version the first save left
    assert.equal((await w.db.repository(Account).get(w.a)).note, null);
  });

  await context.test("two writers: the second save is refused, saveByField is not", async () => {
    const w = await world(server);
    const repo = w.db.repository(Account);
    const [first, second] = [await repo.get(w.a), await repo.get(w.a)];
    first.note = "one";
    await w.db.save(first);
    second.status = "frozen";
    await assert.rejects(w.db.save(second), ConcurrentUpdate);
    assert.equal((await repo.get(w.a)).status, "open");
    await w.db.saveByField(second); // another field: both hold
    const got = await repo.get(w.a);
    assert.deepEqual([got.note, got.status], ["one", "frozen"]);
  });

  await context.test("an object not read is refused, a key cannot change", async () => {
    const w = await world(server);
    await assert.rejects(w.db.save(new Account({ number: "1", balance: dec("1"), status: "open" })), StaleEntity);
    const a = await w.db.repository(Account).get(w.a);
    a.number = "9";
    await assert.rejects(w.db.save(a), /key cannot be changed/);
  });

  await context.test("references, fetch and listings", async () => {
    const w = await world(server);
    const accounts = w.db.repository(Account);
    const account = await accounts.get(w.a);
    const card = new Card({ id: w.cid.slice(0, 16), account: new Ref(account) });
    await w.db.insert(card);
    const got = await w.db.repository(Card).get(w.db.ref(Card, card.id));
    assert.ok(got.account.equals(new Ref(w.a)));
    assert.equal((await accounts.get(got.account)).balance.toString(), "100.00");
    const customer = await w.db.repository(Customer).get(w.db.ref(Customer, w.cid), { fetch: (c) => [c.accounts] });
    assert.deepEqual(
      (await all(customer.accounts)).map((x) => x.number),
      ["1", "2"],
    );
    const bare = await w.db.repository(Customer).get(w.db.ref(Customer, w.cid));
    assert.throws(() => bare.accounts[Symbol.asyncIterator](), NotLoaded);
    for (let n = 0; n < 5; n++) await w.deposit(w.a, String(n + 1), `r${n}`);
    const listing = w.db.repository(Posting).list(w.a);
    assert.equal((await listing.limit(2).page()).items.length, 2);
    assert.deepEqual(
      (await all(listing)).map((p) => p.ref),
      ["r0", "r1", "r2", "r3", "r4"],
    );
    const some = listing.where((p) => p.amount.ge(dec("2")).and(p.amount.eq(dec("4")).not()));
    assert.deepEqual(
      (await all(some)).map((p) => p.ref),
      ["r1", "r2", "r4"],
    );
    assert.throws(() => listing.where((p) => p.ref.eq("r1")), /key/);
  });

  await context.test("a listing has the options of API 2 (sdk-dsl 3.2)", async () => {
    const w = await world(server);
    for (let n = 0; n < 5; n++) await w.deposit(w.a, String(n + 1), `r${n}`);
    const listing = w.db.repository(Posting).list(w.a);
    const refs = async (l: typeof listing) => (await all(l)).map((p) => p.ref);
    const first = await listing.limit(2).page();
    assert.deepEqual([first.items.map((p) => p.ref), first.hasMore, first.oneState], [["r0", "r1"], true, true]);
    await w.deposit(w.a, "1", "r9");
    const second = await listing.limit(2).after(first.cursor!).page();
    assert.deepEqual(
      second.items.map((p) => p.ref),
      ["r2", "r3"],
    );
    assert.deepEqual(
      (await listing.descending().limit(2).page()).items.map((p) => p.ref),
      ["r9", "r4"],
    );
    assert.deepEqual(await refs(listing.from("r1").to("r3")), ["r1", "r2", "r3"]);
    assert.deepEqual(await refs(listing.asOf(first.version)), ["r0", "r1", "r2", "r3", "r4"]);
    assert.equal((await refs(listing.snapshot("required").limit(2))).length, 6);
    await assert.rejects(listing.descending().after(first.cursor!).page(), /another listing/);
    await assert.rejects(listing.descending().after(first.cursor!).page(), InvalidCursorError);
  });

  await context.test("a cursor is of its listing and of nothing else", async () => {
    const w = await world(server);
    for (let n = 0; n < 5; n++) await w.deposit(w.a, "1", `r${n}`);
    for (let n = 0; n < 5; n++) await w.deposit(w.b, "1", `r${n}`);
    const listing = w.db.repository(Posting).list(w.a);
    const cursor = (await listing.limit(2).page()).cursor!;
    const again = await w.db.repository(Posting).list(w.a).after(new Cursor(cursor.toString())).limit(3).page();
    assert.deepEqual(
      again.items.map((p) => p.ref),
      ["r2", "r3", "r4"],
    );
    const accounts = w.db.repository(Account);
    const open = accounts.listBy([(a) => a.status, (a) => a.balance], ["open"]);
    const ofIndex = (await open.limit(1).page()).cursor!;
    await open.after(ofIndex).page();
    const closed = accounts.listBy([(a) => a.status, (a) => a.balance], ["closed"]);
    const text = cursor.toString();
    const wrong = [
      w.db.repository(Posting).list(w.b).after(cursor),
      listing.descending().after(cursor),
      listing.from("r1").after(cursor),
      listing.to("r3").after(cursor),
      listing.where((p) => p.amount.gt(dec("0"))).after(cursor),
      listing.after(ofIndex),
      open.after(cursor),
      closed.after(ofIndex),
      open.from(dec("1")).after(ofIndex),
    ];
    for (let i = 0; i < text.length; i++) {
      wrong.push(listing.after(new Cursor(text.slice(0, i))));
      wrong.push(listing.after(new Cursor(text.slice(0, i) + (text[i] === "a" ? "b" : "a") + text.slice(i + 1))));
    }
    for (const made of [text + "a", "1:00", "made up", "", "ol1.WyIiLCIiXQ.0000000000000000"])
      wrong.push(listing.after(new Cursor(made)));
    w.client.refuse = (path) => assert.fail(`a request was sent: ${path}`);
    for (const bad of wrong) await assert.rejects(bad.page(), InvalidCursorError);
    w.client.refuse = undefined;
  });

  await context.test("without as_of the later pages are current and say so", async () => {
    const w = await world(server);
    for (let n = 0; n < 3; n++) await w.deposit(w.a, "1", `r${n}`);
    w.client.refuse = (path) => {
      if (path.includes("as_of=")) {
        const detail = "profile app does not allow reads as of a time";
        throw OliviaDbError.of(403, { type: "https://olivia-db.com/problems/forbidden", detail });
      }
    };
    const listing = w.db.repository(Posting).list(w.a).limit(2);
    const first = await listing.page();
    const second = await listing.after(first.cursor!).page();
    assert.deepEqual([second.items.map((p) => p.ref), first.oneState, second.oneState], [["r2"], true, false]);
    await assert.rejects(listing.snapshot("required").after(first.cursor!).page(), ForbiddenError);
    await assert.rejects(listing.asOf(first.version).page(), ForbiddenError);
  });

  await context.test("an index: findBy a unique one, listBy another", async () => {
    const w = await world(server);
    const customers = w.db.repository(Customer);
    assert.equal((await customers.findBy((c) => c.email, `${w.cid}@x`))?.id, w.cid);
    assert.equal(await customers.findBy((c) => c.email, "nobody@x"), undefined);
    const accounts = w.db.repository(Account);
    const open = accounts.listBy([(a) => a.status, (a) => a.balance], ["open"]);
    assert.ok((await all(open)).some((a) => a.number === "1"));
    const rich = await all(open.from(dec("100")));
    assert.ok(rich.length > 0 && rich.every((a) => a.balance.compare(dec("100")) >= 0));
    assert.deepEqual(await all(open.where((a) => a.balance.gt(dec("1000000")))), []);
    assert.throws(() => accounts.listBy((a) => a.note, ["x"]), /no index/);
    await assert.rejects(accounts.findBy([(a) => a.status, (a) => a.balance], ["open", dec("1")]), /unique/);
    assert.throws(() => open.descending(), /descending/);
  });

  await context.test("refusals are the application's exceptions (#630)", async () => {
    const w = await world(server);
    const accounts = w.db.repository(Account);
    await assert.rejects(accounts.get(w.account(w.cid, "9")), AccountNotFound);
    assert.equal(await accounts.find(w.account(w.cid, "9")), undefined);
    await assert.rejects(w.db.repository(Customer).get(w.db.ref(Customer, "nobody")), NotFoundError);
    await assert.rejects(w.db.insert(new Customer({ id: w.cid, name: "Ada", email: "other@x" })), DuplicateCustomer);
    await assert.rejects(
      w.db.insert(new Customer({ id: randomUUID().replaceAll("-", ""), name: "Bo", email: `${w.cid}@x` })),
      DuplicateEmail,
    );
    const take = (tx: Tx) => {
      tx.check(w.a, (a) => a.balance.ge(dec("1000")).not(), { raises: InsufficientFunds });
      tx.check(w.a, (a) => a.note.isAbsent());
      tx.check(w.a, (a) => a.balance.ge(dec("1000")), { raises: InsufficientFunds });
    };
    await assert.rejects(w.db.runTxn(take), (e: unknown) => {
      assert.ok(e instanceof InsufficientFunds);
      assert.equal(e.refusal.kind, "check");
      assert.ok(e.refusal.address!.equals(w.a));
      return true;
    });
  });

  await context.test("the ledger (#626)", async () => {
    const w = await world(server);
    await w.deposit(w.a, "20", "d1");
    await w.deposit(w.a, "-50", "w1");
    await w.db.runTxn((tx) => {
      w.move(tx, w.a, dec("-70"), "t1");
      w.move(tx, w.b, dec("70"), "t1");
    });
    assert.deepEqual([await w.balance(w.a), await w.balance(w.b)], ["0.00", "70.00"]);
    await assert.rejects(w.deposit(w.a, "-1", "w2"), (e: unknown) => {
      assert.ok(e instanceof InsufficientFunds);
      assert.deepEqual([e.refusal.kind, e.refusal.condition], ["condition", "funds"]);
      return true;
    });
    assert.deepEqual(
      (await all(w.db.repository(Posting).list(w.a))).map((p) => [p.ref, p.amount.toString()]),
      [
        ["d1", "20.00"],
        ["t1", "-70.00"],
        ["w1", "-50.00"],
      ],
    );
    // close and move the balance, on the values read
    await w.db.runTxn(async (tx) => {
      const b = await tx.get(w.b);
      w.move(tx, w.a, b.balance, "close");
      b.balance = dec("0");
      b.status = "closed";
      tx.save(b);
    });
    const b = await w.db.repository(Account).get(w.b);
    assert.deepEqual([await w.balance(w.a), b.balance.toString(), b.status], ["70.00", "0.00", "closed"]);
  });

  await context.test("first read, then write; written twice", async () => {
    const w = await world(server);
    await assert.rejects(
      w.db.runTxn(async (tx) => {
        tx.increment(w.a, (a) => a.balance, dec("1"));
        await tx.get(w.b);
      }),
      ReadAfterWrite,
    );
    await assert.rejects(
      w.db.runTxn(async (tx) => {
        const a = await tx.get(w.a);
        a.note = "x";
        tx.save(a);
        a.note = "y";
        tx.save(a);
      }),
      DuplicateWrite,
    );
    assert.equal(await w.balance(w.a), "100.00");
  });

  await context.test("a changed dependency runs the work again (5.4)", async () => {
    const w = await world(server);
    let runs = 0;
    await w.db.runTxn(async (tx) => {
      const a = await tx.get(w.a);
      if (++runs === 1) await w.deposit(w.a, "1", "other");
      tx.set(w.b, (b) => b.note, a.balance.toString());
    });
    assert.equal(runs, 2);
    assert.equal((await w.db.repository(Account).get(w.b)).note, "101.00");
  });

  await context.test("a lost answer is asked again under the key and applied once (5.5)", async () => {
    const w = await world(server);
    w.client.lose = 1;
    await w.deposit(w.a, "5", "l1");
    assert.equal(await w.balance(w.a), "105.00");
    w.client.lose = 1; // the answer of an insert over the node's own route is lost
    const receipt = await w.db.insert(
      new Customer({ id: randomUUID().replaceAll("-", ""), name: "Cy", email: `${randomUUID()}@x` }),
    );
    assert.deepEqual([receipt.outcome, receipt.replayed], ["inserted", true]);
    w.client.keys = [];
    await w.db.insert(new Customer({ id: randomUUID().replaceAll("-", ""), name: "Di", email: `${randomUUID()}@x` }));
    const stored = await w.db.txnResult(w.client.keys[0]);
    assert.deepEqual(
      stored?.receipts.map((r) => r.outcome),
      ["inserted"],
    );
  });

  await context.test("an unknown outcome leaves the key and stale objects", async () => {
    const w = await world(server);
    const a = await w.db.repository(Account).get(w.a);
    a.note = "x";
    w.client.lose = 4;
    let key = "";
    await assert.rejects(w.db.save(a), (e: unknown) => {
      key = (e as { key: string }).key;
      return e instanceof OutcomeUnknownError;
    });
    assert.deepEqual(new Set(w.client.sent.map((b) => JSON.stringify(b))).size, 1);
    await assert.rejects(w.db.save(a), StaleEntity);
    assert.ok(await w.db.txnResult(key));
    assert.equal(await w.db.txnResult("never-used"), undefined);
  });

  await context.test("a durable key does not run the work twice (5.5)", async () => {
    const w = await world(server);
    let runs = 0;
    const work = (tx: Tx) => {
      runs++;
      tx.increment(w.a, (a) => a.balance, dec("-10"));
    };
    const key = randomUUID();
    await w.db.runTxn(work, { key });
    let stored: unknown;
    await assert.rejects(w.db.runTxn(work, { key }), (e: unknown) => {
      assert.ok(e instanceof AlreadyCommitted);
      stored = e.result;
      assert.deepEqual(
        e.result.receipts.map((r) => [r.outcome, r.replayed, r.address.path]),
        [["updated", true, w.a.path]],
      );
      return true;
    });
    assert.ok(stored);
    assert.deepEqual([runs, await w.balance(w.a)], [1, "90.00"]);
  });

  await context.test("a stored result has receipts of writes only (5.5)", async () => {
    const w = await world(server);
    const key = randomUUID();
    await w.db.runTxn(
      async (tx) => {
        await tx.get(w.b); // the SDK guards it with "unchanged"
        tx.check(w.a, (a) => a.balance.ge(dec("0")));
        w.move(tx, w.a, dec("1"), "s1"); // increment, require, insert
      },
      { key },
    );
    const stored = await w.db.txnResult(key);
    // A `require` is stored as an update and keeps its receipt, in the order sent (after the writes).
    assert.deepEqual(
      stored?.receipts.map((r) => r.outcome),
      ["updated", "inserted", "updated"],
    );
  });

  await context.test("a projection is read only", async () => {
    const w = await world(server);
    const p = await w.db.repository(Balance).get(w.db.ref(Customer, w.cid).child(Balance, "1"));
    assert.equal(p.balance.toString(), "100.00");
    await assert.rejects(w.db.save(p), /read only/);
  });
});

// OliviaDB/oliviadb#107 for the own-classes API: a write queued on a `tx` that was kept after its run
// would reach nobody. It is TxnClosedError after a sent, a refused and a repeated run.
test("a tx kept after its run takes no more", { skip }, async (context: TestContext) => {
  const server = await ModelServer.start(BANK.olv());
  context.after(() => server.close());
  const w = await world(server);

  let kept: Tx | undefined;
  await w.db.transaction(async (tx) => {
    kept = tx;
    (await tx.get(w.a)).note = "n";
    tx.save(await tx.get(w.a));
  });
  assert.throws(() => kept!.delete(w.a), TxnClosedError);
  assert.throws(() => kept!.insert(new Customer({ id: "late", name: "L", email: "late@x" })), TxnClosedError);

  await assert.rejects(
    w.db.transaction((tx) => {
      kept = tx;
      throw new Error("no");
    }),
    /no/,
  );
  assert.throws(() => kept!.delete(w.a), TxnClosedError);
});
