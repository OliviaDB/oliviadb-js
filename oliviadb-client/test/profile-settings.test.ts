// SPDX-License-Identifier: Apache-2.0
// A profile's settings are checked when the schema is written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate, k, schema, SchemaError, t } from "../src/schema.ts";

const item = aggregate("Item", { key: [k("id", t.string(8))], fields: {} });

function written(setting: string): string {
  return schema("shop", 1, {
    aggregates: [item],
    profiles: [{ name: "app", service: "app", settings: [setting], grants: ["get Item/{id}"] }],
  }).olv();
}

test("statements of the schema language are written", () => {
  for (const setting of [
    'identity oidc client "support-ui"',
    "mode observe",
    "consistency follower max_lag 2s, as_of allowed",
    "txn scope cross max 100 records on (Item)",
    'purpose "support // tickets"',
    "idempotency keep 7d",
    'rows Item where id in ("a", "b")',
    "mask Item.id partial(4, fixed)",
    "pii masked on Item",
    "approve proposals of agent_a, agent_b",
    "quota 10 calls/min",
    "txn scope cross  // the default bound",
  ])
    assert.ok(written(setting).includes(setting), setting);
});

test("a slip is refused by the program that declares it", () => {
  for (const [setting, form] of [
    ["txn scope cross max 100", "max N records"],
    ["txn scope cross max 1 records", "at least 2"],
    ["idempotency keep 1 day", "idempotency keep DURATION"],
    ["consistency eventual", "consistency strong|follower"],
    ["quota 10/min", "quota N calls"],
    ["isolation serializable", "a setting starts with"],
    ["toString", "a setting starts with"],
  ] as const)
    assert.throws(
      () => written(setting),
      (e: unknown) => e instanceof SchemaError && e.message.includes(form) && e.message.includes('"app"'),
      setting,
    );
});

test("a grant ends with a key or a type as its verb says", () => {
  const granted = (grant: string): string =>
    schema("shop", 1, { aggregates: [item], profiles: [{ name: "app", service: "app", grants: [grant] }] }).olv();
  for (const grant of [
    "get Item/{id}/**",
    "update Item/{id}/Part/*",
    "delete Item/{id}/Part/{no}",
    "list Item limit 100",
    "insert Item/{id}/Part",
    "propose update Item/{id}",
    "insert Item/**/Note",
  ])
    assert.ok(granted(grant).includes(grant), grant);
  const one = "names one node: end the path with a key ({name} or *)";
  const many = "names a type of nodes: end the path with a type";
  for (const [grant, verb, path, why] of [
    ["update Item/{id}/Part", "update", "Item/{id}/Part", one],
    ["get Item", "get", "Item", one],
    ["delete Item  // all of them", "delete", "Item", one],
    ["propose update Item", "update", "Item", one],
    ["list Item/{id}", "list", "Item/{id}", many],
    ["insert Item/{id}/**", "insert", "Item/{id}/**", many],
  ] as const)
    for (const declare of [granted, written])
      assert.throws(
        () => declare(grant),
        (e: unknown) => e instanceof SchemaError && e.message === `profile app: ${verb} ${path}: ${verb} ${why}`,
        grant,
      );
});
