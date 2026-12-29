// SPDX-License-Identifier: Apache-2.0
// Children that share a key (a child that is not `unique`) or have none: each is read, listed, looked
// up, changed and deleted at an address of its own. Run over HTTP and on an embedded database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { aggregate, child, f, k, schema, t } from "../src/schema.ts";
import { EntityDb, Ref, entity, variant, type ModelClient } from "../src/model.ts";

const fields = { status: f(t.string(36)), at: f(t.int64), note: f(t.string(16)) };
const tagNode = child("Tag", { key: [k("name", t.string(8))], unique: true, fields: { text: f(t.string(8)) } });
const markNode = child("Mark", { key: [k("name", t.string(8))], unique: true, fields: { text: f(t.string(8)) } });
const orderNode = child("Order", { key: [k("number", t.string(8))], fields, children: { tags: tagNode } });
const itemNode = child("Item", {
  key: [k("number", t.string(8))],
  unique: true,
  fields,
  children: { marks: markNode },
});
const noteNode = child("Note", { ordered: true, fields: { text: f(t.string(16)) } });
const lineNode = child("Line", {
  key: [k("number", t.string(8))],
  discriminator: "kind",
  cases: {
    goods: { code: "G", fields: { name: f(t.string(8)) } },
    fee: { code: "F", fields: { amount: f(t.int64) } },
  },
});
const shopNode = aggregate("Shop", {
  key: [k("id", t.string(36))],
  fields: { pick: f(t.ref<Order>("Shop/Order"), { optional: true }) },
  children: { orders: orderNode, items: itemNode, notes: noteNode, lines: lineNode },
});

class Shop extends entity(shopNode) {}
class Order extends entity(orderNode) {}
class Item extends entity(itemNode) {}
class Note extends entity(noteNode) {}
class Line extends entity(lineNode) {}
class Goods extends variant(Line, "goods") {}
class Fee extends variant(Line, "fee") {}
class Tag extends entity(tagNode) {}
class Mark extends entity(markNode) {}
const CLASSES = [Shop, Order, Item, Note, Line, Goods, Fee, Tag, Mark];

export const SHOP = schema("shop", 1, {
  aggregates: [shopNode],
  indexes: [
    { name: "orders_by_status", on: orderNode, fields: ["status", "at"] },
    { name: "items_by_status", on: itemNode, fields: ["status", "at"] },
  ],
  profiles: [
    {
      name: "app",
      service: "app",
      settings: ["consistency strong", "idempotency keep 1d", "txn scope cross"],
      grants: [
        "get Shop/{id}/**",
        "insert Shop",
        "update Shop/{id}",
        "insert Shop/{id}/Order",
        "update Shop/{id}/Order/{number}",
        "delete Shop/{id}/Order/{number}",
        "insert Shop/{id}/Item",
        "update Shop/{id}/Item/{number}",
        "delete Shop/{id}/Item/{number}",
        "insert Shop/{id}/Note",
        "update Shop/{id}/Note/*",
        "delete Shop/{id}/Note/*",
        "insert Shop/{id}/Order/{number}/Tag",
        "insert Shop/{id}/Item/{number}/Mark",
        "insert Shop/{id}/Line",
        "update Shop/{id}/Line/{number}",
        "lookup orders_by_status -> Shop",
        "lookup items_by_status -> Shop",
      ],
    },
  ],
});

