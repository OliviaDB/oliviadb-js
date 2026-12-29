// SPDX-License-Identifier: Apache-2.0
// `conformance/model-twins.json` of the specification: a child with a unique key, two children with one
// key and a child without a key, each listed, read, saved, referred to and deleted. Run over every
// transport by the tests that import it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { aggregate, child, f, k, schema, t } from "../src/schema.ts";
import { Address, EntityDb, Ref, entity, type ModelClient } from "../src/model.ts";

interface Step {
  do: "insert" | "list" | "get" | "save" | "delete" | "ref" | "follow";
  type: Type;
  number?: string;
  label: string;
  labels: string[];
  as: string;
  at: string;
}
type Type = "Item" | "Order" | "Note";

export const DOC = JSON.parse(readFileSync(join(import.meta.dirname, "conformance", "model-twins.json"), "utf8")) as {
  schema: string;
  cases: { name: string; steps: Step[] }[];
};

const number = [k("number", t.string(8))];
const label = { label: f(t.string(8)) };
const itemNode = child("Item", { key: number, unique: true, fields: label });
const orderNode = child("Order", { key: number, duplicate: true, fields: label });
const noteNode = child("Note", { ordered: true, fields: label });
const shopNode = aggregate("Shop", {
  key: [k("id", t.string(36))],
  fields: {
    pick_item: f(t.ref<Item>("Shop/Item"), { optional: true }),
    pick_order: f(t.ref<Order>("Shop/Order"), { optional: true }),
    pick_note: f(t.ref<Note>("Shop/Note"), { optional: true }),
  },
  children: { items: itemNode, orders: orderNode, notes: noteNode },
});

class Shop extends entity(shopNode) {}
class Item extends entity(itemNode) {}
class Order extends entity(orderNode) {}
class Note extends entity(noteNode) {}

// The classes have the same field; a case names which one a step is about.
const TYPES = { Item, Order, Note } as unknown as Record<Type, typeof Item>;
const SCHEMA = schema("twins", 1, { aggregates: [shopNode] });

/** `client` gives a client of a database that serves `DOC.schema`. */
export function twinCases(client: () => ModelClient, skip: boolean | string): void {
  for (const { name, steps } of DOC.cases) {
    test(`conformance: ${name}`, { skip }, async () => {
      const db = await EntityDb.open(client(), SCHEMA, [Shop, Item, Order, Note]);
      const id = randomUUID();
      await db.insert(new Shop({ id }));
      const shop = db.ref(Shop, id);
      const kept = new Map<string, { type: Type; address: Address<Item> }>();
      const pick = (type: Type) => `pick_${type.toLowerCase()}`;
      for (const [n, step] of steps.entries()) {
        const at = `step ${n}: ${JSON.stringify(step)}`;
        const of = () => kept.get(step.at)!;
        const repo = () => db.repository(TYPES[of().type]);
        if (step.do === "insert") {
          const values = step.number === undefined ? { label: step.label } : { number: step.number, label: step.label };
          const r = await db.insertUnder(shop, new TYPES[step.type](values as never));
          kept.set(step.as, { type: step.type, address: r.address });
        } else if (step.do === "list") {
          const got: string[] = [];
          for await (const o of db.repository(TYPES[step.type]).list(shop)) got.push(o.label);
          assert.deepEqual(got, step.labels, at);
        } else if (step.do === "get") {
          assert.equal((await repo().get(of().address)).label, step.label, at);
        } else if (step.do === "save") {
          const loaded = await repo().get(of().address);
          loaded.label = step.label;
          await db.save(loaded);
        } else if (step.do === "delete") {
          await db.delete(of().address);
        } else if (step.do === "ref") {
          const holder = await db.repository(Shop).get(shop);
          Object.assign(holder, { [pick(of().type)]: new Ref(of().address) });
          await db.save(holder);
        } else {
          const holder = (await db.repository(Shop).get(shop)) as unknown as Record<string, Ref<Item>>;
          const got = await db.repository(TYPES[step.type]).get(holder[pick(step.type)]);
          assert.equal(got.label, step.label, at);
        }
      }
    });
  }
}
