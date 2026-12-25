// SPDX-License-Identifier: Apache-2.0
// `toJson(false)` is for a node read; of a listing's answer it is the caller's mistake and says so
// (OliviaDB/oliviadb#952). The answers are built from the "valid" case of
// test/conformance/native-refusals.json: a head of 14 bytes (flags, version, base) and one node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Rows, decodeDescribe } from "../src/native.ts";

const { cases } = JSON.parse(readFileSync(new URL("conformance/native-refusals.json", import.meta.url), "utf8")) as {
  cases: Array<{ name: string; describe: string; rows: string }>;
};
const valid = cases.find((c) => c.name === "valid")!;
const [id, desc] = decodeDescribe(Buffer.from(valid.describe, "hex"));
const one = Buffer.from(valid.rows, "hex");
const head = one.subarray(0, 14);
const node = one.subarray(14);

function answer(...parts: Uint8Array[]): Rows {
  const r = new Rows();
  r.frames.push([Buffer.concat(parts), new Map([[id, desc]])]);
  return r;
}

test("a node read gives its node", () => {
  assert.equal((answer(head, node).toJson(false) as { path: string }).path, "Acct/A00001");
});

for (const [name, parts] of [
  ["two nodes", [head, node, node]],
  ["no node", [head]],
] as const) {
  test(`a listing of ${name} is not a node read`, () => {
    const r = answer(...parts);
    assert.throws(() => r.toJson(false), { name: "TypeError", message: /pass true to toJson/ });
    assert.equal((r.toJson(true) as { nodes: unknown[] }).nodes.length, parts.length - 1);
  });
}

test("a listing with a next page is not a node read", () => {
  const r = answer(head, node);
  r.next = "A00001";
  assert.throws(() => r.toJson(false), TypeError);
});
