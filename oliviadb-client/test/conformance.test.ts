// SPDX-License-Identifier: Apache-2.0
// The cross-language conformance cases of the specification (OliviaDB/oliviadb#150):
// conformance/value-text.json, kept here as a copy because CI has no checkout of the
// specification. The copy's hash is pinned; change the file and the hash together when the
// specification's file changes. The expected texts were computed outside OliviaDB (Python's
// decimal and datetime).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dateText, decimalText, timestampText } from "../src/native.ts";

const PINNED = "a5f3a98c3e850844ebdcadcb2f57cc93e31169f68e330550d53745d89b77b8b8";
const raw = readFileSync(new URL("./conformance/value-text.json", import.meta.url));
assert.equal(
  createHash("sha256").update(raw).digest("hex"),
  PINNED,
  "the copy differs from the specification's file: update both",
);
const doc = JSON.parse(raw.toString("utf8")) as {
  version: number;
  decimal: { unscaled: string; scale: number; text: string }[];
  date: { days: number; text: string }[];
  timestamp: { micros: string; text: string }[];
};
assert.equal(doc.version, 1, "a conformance version this client does not know");

test("decimal text conforms", () => {
  for (const c of doc.decimal) assert.equal(decimalText(BigInt(c.unscaled), c.scale), c.text, JSON.stringify(c));
});

test("date text conforms", () => {
  for (const c of doc.date) assert.equal(dateText(c.days), c.text, JSON.stringify(c));
});

test("timestamp text conforms", () => {
  for (const c of doc.timestamp) assert.equal(timestampText(BigInt(c.micros)), c.text, JSON.stringify(c));
});
