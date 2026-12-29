// SPDX-License-Identifier: Apache-2.0
// The v2 facade (design sdk-0.6). Expected values are worked out by hand: RFC 3986 2.1/2.3 for key
// text, 2^53 = 9007199254740992 and u64 max = 18446744073709551615 for versions, the decimal
// arithmetic by hand, and the retry design 9.4 for the controller.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AttemptFailed,
  Change,
  type Codec,
  Decimal,
  Find,
  PlainDate,
  RUNTIME_ABI,
  Ref,
  Reported,
  RetryBudgets,
  RetryError,
  VERSION,
  Version,
  W,
  decodeKeyPart,
  encodeKey,
  encodeKeyPart,
  field,
  parseJson,
  parseKey,
  required,
  runRetry,
  Masked,
} from "../src/v2.ts";

test("a version is canonical unsigned text and read losslessly", () => {
  assert.equal(Version.parse("18446744073709551615").toString(), "18446744073709551615");
  assert.throws(() => Version.parse("18446744073709551616"), /64 bits/);
  assert.throws(() => Version.parse("01"), /canonical/);
  assert.throws(() => Version.parse("-1"), /canonical/);
  assert.throws(() => Version.parse(""), /canonical/);
  // 2^53-1 is exact, 2^53 and above are never taken from a double.
  assert.equal(Version.fromJson(9007199254740991).toString(), "9007199254740991");
  assert.throws(() => Version.fromJson(9007199254740992), /rounded/);
  assert.throws(() => Version.fromJson(1.5), /rounded/);
  assert.throws(() => Version.fromJson(-1), /rounded/);
  // The token text survives parseJson: 2^53+1 parses to 2^53 as a double.
  const j = parseJson('{"version": 9007199254740993, "n": 5, "f": 1.5}') as Record<string, unknown>;
  assert.equal(Version.member(j, "version").toString(), "9007199254740993");
  assert.equal(j.n, 5);
  assert.equal(j.f, 1.5);
  assert.equal(Version.fromJson(parseJson("18446744073709551615")).toString(), "18446744073709551615");
  assert.throws(() => Version.fromJson(parseJson("18446744073709551616")), /64 bits/);
  assert.throws(() => Version.member({}, "version"), /missing/);
  assert.ok(Version.parse("9007199254740993").compare(Version.parse("9007199254740992")) > 0);
  assert.ok(Version.parse("2").equals(Version.parse("2")));
  assert.equal(JSON.stringify({ v: Version.parse("7") }), '{"v":"7"}');
});

test("decimals: exact, value order, scale kept, number refused", () => {
  const a = Decimal.parse("1.0");
  const b = Decimal.parse("1.00");
  assert.ok(a.eq(b));
  assert.equal(a.hashKey(), b.hashKey());
  assert.equal(b.toString(), "1.00");
  assert.equal(Decimal.parse("-0.00").hashKey(), Decimal.parse("0").hashKey());
  assert.equal(Decimal.parse("-0.00").toString(), "0.00");
  assert.equal(Decimal.parse("0.1").add(Decimal.parse("0.20")).toString(), "0.30");
  assert.equal(Decimal.parse("10.5").sub(Decimal.parse("0.75")).toString(), "9.75");
  assert.equal(Decimal.parse("1.5").mul(Decimal.parse("-2.0")).toString(), "-3.00");
  assert.equal(Decimal.parse("2.5").rescale(0, "half-even").toString(), "2");
  assert.equal(Decimal.parse("3.5").rescale(0, "half-even").toString(), "4");
  assert.equal(Decimal.parse("-2.5").rescale(0, "half-up").toString(), "-3");
  assert.equal(Decimal.parse("-2.1").rescale(0, "floor").toString(), "-3");
  assert.equal(Decimal.parse("-2.9").rescale(0, "down").toString(), "-2");
  assert.equal(Decimal.parse("2.1").rescale(0, "ceiling").toString(), "3");
  assert.equal(Decimal.parse("1.5").rescale(3, "exact").toString(), "1.500");
  assert.throws(() => Decimal.parse("1.5").rescale(0, "exact"), /non-zero digit/);
  assert.equal(Decimal.parse("1.00").rescale(0, "exact").toString(), "1");
  assert.throws(() => Decimal.parse(1.5 as unknown as string), TypeError);
  assert.throws(() => Decimal.parse("1e5"), /not a decimal/);
  // 63 digits fit, 64 do not.
  assert.equal(Decimal.parse("9".repeat(63)).toString(), "9".repeat(63));
  assert.throws(() => Decimal.parse("9".repeat(64)), /63 digits/);
  assert.throws(() => Decimal.parse("9".repeat(63)).add(Decimal.fromInt(1)), /63 digits/);
  assert.equal(
    Decimal.parse("12345678901234567890123456789012345678901.50").toString(),
    "12345678901234567890123456789012345678901.50",
  );
  assert.ok(Decimal.parse("0.000000000000000001").compare(Decimal.parse("0")) > 0);
});

