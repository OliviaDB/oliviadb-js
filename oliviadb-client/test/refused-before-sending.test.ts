// SPDX-License-Identifier: Apache-2.0
// A broken page cursor is an invalid request, and a key part that is empty is not sent: `Product/` is
// the listing of all products, so a read of "" answered 403 about listing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { InvalidRequestError } from "../src/index.ts";
import { DecodeError, Path } from "../src/dsl.ts";
import { EntityDb, InvalidCursorError, entity } from "../src/model.ts";
import { aggregate, f, k, schema, t } from "../src/schema.ts";

const product = aggregate("Product", { key: [k("id", t.string(8))], fields: { name: f(t.string(8)) } });
class Product extends entity(product) {}
const shop = schema("shop", 1, { aggregates: [product] });

test("an empty key part is refused before anything is sent", () => {
  assert.throws(() => Path.root("Product").key(""), InvalidRequestError);
  const client = {
    requestText: () => {
      throw new Error("sent");
    },
  };
  // open() asks the server first; the address is built without it.
  const Db = EntityDb as unknown as new (...of: unknown[]) => EntityDb;
  const db = new Db(client, shop, [Product]);
  assert.throws(() => db.ref(Product, ""), InvalidRequestError);
  assert.equal(db.ref(Product, "p").path, "Product/p");
});

test("a broken cursor is an invalid request and still a DecodeError", () => {
  const e = new InvalidCursorError("this text is not a cursor of a listing");
  assert.ok(e instanceof DecodeError);
  assert.equal(e.status, 400);
  assert.equal(e.type, "invalid-request");
  assert.ok(!(new TypeError("x") instanceof InvalidCursorError));
  assert.ok(!(new DecodeError("x") instanceof InvalidCursorError));
});
