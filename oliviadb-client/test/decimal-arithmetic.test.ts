// SPDX-License-Identifier: Apache-2.0
// `Decimal` against the arithmetic cases of the specification:
// `conformance/decimal-arithmetic.json`, kept here as a copy with its hash pinned.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Decimal, type RoundingMode } from "../src/v2.ts";

const raw = readFileSync(new URL("./conformance/decimal-arithmetic.json", import.meta.url));
// SHA-256 of conformance/decimal-arithmetic.json in oliviadb-spec.
const SHA256 = "6a6a0c12e904809486f0f45fb2e3fb45c09e24a9677369a112a1aa6b02d2d292";
const cases = JSON.parse(raw.toString("utf8")) as {
  multiply: { a: string; b: string; product: string }[];
  round: { value: string; scale: number; mode: RoundingMode; result?: string; error?: boolean }[];
};

test("the file is the specification's", () => {
  assert.equal(createHash("sha256").update(raw).digest("hex"), SHA256);
});

test("multiply", () => {
  for (const c of cases.multiply) assert.equal(Decimal.parse(c.a).mul(Decimal.parse(c.b)).toString(), c.product);
});

test("round", () => {
  for (const c of cases.round) {
    const rounded = (): string => Decimal.parse(c.value).rescale(c.scale, c.mode).toString();
    if (c.error) assert.throws(rounded, JSON.stringify(c));
    else assert.equal(rounded(), c.result, JSON.stringify(c));
  }
});