/** `client` gives a client of the database with {@link SHOP}. */
export function twinTests(client: () => ModelClient, skip: boolean | string): void {
  async function world() {
    const db = await EntityDb.open(client(), SHOP, CLASSES);
    const id = randomUUID();
    await db.insert(new Shop({ id }));
    return { db, shop: db.ref(Shop, id), status: randomUUID() };
  }
  const notes = async (l: AsyncIterable<{ note: string }>) => {
    let out = "";
    for await (const o of l) out += o.note;
    return out;
  };
  const all = async <T>(l: AsyncIterable<T>) => {
    const out: T[] = [];
    for await (const o of l) out.push(o);
    return out;
  };

  for (const [name, of, keys] of [
    ["two children with one key", Order, ["o-1", "o-1", "o-2"]],
    ["a unique child", Item, ["i-1", "i-2", "i-3"]],
  ] as const) {
    test(`${name}: each hit is read, changed and deleted at its own address`, { skip }, async () => {
      // The two classes have the same fields; their children differ.
      const cls = of as typeof Order;
      const { db, shop, status } = await world();
      for (const [n, number] of keys.entries())
        await db.insertUnder(shop, new cls({ number, status, at: BigInt(n + 1), note: "abc"[n] }));
      const repo = db.repository(cls);
      const byStatus = repo.listBy([(o) => o.status, (o) => o.at], [status]);
      assert.equal(await notes(byStatus), "abc");
      assert.equal(await notes(byStatus.from(2n).to(3n)), "bc");
      const first = await byStatus.limit(2).page();
      assert.equal(first.items.map((o) => o.note).join(""), "ab");
      const rest = await byStatus.limit(2).after(first.cursor!).page();
      assert.equal(rest.items.map((o) => o.note).join(""), "c");
      assert.equal(await notes(repo.list(shop)), "abc");

      const [a, b, c] = await all(byStatus);
      const [ra, rb, rc] = [new Ref(a), new Ref(b), new Ref(c)];
      assert.ok(!ra.equals(rb) && !rb.equals(rc));
      assert.equal((await repo.get(rb)).note, "b");
      b.note = "b2";
      await db.save(b);
      const loaded = await repo.get(rc);
      loaded.note = "c2";
      await db.save(loaded);
      await db.delete(a);
      assert.equal(await notes(byStatus), "b2c2");
      assert.equal(await repo.find(ra), undefined);
      await db.delete(await repo.get(rb));
      assert.equal(await notes(byStatus), "c2");
    });
  }

  test("an inserted object, a fetched child and a stored reference name one of them", { skip }, async () => {
    const { db, shop, status } = await world();
    const a = new Order({ number: "o-1", status, at: 1n, note: "a" });
    const first = await db.insertUnder(shop, a);
    const second = await db.insertUnder(shop, new Order({ number: "o-1", status, at: 2n, note: "b" }));
    assert.notEqual(first.address.path, second.address.path);
    a.note = "a2";
    await db.save(a);
    const got = await db.repository(Shop).get(shop, { fetch: (s) => [s.orders] });
    const fetched = (await all(got.orders))[1];
    fetched.note = "b2";
    await db.save(fetched);
    const byStatus = db.repository(Order).listBy([(o) => o.status, (o) => o.at], [status]);
    assert.equal(await notes(byStatus), "a2b2");
    const holder = await db.repository(Shop).get(shop);
    holder.pick = new Ref(fetched);
    await db.save(holder);
    const pick = (await db.repository(Shop).get(shop)).pick!;
    assert.ok(pick.equals(new Ref(fetched)));
    assert.equal((await db.repository(Order).get(pick)).note, "b2");
    await db.delete(first.address);
    assert.equal(await notes(byStatus), "b2");
  });

  test("a child without a key", { skip }, async () => {
    const { db, shop } = await world();
    const a = new Note({ text: "a" });
    await db.insertUnder(shop, a);
    await db.insertUnder(shop, new Note({ text: "b" }));
    a.text = "a2";
    await db.save(a);
    const repo = db.repository(Note);
    const b = new Ref((await all(repo.list(shop)))[1]);
    assert.equal((await repo.get(b)).text, "b");
    await db.delete(await repo.get(b));
    assert.deepEqual(
      (await all(repo.list(shop))).map((n) => n.text),
      ["a2"],
    );
  });

  test("the case of one of two children with one key is changed", { skip }, async () => {
    const { db, shop } = await world();
    await db.insertUnder(shop, new Goods({ number: "l-1", name: "tea" }));
    await db.insertUnder(shop, new Goods({ number: "l-1", name: "salt" }));
    const repo = db.repository(Line);
    const salt = (await all(repo.list(shop)))[1];
    await db.changeCase(salt, new Fee({ number: "l-1", amount: 5n }));
    const [one, two] = await all(repo.list(shop));
    assert.deepEqual(
      [one.constructor, (one as Goods).name, two.constructor, (two as Fee).amount],
      [Goods, "tea", Fee, 5n],
    );
  });

  test("a child below one inserted in the same transaction", { skip }, async () => {
    const { db, shop, status } = await world();
    await db.runTxn(async (tx) => {
      const item = tx.insertUnder(shop, new Item({ number: "i-1", status, at: 1n, note: "a" }));
      tx.insertUnder(item.address, new Mark({ name: "m-1", text: "x" }));
    });
    await assert.rejects(
      db.runTxn(async (tx) => {
        const order = tx.insertUnder(shop, new Order({ number: "o-1", status, at: 1n, note: "a" }));
        tx.insertUnder(order.address, new Tag({ name: "t-1", text: "x" }));
      }),
      /Order is not unique.*mark Order unique/,
    );
    const first = await db.insertUnder(shop, new Order({ number: "o-1", status, at: 1n, note: "a" }));
    await db.insertUnder(first.address, new Tag({ name: "t-1", text: "x" }));
  });

  test("two children with one key in one transaction", { skip }, async () => {
    const { db, shop, status } = await world();
    const key = randomUUID();
    await db.runTxn(
      async (tx) => {
        tx.insertUnder(shop, new Order({ number: "o-1", status, at: 1n, note: "a" }));
        tx.insertUnder(shop, new Order({ number: "o-1", status, at: 2n, note: "b" }));
      },
      { key },
    );
    assert.equal(await notes(db.repository(Order).listBy([(o) => o.status, (o) => o.at], [status])), "ab");
    const stored = (await db.txnResult(key))!;
    assert.notEqual(stored.receipts[0].address.path, stored.receipts[1].address.path);
  });
}
