// SPDX-License-Identifier: Apache-2.0
// What the parsers of dates, timestamps and decimals take and refuse (OliviaDB/oliviadb#341):
// conformance/value-parse.json of the specification, kept here as a copy with its hash pinned.
// The expected numbers were computed with Python's datetime and decimal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Decimal, Instant, PlainDate } from "../src/dsl.ts";
import { Decimal as Decimal2 } from "../src/v2.ts";

const PINNED = "d3c909e50457a058f500776ce8fd69a3ec6a146e6788740dcd88679f499e9e12";
const raw = readFileSync(new URL("./conformance/value-parse.json", import.meta.url));
assert.equal(
  createHash("sha256").update(raw).digest("hex"),
  PINNED,
  "the copy differs from the specification's file: update both",
);
const doc = JSON.parse(raw.toString("utf8")) as {
  version: number;
  date: { accept: { text: string; days: number }[]; refuse: string[] };
  timestamp: { accept: { text: string; micros: string }[]; refuse: string[] };
  decimal: { accept: { text: string; unscaled: string; scale: number }[]; refuse: string[] };
};
assert.equal(doc.version, 1, "a conformance version this client does not know");

test("dates parse as the table says", () => {
  for (const c of doc.date.accept) assert.equal(PlainDate.parse(c.text).days, c.days, c.text);
  for (const s of doc.date.refuse) assert.throws(() => PlainDate.parse(s), JSON.stringify(s));
});

test("timestamps parse as the table says", () => {
  for (const c of doc.timestamp.accept) assert.equal(Instant.parse(c.text).micros, BigInt(c.micros), c.text);
  for (const s of doc.timestamp.refuse) assert.throws(() => Instant.parse(s), JSON.stringify(s));
});

test("both decimal types parse as the table says", () => {
  for (const c of doc.decimal.accept) {
    const d = Decimal.parse(c.text);
    assert.deepEqual([d.unscaled, d.scale], [BigInt(c.unscaled), c.scale], c.text);
    assert.equal(Decimal2.parse(c.text).toString(), c.text);
  }
  for (const s of doc.decimal.refuse) {
    assert.throws(() => Decimal.parse(s), JSON.stringify(s));
    assert.throws(() => Decimal2.parse(s), JSON.stringify(s));
  }
});