test("key text vectors (as the server writes keys; ~ is reserved)", () => {
  const v: [string, string][] = [
    ["C1", "C1"],
    ["a/b", "a%2Fb"],
    ["%2F", "%252F"],
    ["a,b", "a%2Cb"],
    ["a b", "a%20b"],
    ["*", "%2A"],
    ["~x", "%7Ex"],
    ["$s", "%24s"],
    ["é", "%C3%A9"],
    ["a-b_c.d", "a-b_c.d"],
    ["a:b", "a:b"],
  ];
  for (const [raw, enc] of v) {
    assert.equal(encodeKeyPart(raw), enc);
    assert.equal(decodeKeyPart(enc), raw);
  }
  const t = encodeKey([["C1"], ["2024", "a/b"]]);
  assert.equal(t, "C1/2024,a%2Fb");
  assert.deepEqual(parseKey(t), [["C1"], ["2024", "a/b"]]);
  assert.notEqual(encodeKey([["P1"], ["1"]]), encodeKey([["P2"], ["1"]]));
  for (const t of ["a%2fb", "%41", "100%", "%G0", "*", "~", "a b", "é", "%FF"])
    assert.throws(() => decodeKeyPart(t), Error, t);
  assert.throws(() => parseKey(""), /at least one level/);
  assert.deepEqual(parseKey("a//b"), [["a"], [""], ["b"]]);
});

class FakeClock {
  t = 0;
  now() {
    return this.t;
  }
  async sleep(ms: number) {
    this.t += ms;
  }
}
const fail = (kind: "unsent" | "refused" | "lost" | "failed", extra: object = {}) =>
  new AttemptFailed({ kind, error: new Error(kind), ...extra });

test("retry: one send by default, writes with an unknown outcome are never sent again", async () => {
  const clock = new FakeClock();
  let sends = 0;
  await assert.rejects(
    runRetry(
      "read",
      RetryBudgets.single,
      async () => {
        sends++;
        throw fail("unsent");
      },
      { clock },
    ),
    (e: RetryError<Error>) => e.reason === "exhausted",
  );
  assert.equal(sends, 1);
  sends = 0;
  await assert.rejects(
    runRetry(
      "write",
      RetryBudgets.background,
      async () => {
        sends++;
        throw fail("lost");
      },
      { clock },
    ),
    (e: RetryError<Error>) => e.reason === "outcome-unknown",
  );
  assert.equal(sends, 1);
  sends = 0;
  const stats = { sends: 0, retries: 0, waitedMs: 0 };
  const r = await runRetry(
    "read",
    RetryBudgets.background,
    async (a) => {
      sends++;
      if (a.number < 3) throw fail("lost");
      return a.number;
    },
    { clock, stats },
  );
  assert.equal(r, 3);
  assert.deepEqual(stats, { sends: 3, retries: 2, waitedMs: 150 }); // 50 ms + 100 ms backoff
  // Never earlier than the server requires; a delay beyond the budget fails instead of sleeping.
  const c2 = new FakeClock();
  const ev: number[] = [];
  await runRetry(
    "write",
    RetryBudgets.background,
    async (a) => {
      if (a.number < 2) throw fail("refused", { retryAfterMs: 700 });
    },
    { clock: c2, observe: (e) => ev.push(e.waitMs) },
  );
  assert.deepEqual(ev, [700]);
  await assert.rejects(
    runRetry(
      "write",
      RetryBudgets.background,
      async () => {
        throw fail("refused", { retryAfterMs: 20_000 });
      },
      { clock: new FakeClock() },
    ),
    (e: RetryError<Error>) => e.reason === "rate-limited" && e.retryAfterMs === 20_000,
  );
  // The send ceiling is 5, the first send included.
  sends = 0;
  await assert.rejects(
    runRetry(
      "read",
      { deadlineMs: 1e9, maxSends: 5 },
      async () => {
        sends++;
        throw fail("unsent");
      },
      { clock: new FakeClock() },
    ),
  );
  assert.equal(sends, 5);
  // A definite failure is not retried; a transport cannot make its own attempt.
  await assert.rejects(
    runRetry(
      "read",
      RetryBudgets.background,
      async () => {
        throw fail("failed");
      },
      { clock },
    ),
    (e: RetryError<Error>) => e.reason === "failed",
  );
});

test("wire forms: big integers are strings, absent is not null is not a value", () => {
  const u64 = W.big(false);
  assert.equal(u64.encode(9007199254740993n), "9007199254740993");
  assert.equal(u64.encode(7n), 7);
  assert.equal(u64.decode("9007199254740993"), 9007199254740993n);
  assert.throws(() => W.int(8, false).decode(300), /u8/);
  assert.equal(W.int(32, true).decode(-5), -5);
  assert.throws(() => W.decimal.decode(1.5), /string/);
  assert.equal(W.decimal.encode(W.decimal.decode("1.50")), "1.50");
  const f = { a: null, b: "x" };
  assert.equal(field(f, "a", W.string), undefined);
  assert.equal(field(f, "c", W.string), undefined);
  assert.equal(required(f, "b", W.string), "x");
  assert.throws(() => required(f, "a", W.string), /missing/);
  const m = Masked.codec.decode("***-**-1234");
  assert.equal(m.display(), "***-**-1234");
  assert.throws(() => Masked.codec.encode(m), /never written back/);
  assert.deepEqual(W.bytes.decode("00ff"), Uint8Array.from([0, 255]));
  assert.equal(W.bytes.encode(Uint8Array.from([0, 255])), "00ff");
  assert.throws(() => W.oneOf(["a", "b"]).decode("c"), /one of/);
  assert.deepEqual(Change.set(1), { kind: "set", value: 1 });
  assert.equal(Reported.valueOf(Reported.value(3)), 3);
  assert.equal(Reported.valueOf(Reported.omitted), undefined);
});

