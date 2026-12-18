// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#344: a reference is built from a typed node path, whose key parts are
// percent-encoded (spec/path-keys.md), so the caller does not encode and the reference equals
// the one read back.
import assert from "node:assert/strict";
import test from "node:test";
import { NodePath, Path, Ref } from "../src/dsl.ts";
import { Ref as RefV2 } from "../src/v2.ts";

const customer = {
  type: "Customer",
  layout: "sha256:00",
  numbered: [],
  key: {},
  twin: false,
  fields: {},
  writable: [],
  children: {},
} as never;

test("Ref.to takes the key parts of a typed path, encoded as the server writes them", () => {
  const space = Ref.to(new NodePath(Path.root("Customer").key("S 1"), customer));
  assert.equal(space.text, "S%201");
  assert.ok(space.equals(new Ref("S%201")), "equals the reference read back");
  assert.equal(Ref.to(new NodePath(Path.root("Customer").key("a,b"), customer)).text, "a%2Cb");
  assert.equal(JSON.stringify({ customer: space }), '{"customer":"S%201"}');
  assert.equal(space.isNone(), false);
});

test("Ref.keyParts gives the decoded key parts, one per level", () => {
  assert.deepEqual(Ref.to(new NodePath(Path.root("Customer").key("S 1"), customer)).keyParts, ["S 1"]);
  assert.deepEqual(new Ref("").keyParts, []);
});

test("Ref.key is the typed key: the path of a reference made by `to`, the one the generated code gives a read reference, a refusal for bare text", () => {
  const p = new NodePath(Path.root("Customer").key("S 1"), customer);
  assert.equal(Ref.to(p).key(), p);
  assert.equal(new Ref("S%201", (r) => `key:${r.text}`).key(), "key:S%201");
  assert.throws(() => new Ref("S%201").key(), /no typed key/);
});

test("v2 Ref.key gives the decoded key parts", () => {
  assert.deepEqual(new RefV2("C1/N%2F2").key(), ["C1", "N/2"]);
  assert.deepEqual(new RefV2("a,b%2Cc").key(), ["a", "b,c"]);
});
