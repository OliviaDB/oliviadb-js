// SPDX-License-Identifier: Apache-2.0
// What the type checker says about the model's classes (spec sdk-model.md 11): `tsc` checks this file
// with the tests; each `@ts-expect-error` is a mistake it has to refuse. Nothing here runs.
import { test } from "node:test";
import { aggregate, child, condition, f, k, t, value } from "../src/schema.ts";
import { Decimal, entity, type EntityDb, type Instance, type Receipt, type Tx, type Version } from "../src/model.ts";

const orderNode = child("Order", {
  key: [k("number", t.int32)],
  fields: { total: f(t.decimal(12, 2)) },
});
const customerNode = aggregate("Customer", {
  key: [k("id", t.string(32))],
  fields: { name: f(t.string(80)), balance: f(t.decimal(12, 2)), note: f(t.string(20), { optional: true }) },
  children: { orders: orderNode },
  conditions: { funds: condition("after balance >= 0") },
  version: "version",
});
class Customer extends entity(customerNode) {
  greeting(): string {
    return `Hello ${this.name}`;
  }
}
class Order extends entity(orderNode) {}

/** A value type (spec sdk-model.md 1.1): the field has the application's type, not the stored one. */
class Email {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
const email = value(
  t.string(120),
  (stored) => new Email(stored),
  (e) => e.text,
);
const contactNode = aggregate("Contact", { key: [k("id", t.string(8))], fields: { email: f(email) } });
class Contact extends entity(contactNode) {}

export function valueTypes(c: Contact): void {
  const e: Email = c.email;
  new Contact({ id: "1", email: e });
  // @ts-expect-error the stored type is not the field's type
  c.email = "ada@example.com";
}

export async function mistakes(db: EntityDb, tx: Tx): Promise<void> {
  const at = db.ref(Customer, "C1");
  const c: Customer = await db.repository(Customer).get(at, { fetch: (x) => [x.orders] });
  const id: string = c.id;
  const balance: Decimal = c.balance;
  const note: string | null = c.note;
  const version: Version = c.version;
  c.name = c.greeting() + id + String(balance) + String(note) + String(version);
  for await (const order of c.orders) {
    const o: Order = order;
    const n: number = o.number;
    c.note = String(n);
  }
  const values: Instance<typeof customerNode> | undefined = undefined;
  const receipt: Receipt<Customer> = await db.save(c);
  receipt.value?.greeting();
  new Customer({ id: "C2", name: "Bo", balance: Decimal.parse("0") });
  tx.require(at, (x) => x.funds);
  tx.increment(at, (x) => x.balance, Decimal.parse("1"));
  void values;

  // @ts-expect-error a field that the node does not have
  c.title = "x";
  // @ts-expect-error a number for a string
  c.name = 1;
  // @ts-expect-error a number for a decimal
  c.balance = 1.5;
  // @ts-expect-error a required field is not null
  c.name = null;
  // @ts-expect-error the version is read only
  c.version = version;
  // @ts-expect-error a value the node needs is missing
  new Customer({ id: "C3", name: "Bo" });
  // @ts-expect-error not a field of the node
  new Customer({ id: "C3", name: "Bo", balance, age: 1 });
  // @ts-expect-error a condition on the wrong type
  tx.check(at, (x) => x.balance.ge("1"));
  // @ts-expect-error no such declared condition
  tx.require(at, (x) => x.fund);
  // @ts-expect-error an order's address for a customer's repository
  await db.repository(Customer).get(at.child(Order, 1));
}

test("the model's types are checked by tsc", () => {});
