// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#557: the path a generated `X.node(model)` makes the typed path of is the one the server
// named when it read the node, at every level. `decode` remembers it by the model object;
// `requireServerPath` (which the generated `node` calls first) refuses a model whose `path` was changed after
// the read, a copy, and a model that was not read. Expected values follow from the contract
// (spec/path-keys.md: a path is `Type/key/Type/key`; the model holds only its own key).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RequestRefusedError, V, decode, requireServerPath } from "../src/dsl.ts";

const account = {
  type: "Customer/Account",
  layout: "sha256:00",
  numbered: [],
  key: { number: { name: "number", conv: V.str, required: true } },
  twin: false,
  fields: { label: { name: "label", conv: V.str, required: true } },
  writable: ["label"],
  children: {},
  decl: { label: { name: "label", conv: V.str, required: true } },
} as never;

const node = {
  path: "Customer/A/Account/A1",
  version: 3,
  type: "Account",
  layout: "sha256:00",
  key: { number: "A1" },
  fields: { label: "x" },
};

test("a decoded model is the path the server named (#557)", () => {
  const m = decode<{ number: string; label: string; path: string }>(account, node);
  assert.equal(m.path, "Customer/A/Account/A1");
  requireServerPath(m, "Account");
});

test("a copy, a changed path and a model that was built are refused at every level (#557)", () => {
  const m = decode<{ number: string; label: string; path: string }>(account, node);
  for (const forged of ["Customer/B/Account/A1", "Customer/A/Account/A1~01", ""])
    assert.throws(() => requireServerPath({ ...m, path: forged }, "Account"), RequestRefusedError, forged);
  // a copy whose path is the same one is another object: read the node again
  assert.throws(() => requireServerPath({ ...m }, "Account"), RequestRefusedError);
  assert.throws(
    () => requireServerPath({ number: "A1", label: "x", path: m.path } as never, "Account"),
    RequestRefusedError,
  );
  assert.throws(() => requireServerPath(JSON.parse(JSON.stringify(m)), "Account"), RequestRefusedError);
  assert.throws(() => requireServerPath({ number: "A1", label: "x" } as never, "Account"), RequestRefusedError);
});