test("PlainDate in v2 has no public raw constructor (#341)", () => {
  assert.equal(PlainDate.of(2026, 12, 16).toString(), "2026-12-16");
  assert.throws(() => PlainDate.of(2026, 2, 31), RangeError);
  assert.equal(PlainDate.fromEpochDays(0).toString(), "1970-01-01");
  // @ts-expect-error the v2 value has no construct signature: a year is not a count of days
  assert.throws(() => new PlainDate(2026), TypeError);
});

test("Ref.codecOf is the reference codec typed to its target; Ref.codec stays (#349)", () => {
  const codec: Codec<Ref<{ name: string }>> = Ref.codecOf<{ name: string }>();
  const r = codec.decode("customers/C1");
  assert.ok(r instanceof Ref);
  assert.equal(codec.encode(r), "customers/C1");
  assert.equal(Ref.codec.decode("x").text(), "x");
  assert.throws(() => codec.decode(7), /reference/);
});

test("a find reads hits with and without a root", () => {
  const f = new Find("Customer/Card", ["pan"], ["4111"], (n) => (n as { key: { id: string } }).key.id);
  const a = f.answer({
    index: "card_by_pan",
    next: "ab",
    results: [
      { path: "Customer/C1/Card/1", record: "Customer/C1", root: { key: { id: "C1" }, fields: {} } },
      { path: "Customer/C2/Card/1", record: "Customer/C2" },
    ],
  });
  assert.deepEqual([a.index, a.next], ["card_by_pan", "ab"]);
  assert.deepEqual([a.hits[0].root, a.hits[1].root, a.hits[1].path], ["C1", undefined, "Customer/C2/Card/1"]);
  assert.throws(() => f.answer({ index: "x" }), /results/);
  assert.throws(() => new Find("T", ["a", "b"], ["1"], (n) => n), /one value/);
});

test("a find reads the canonical shape=v2 answer (items/node)", () => {
  // OliviaDB/oliviadb#565, server shape.rs (GET /v1/find/<type>?shape=v2): items[] with node.
  const f = new Find("Customer/Card", ["pan"], ["4111"], (n) => (n as { key: { id: string } }).key.id);
  const a = f.answer({
    index: "card_by_pan",
    next: "ab",
    items: [
      { path: "Customer/C1/Card/1", record: "Customer/C1", node: { key: { id: "C1" }, fields: {} } },
      { path: "Customer/C2/Card/1", record: "Customer/C2" },
    ],
  });
  assert.deepEqual([a.index, a.next], ["card_by_pan", "ab"]);
  assert.deepEqual([a.hits[0].root, a.hits[1].root, a.hits[1].path], ["C1", undefined, "Customer/C2/Card/1"]);
});

// OliviaDB/oliviadb#341: `private` and the `mode` parameter are TypeScript checks only; plain
// JavaScript must meet the same refusals.
test("Decimal: no public constructor and a rounding mode is required at run time", () => {
  const D = Decimal as unknown as new (u: bigint, s: number) => Decimal;
  assert.throws(() => new D(5n, -2), /no public constructor/);
  const d = Decimal.parse("1.005") as unknown as { rescale(s: number, m?: string): Decimal };
  assert.throws(() => d.rescale(2), /rounding mode/);
  assert.throws(() => d.rescale(2, "nearest"), /rounding mode/);
  assert.equal(Decimal.parse("1.005").rescale(2, "half-up").toString(), "1.01");
});

// OliviaDB/oliviadb#341: `fromDigits` must refuse negative, non-integer and over-wide scales and
// overly long digit strings instead of producing an impossible decimal.
test("Decimal.fromDigits refuses negative, fractional, NaN and over-wide scales", () => {
  for (const badScale of [-2, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => Decimal.fromDigits(false, "5", badScale), RangeError, String(badScale));
  }
  assert.throws(() => Decimal.fromDigits(false, "5", 64), /63 digits/);
  assert.throws(() => Decimal.fromDigits(false, "0".repeat(200), 0), /63 digits/);
  assert.equal(Decimal.fromDigits(true, "5", 2).toString(), "-0.05");
});

// OliviaDB/oliviadb#1140: generated API 2 code reads VERSION and RUNTIME_ABI from @olivia-db/client/v2
// without touching the filesystem so it compiles and runs identically in CommonJS and ESM.
test("v2 exports VERSION equal to package.json and RUNTIME_ABI", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(VERSION, pkg.version);
  assert.equal(RUNTIME_ABI, 2);
});
