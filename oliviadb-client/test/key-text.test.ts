// SPDX-License-Identifier: Apache-2.0
// The text of a key: conformance/key-text.json, the specification's cases, which the server and
// every client read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { encodeKey, parseKey } from "../src/v2.ts";

const HASH = "89c4bec1c28cec1bfb09cf58946ff389f19add63c4a930e5aeb44746f30639c7";

test("the shared key text cases", () => {
  const raw = readFileSync(new URL("./conformance/key-text.json", import.meta.url));
  assert.equal(createHash("sha256").update(raw).digest("hex"), HASH);
  const cases = JSON.parse(raw.toString()) as {
    version: number;
    write: { levels: string[][]; text: string }[];
    read: { levels: string[][]; text: string }[];
    refuse: string[];
  };
  assert.equal(cases.version, 1);
  for (const c of cases.write) assert.equal(encodeKey(c.levels), c.text);
  for (const c of [...cases.write, ...cases.read]) assert.deepEqual(parseKey(c.text), c.levels, c.text);
  for (const t of cases.refuse) assert.throws(() => parseKey(t), Error, t);
});
