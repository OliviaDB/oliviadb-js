// SPDX-License-Identifier: Apache-2.0
// What the decoder reads and what it refuses of a descriptor and its rows (spec
// native-protocol.md section 5, "What a client refuses"). The cases are a copy of the spec's
// conformance/native-refusals.json, checked by its hash (OliviaDB/oliviadb#967).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NativeProtocolError, Rows, decodeDescribe } from "../src/native.ts";

const SPEC_SHA256 = "c6256394d389788090cf521a948e4f27a5799a09e1607bfaddec679e45be0451";
const raw = readFileSync(new URL("conformance/native-refusals.json", import.meta.url));
const { cases } = JSON.parse(raw.toString("utf8")) as {
  cases: Array<{ name: string; outcome: "read" | "refused"; describe: string; rows: string }>;
};

test("the case file is the spec's", () => {
  assert.equal(createHash("sha256").update(raw).digest("hex"), SPEC_SHA256);
});

/** Everything a caller can ask of an answer. */
function read(describe: string, rows: string): void {
  const [id, desc] = decodeDescribe(Buffer.from(describe, "hex"));
  const r = new Rows();
  r.frames.push([Buffer.from(rows, "hex"), new Map([[id, desc]])]);
  for (const node of r.nodes()) {
    node.keyParts();
    node.segment();
    for (const f of node.desc.fields) {
      node.str(f);
      node.int(f);
      node.decimal(f);
      node.timestamp(f);
      node.date(f);
      node.json(f);
    }
  }
  r.toJson(false);
  r.toJson(true);
}

for (const c of cases) {
  test(`${c.outcome}: ${c.name}`, () => {
    if (c.outcome === "read") read(c.describe, c.rows);
    else assert.throws(() => read(c.describe, c.rows), NativeProtocolError);
  });
}
