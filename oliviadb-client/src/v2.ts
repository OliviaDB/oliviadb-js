// SPDX-License-Identifier: Apache-2.0
/**
 * The 0.6 typed facade, "v2" (design `sdk-0.6`, section 17.2): additive, beside the frozen v1
 * surface of `@olivia-db/client/dsl`. Code that `oliviadb codegen --api 2 --lang ts` writes
 * imports from here. It mirrors the Rust SDK's `oliviadb::v2`: `Version`, `Decimal`, key text,
 * the retry controller, `Reported`, and the wire forms of generated read, draft and patch types.
 */
import { brandErrors } from "./brand.ts";
import type { Outcome } from "./index.ts";
import { cutKeyed, sendBatch } from "./batching.ts";
import { committedUnreadable, type Outcome as NodeOutcome, outcomeOf } from "./outcome.ts";
import type { BatchResult } from "./batching.ts";
import type { ItemOutcome } from "./dsl.ts";
import { ConditionFailedError, OliviaDbError, OutcomeUnknownError } from "./index.ts";
import {
  Db,
  DecodeError,
  TxnClosedError,
  InvalidCursorError,
  emptyKey,
  Instant,
  nodeType,
  Path,
  compareValues,
  storedResult,
  TXN_RETRIES,
  requireNames,
  type DeclaredCondition,
  PlainDate as LegacyPlainDate,
  v2Transport,
  type CanWatch,
  type Snapshot,
  type Walk,
  type V2Transport,
  type WatchOptions,
  type WatchStream,
} from "./dsl.ts";
export { declaredCondition, type DeclaredCondition } from "./dsl.ts";
export type { CanWatch } from "./dsl.ts";
export { InvalidCursorError, TxnClosedError } from "./dsl.ts";
import { NOT_A_CURSOR, readCursor, writeCursor, type ListingIdentity } from "./cursor.ts";
import { decodeKeyPart, encodeKeyPart, keyOfPath, nodeKeyOf, type KeyClass } from "./nodekey.ts";
export { decodeKeyPart, encodeKeyPart, type KeyClass } from "./nodekey.ts";
export { VERSION } from "./version.ts";

/** The API 2 runtime interface number checked by generated TypeScript code when it loads. */
export const RUNTIME_ABI = 2;

// ---- Version (6.1) ----

const U64_MAX = (1n << 64n) - 1n;

/**
 * A commit's read snapshot: an unsigned 64-bit value, opaque, no default, read from the wire
 * losslessly. Canonical decimal text, strict equality, unsigned order.
 *
 * @example
 * ```ts
 * import { Version } from "@olivia-db/client/v2";
 *
 * const v1 = Version.parse("42");
 * const v2 = Version.fromJson("9007199254740993");
 * console.log(v1.compare(v2), v1.equals(v2), v2.toJSON());
 * ```
 */
export class Version {
  /** Says to the version 1 client that this is a version (it is passed as it is). */
  readonly isOliviaDbVersion = true as const;
  readonly #bits: bigint;
  private constructor(bits: bigint) {
    this.#bits = bits;
  }
  /** Canonical unsigned decimal text: digits only, no leading zero (except `0`), at most 2^64 - 1. */
  static parse(text: string): Version {
    if (typeof text !== "string" || !/^(0|[1-9][0-9]*)$/.test(text)) {
      throw new DecodeError(
        `version ${JSON.stringify(String(text).slice(0, 32))} is not canonical unsigned decimal text`,
      );
    }
    if (text.length > 20 || BigInt(text) > U64_MAX)
      throw new DecodeError(`version ${text.slice(0, 32)} does not fit in 64 bits`);
    return new Version(BigInt(text));
  }
  /**
   * A version of a parsed JSON answer: a string is parsed as text; a `bigint` (what `parseJson`
   * makes of an integer token beyond 2^53) is range-checked; a number is accepted only when it is
   * a safe integer below 2^53 (2^53 itself is rejected: `9007199254740993` parses to
   * `9007199254740992`, and a rounded-up observation could weaken a guard).
   */
  static fromJson(v: unknown): Version {
    if (typeof v === "string") return Version.parse(v);
    if (typeof v === "bigint") {
      if (v < 0n || v > U64_MAX) throw new DecodeError(`version ${v} does not fit in 64 bits`);
      return new Version(v);
    }
    if (typeof v === "number") {
      if (!Number.isSafeInteger(v) || v < 0 || v >= 2 ** 53) {
        throw new DecodeError(
          `version ${v} arrived as a JSON number that may have been rounded; the server must send it as a string`,
        );
      }
      return new Version(BigInt(v));
    }
    throw new DecodeError("version is neither a string nor a number");
  }
  /** The version member `name` of a parsed object; a missing one is an error, never 0. */
  static member(obj: unknown, name: string): Version {
    const v = (obj as Record<string, unknown> | null)?.[name];
    if (v === undefined || v === null) throw new DecodeError(`version member ${JSON.stringify(name)} is missing`);
    return Version.fromJson(v);
  }
  /** Return `true` when `o` represents the exact same unsigned 64-bit version. */
  equals(o: Version): boolean {
    return this.#bits === o.#bits;
  }
  /** Unsigned order: negative, zero or positive. */
  compare(o: Version): -1 | 0 | 1 {
    return this.#bits < o.#bits ? -1 : this.#bits > o.#bits ? 1 : 0;
  }
  /** Return the decimal string representation of this version. */
  toString(): string {
    return this.#bits.toString();
  }
  /** Serialize this version as a decimal string to avoid IEEE 754 precision loss. */
  toJSON(): string {
    return this.#bits.toString();
  }
}

/**
 * `JSON.parse` that keeps an integer token beyond 2^53 as a `bigint` instead of rounding it to
 * a double (the token text is read through the reviver's `source`). Every JSON boundary of a v2
 * call reads through this, never through `JSON.parse` (6.1).
 */
export function parseJson(text: string): unknown {
  return JSON.parse(text, (_k, v: unknown, ctx?: { source?: string }): unknown => {
    if (typeof v === "number" && ctx?.source !== undefined && /^-?\d+$/.test(ctx.source) && !Number.isSafeInteger(v)) {
      return BigInt(ctx.source);
    }
    return v;
  });
}

// ---- Decimal (7.2) ----

/** At most 63 digits, the widest `decimal(p, s)` of the schema language. */
export const MAX_DIGITS = 63;

/** Rounding policy accepted by {@link Decimal.round}, {@link Decimal.mul}, and {@link Decimal.div}. */
export type RoundingMode = "exact" | "down" | "up" | "floor" | "ceiling" | "half-up" | "half-even";

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

function digitsOf(n: bigint): number {
  return (n < 0n ? -n : n).toString().length;
}

let decimalGate = false;

const ROUNDING_MODES: readonly string[] = ["exact", "down", "up", "floor", "ceiling", "half-up", "half-even"];

/**
 * An exact decimal: `unscaled` times ten to the power of minus `scale`. A `number` is never accepted.
 *
 * @example
 * ```ts
 * import { Decimal } from "@olivia-db/client/v2";
 * const price = Decimal.parse("19.95").add(Decimal.fromInt(2));
 * console.log(price.toString());
 * ```
 */
export class Decimal {
  readonly #unscaled: bigint;
  readonly #scale: number;
  private constructor(unscaled: bigint, scale: number) {
    // `private` is a TypeScript-only check: plain JavaScript can call `new Decimal(5n, -2)`. Only
    // the factories open this gate (OliviaDB/oliviadb#341).
    if (!decimalGate)
      throw new TypeError("Decimal has no public constructor: use Decimal.parse, fromInt or fromDigits");
    this.#unscaled = unscaled;
    this.#scale = scale;
  }
  private static checked(unscaled: bigint, scale: number): Decimal {
    if (!Number.isInteger(scale) || scale < 0)
      throw new RangeError(`Decimal: the scale ${scale} is not a non-negative integer`);
    if (scale > MAX_DIGITS || digitsOf(unscaled) > MAX_DIGITS)
      throw new DecodeError(`decimal with more than ${MAX_DIGITS} digits`);
    decimalGate = true;
    try {
      return new Decimal(unscaled, scale);
    } finally {
      decimalGate = false;
    }
  }
  /** `[-]digits[.digits]`; the length is checked before any conversion. `-0.00` is zero. */
  static parse(text: string): Decimal {
    if (typeof text !== "string")
      throw new TypeError("Decimal.parse takes text: a number may already have been rounded");
    if (text.length > 2 * MAX_DIGITS + 4)
      throw new DecodeError(`${text.slice(0, 32)}... has more than ${MAX_DIGITS} digits`);
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
    if (!m) throw new DecodeError(`${JSON.stringify(text.slice(0, 80))} is not a decimal number`);
    const frac = m[3] ?? "";
    const n = BigInt(m[2] + frac);
    return Decimal.checked(m[1] ? -n : n, frac.length);
  }
  /** Create an exact decimal from a safe JS integer or `bigint` with scale 0. Throws `RangeError` if `v` is not a safe integer. */
  static fromInt(v: number | bigint): Decimal {
    if (typeof v === "number" && !Number.isSafeInteger(v)) throw new RangeError("Decimal.fromInt: not a safe integer");
    return Decimal.checked(BigInt(v), 0);
  }
  /** Create an exact decimal from sign, unsigned digit string, and fractional `scale`. Throws {@link DecodeError} on invalid digits or overflow. */
  static fromDigits(negative: boolean, magnitude: string, scale: number): Decimal {
    if (typeof magnitude !== "string" || !/^\d+$/.test(magnitude))
      throw new DecodeError(`${JSON.stringify(String(magnitude).slice(0, 80))} is not decimal digits`);
    if (magnitude.length > 2 * MAX_DIGITS)
      throw new DecodeError(`${magnitude.slice(0, 32)}... has more than ${MAX_DIGITS} digits`);
    const n = BigInt(magnitude);
    return Decimal.checked(negative ? -n : n, scale);
  }
  /** Number of fractional decimal places. */
  get scale(): number {
    return this.#scale;
  }
  /** Return `true` when this decimal equals zero (regardless of scale). */
  isZero(): boolean {
    return this.#unscaled === 0n;
  }
  #aligned(o: Decimal): [bigint, bigint, number] {
    const s = Math.max(this.#scale, o.#scale);
    return [this.#unscaled * pow10(s - this.#scale), o.#unscaled * pow10(s - o.#scale), s];
  }
  /** Numeric order: `1.0` and `1.00` compare equal. */
  compare(o: Decimal): -1 | 0 | 1 {
    const [a, b] = this.#aligned(o);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  /** Return `true` when `o` has the same numeric value (ignoring scale). */
  eq(o: Decimal): boolean {
    return this.compare(o) === 0;
  }
  /** Add `o` with exact decimal arithmetic; throws {@link DecodeError} on digit overflow. */
  add(o: Decimal): Decimal {
    const [a, b, s] = this.#aligned(o);
    return Decimal.checked(a + b, s);
  }
  /** Subtract `o` with exact decimal arithmetic; throws {@link DecodeError} on digit overflow. */
  sub(o: Decimal): Decimal {
    const [a, b, s] = this.#aligned(o);
    return Decimal.checked(a - b, s);
  }
  /** Negate this decimal, keeping zero unsigned. */
  neg(): Decimal {
    return Decimal.checked(-this.#unscaled, this.#scale);
  }
  /** The product; the scales add. */
  mul(o: Decimal): Decimal {
    return Decimal.checked(this.#unscaled * o.#unscaled, this.#scale + o.#scale);
  }
  /**
   * The same value at `scale`. Raising it is exact. Lowering it needs a mode: `exact` refuses to
   * drop a non-zero digit, the others round as their names say (no mode is chosen for the caller).
   */
  rescale(scale: number, mode: RoundingMode): Decimal {
    // The type requires a mode, plain JavaScript does not: lowering a scale without one used to
    // truncate silently (OliviaDB/oliviadb#341).
    if (!ROUNDING_MODES.includes(mode))
      throw new TypeError(`rescale needs a rounding mode, one of ${ROUNDING_MODES.join(", ")}`);
    if (!Number.isInteger(scale) || scale < 0) throw new RangeError("rescale: the scale is a non-negative integer");
    if (scale >= this.#scale) return Decimal.checked(this.#unscaled * pow10(scale - this.#scale), scale);
    const f = pow10(this.#scale - scale);
    let q = this.#unscaled / f;
    const r = this.#unscaled % f;
    if (r !== 0n) {
      const neg = this.#unscaled < 0n;
      const twice = (r < 0n ? -r : r) * 2n;
      const away = neg ? -1n : 1n;
      switch (mode) {
        case "exact":
          throw new DecodeError(`rescaling ${this.toString()} to ${scale} places would drop a non-zero digit`);
        case "down":
          break;
        case "up":
          q += away;
          break;
        case "floor":
          if (neg) q -= 1n;
          break;
        case "ceiling":
          if (!neg) q += 1n;
          break;
        case "half-up":
          if (twice >= f) q += away;
          break;
        case "half-even":
          if (twice > f || (twice === f && q % 2n !== 0n)) q += away;
          break;
      }
    }
    return Decimal.checked(q, scale);
  }
  /** A string equal for equal values, whatever the scale (`1.0` and `1.00`): the key of a map or set. */
  hashKey(): string {
    let [u, s] = [this.#unscaled, this.#scale];
    while (s > 0 && u % 10n === 0n && u !== 0n) {
      u /= 10n;
      s -= 1;
    }
    return u === 0n ? "0" : `${u}e-${s}`;
  }
  /** The text with its own scale kept. */
  toString(): string {
    const neg = this.#unscaled < 0n;
    const d = (neg ? -this.#unscaled : this.#unscaled).toString().padStart(this.#scale + 1, "0");
    const i = d.length - this.#scale;
    return `${neg ? "-" : ""}${d.slice(0, i)}${this.#scale > 0 ? "." + d.slice(i) : ""}`;
  }
  /** Serialize as exact decimal text for `JSON.stringify`. */
  toJSON(): string {
    return this.toString();
  }
}

/** Levels of parts to text: parts joined by `,`, levels by `/`. */
export function encodeKey(levels: readonly (readonly string[])[]): string {
  return levels.map((l) => l.map(encodeKeyPart).join(",")).join("/");
}

/** Text to levels of parts; the inverse of `encodeKey`. */
export function parseKey(text: string): string[][] {
  if (text === "") throw new DecodeError("a key has at least one level");
  return text.split("/").map((l) => l.split(",").map(decodeKeyPart));
}

// ---- retry controller (9.4) ----

/** Send budget of one logical call. The default is one send and no wait.
 *  @deprecated since 0.7.0: no client call uses it (a v2 call is sent once, a keyed one again under its key); it goes in 0.8. */
export interface RetryBudget {
  /** One monotonic deadline over queueing, sends and waits, in milliseconds. */
  readonly deadlineMs: number;
  /** Most sends, the first included. */
  readonly maxSends: number;
}

/**
 * Preset retry budgets for {@link runRetry}.
 * @deprecated since 0.7.0: no client call uses it (a v2 call is sent once, a keyed one again under its key); it goes in 0.8.
 */
export const RetryBudgets = {
  /** One send, no wait: the default of every v2 call. */
  single: { deadlineMs: 0, maxSends: 1 } as RetryBudget,
  /** The explicit opt-in preset for background work: 15 s, at most 5 sends. */
  background: { deadlineMs: 15_000, maxSends: 5 } as RetryBudget,
};

/** Whether a retryable call is a `"read"` or a `"write"` (lost writes are never retried). */
export type CallKind = "read" | "write";

const attemptToken = Symbol("attempt");

/** Permission to send once. Only the controller makes one; a transport takes it before any I/O. */
export class Attempt {
  /** One-based sequence number of this send attempt. */
  readonly number: number;
  constructor(token: symbol, n: number) {
    if (token !== attemptToken) throw new TypeError("an Attempt is made by the retry controller only");
    this.number = n;
  }
}

/** What one attempt came to, as the transport knows it. */
export type AttemptFailure<E> =
  | { kind: "unsent"; error: E }
  | { kind: "refused"; error: E; retryAfterMs?: number }
  | { kind: "lost"; error: E }
  | { kind: "failed"; error: E };

/** What a transport throws when an attempt fails: the failure and what it means for a retry. */
export class AttemptFailed<E> extends Error {
  /** Classified failure outcome reported by the transport for this attempt. */
  readonly failure: AttemptFailure<E>;
  constructor(failure: AttemptFailure<E>) {
    super(`attempt failed (${failure.kind})`);
    this.failure = failure;
  }
}

/** What the controller ends with. */
export class RetryError<E> extends Error {
  /** Why retrying stopped (`"outcome-unknown"`, `"rate-limited"`, `"exhausted"`, or `"failed"`). */
  readonly reason: "outcome-unknown" | "rate-limited" | "exhausted" | "failed";
  /** Underlying transport or server error from the last attempt. */
  readonly error: E;
  /** Optional server-suggested retry delay in milliseconds when rate-limited. */
  readonly retryAfterMs?: number;
  constructor(reason: RetryError<E>["reason"], error: E, retryAfterMs?: number) {
    super(`${reason}: ${(error as { message?: string })?.message ?? String(error)}`);
    this.reason = reason;
    this.error = error;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Event emitted before sleeping between retry attempts in {@link runRetry}. */
export interface RetryEvent {
  readonly afterSend: number;
  readonly waitMs: number;
}

/** Counters accumulated across attempts by {@link runRetry}. */
export interface RetryStats {
  sends: number;
  retries: number;
  waitedMs: number;
}

/** Monotonic clock and sleep abstraction for {@link runRetry}. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Default {@link Clock} backed by `process.hrtime.bigint()` and `setTimeout`. */
export const systemClock: Clock = {
  now: () => Number(process.hrtime.bigint() / 1_000_000n),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

function backoff(afterSend: number): number {
  return Math.min(50 * 2 ** Math.min(afterSend - 1, 10), 2000);
}

/**
 * Runs `f` under `budget`. `f` receives the `Attempt` it must spend on exactly one send and
 * throws `AttemptFailed` when it fails; any other error passes through. Lost writes are never sent again.
 *
 * @deprecated since 0.7.0: no client call uses it (a v2 call is sent once, a keyed one again under its key); it goes in 0.8.
 */
export async function runRetry<T, E>(
  kind: CallKind,
  budget: RetryBudget,
  f: (a: Attempt) => Promise<T>,
  opts: { clock?: Clock; observe?: (e: RetryEvent) => void; stats?: RetryStats } = {},
): Promise<T> {
  const clock = opts.clock ?? systemClock;
  const stats = opts.stats ?? { sends: 0, retries: 0, waitedMs: 0 };
  const start = clock.now();
  for (;;) {
    stats.sends += 1;
    let failure: AttemptFailure<E>;
    try {
      return await f(new Attempt(attemptToken, stats.sends));
    } catch (e) {
      if (!(e instanceof AttemptFailed)) throw e;
      failure = (e as AttemptFailed<E>).failure;
    }
    let required: number | undefined;
    switch (failure.kind) {
      case "failed":
        throw new RetryError("failed", failure.error);
      case "lost":
        if (kind === "write") throw new RetryError("outcome-unknown", failure.error);
        break;
      case "unsent":
        break;
      case "refused":
        required = failure.retryAfterMs;
        break;
    }
    if (stats.sends >= budget.maxSends) throw new RetryError("exhausted", failure.error);
    const left = Math.max(0, budget.deadlineMs - (clock.now() - start));
    const wait = Math.max(required ?? 0, backoff(stats.sends));
    if (wait > left) {
      if (required !== undefined && required > left) throw new RetryError("rate-limited", failure.error, required);
      throw new RetryError("exhausted", failure.error);
    }
    opts.observe?.({ afterSend: stats.sends, waitMs: wait });
    await clock.sleep(wait);
    stats.retries += 1;
    stats.waitedMs += wait;
  }
}

// ---- Reported (8) ----

/** What a write result holds when a value may not be available; never an error by itself. */
export type Reported<T> =
  { kind: "value"; value: T } | { kind: "omitted" } | { kind: "undecodable"; reason: string } | { kind: "unreported" };

/** Constructors and helpers for {@link Reported} write-result values. */
export const Reported = {
  value: <T>(value: T): Reported<T> => ({ kind: "value", value }),
  omitted: { kind: "omitted" } as const,
  unreported: { kind: "unreported" } as const,
  /** The value, or `undefined` for the three cases that hold none. */
  valueOf: <T>(r: Reported<T>): T | undefined => (r.kind === "value" ? r.value : undefined),
};

// ---- dates (#341) ----

/**
 * A calendar date. v2 has only checked factories (`of`, `parse`) and `fromEpochDays`; there is no
 * public constructor taking a raw day count (`new PlainDate(2026)` is 1975-07-20, not a year).
 */
export type PlainDate = LegacyPlainDate;
/** Checked {@link PlainDate} factories (`of`, `parse`, `fromEpochDays`). */
export const PlainDate = {
  of: (y: number, m: number, d: number): PlainDate => LegacyPlainDate.of(y, m, d),
  parse: (s: string): PlainDate => LegacyPlainDate.parse(s),
  fromEpochDays: (n: number): PlainDate => LegacyPlainDate.fromEpochDays(n),
} as const;
export { Instant };

// ---- wire forms of generated types (4.1, 12) ----

/** A decoder reads a JSON value, an encoder makes one. */
export interface Codec<T> {
  readonly name: string;
  decode(v: unknown): T;
  encode(t: T): unknown;
}

function bad(what: string, v: unknown): never {
  throw new DecodeError(`${what}: cannot read ${typeof v === "bigint" ? v.toString() : JSON.stringify(v)}`);
}

function intCodec<T extends number | bigint>(bits: number, signed: boolean, make: (n: bigint) => T): Codec<T> {
  const lo = signed ? -(1n << BigInt(bits - 1)) : 0n;
  const hi = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
  const name = `${signed ? "i" : "u"}${bits}`;
  return {
    name,
    decode(v) {
      let n: bigint;
      if (typeof v === "number" && Number.isSafeInteger(v)) n = BigInt(v);
      else if (typeof v === "bigint") n = v;
      else if (typeof v === "string" && /^-?\d+$/.test(v)) n = BigInt(v);
      else return bad(name, v);
      if (n < lo || n > hi) return bad(name, v);
      return make(n);
    },
    encode(t) {
      const n = BigInt(t);
      if (n < lo || n > hi) throw new RangeError(`${name}: ${String(t)} is out of range`);
      return n > 9007199254740991n || n < -9007199254740991n ? n.toString() : Number(n);
    },
  };
}

/** Codecs of the scalar types. Integers of 64 bits are `bigint`, narrower ones `number`. */
export const W = {
  string: {
    name: "string",
    decode: (v) => (typeof v === "string" ? v : bad("string", v)),
    encode: (t) => t,
  } as Codec<string>,
  bool: {
    name: "bool",
    decode: (v) => (typeof v === "boolean" ? v : bad("bool", v)),
    encode: (t) => t,
  } as Codec<boolean>,
  f64: { name: "f64", decode: (v) => (typeof v === "number" ? v : bad("f64", v)), encode: (t) => t } as Codec<number>,
  /** An integer of 8, 16 or 32 bits as a `number`. */
  int: (bits: 8 | 16 | 32, signed: boolean): Codec<number> => intCodec(bits, signed, Number),
  /** An integer of 64 bits as a `bigint` (written as a string beyond 2^53). */
  big: (signed: boolean): Codec<bigint> => intCodec(64, signed, (n) => n),
  /** Exact text only: a JSON number may already have been rounded by a reader. */
  decimal: {
    name: "decimal",
    decode: (v) => (typeof v === "string" ? Decimal.parse(v) : bad("decimal (a string)", v)),
    encode: (t) => t.toString(),
  } as Codec<Decimal>,
  date: {
    name: "date",
    decode: (v) => (typeof v === "string" ? PlainDate.parse(v) : bad("date", v)),
    encode: (t) => t.toString(),
  } as Codec<PlainDate>,
  timestamp: {
    name: "timestamp",
    decode: (v) => (typeof v === "string" ? Instant.parse(v) : bad("timestamp", v)),
    encode: (t) => t.toString(),
  } as Codec<Instant>,
  bytes: {
    name: "bytes",
    decode(v) {
      if (typeof v !== "string" || v.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(v)) return bad("bytes (hex)", v);
      return Uint8Array.from(v.match(/../g) ?? [], (h) => parseInt(h, 16));
    },
    encode: (t) => Array.from(t, (b) => b.toString(16).padStart(2, "0")).join(""),
  } as Codec<Uint8Array>,
  /** An enum: members by name. */
  oneOf<const M extends readonly string[]>(members: M): Codec<M[number]> {
    return {
      name: `enum(${members.join("|")})`,
      decode: (v) => (typeof v === "string" && members.includes(v) ? v : bad(`one of ${members.join(", ")}`, v)),
      encode: (t) => t,
    };
  },
};

/**
 * A value the profile shows masked (`pii masked`, `mask`): display text the server made. It is
 * never a value of the plain type and cannot be written back (12).
 */
export class Masked {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }
  /** Return the server-masked display text. */
  display(): string {
    return this.#text;
  }
  /** Return the server-masked display text. */
  toString(): string {
    return this.#text;
  }
  /** `JSON.stringify` writes the text the server sent. */
  toJSON(): string {
    return this.#text;
  }
  /** Whether another masked value shows the same text. */
  equals(other: Masked): boolean {
    return this.#text === other.#text;
  }
  /** Read-only wire codec for masked display strings (refuses encoding back to the server). */
  static readonly codec: Codec<Masked> = {
    name: "masked",
    decode: (v) => (typeof v === "string" ? new Masked(v) : bad("masked text", v)),
    encode: () => {
      throw new TypeError("a masked value is display text and is never written back");
    },
  };
}

/** A reference to a node, as the server wrote it (7.1). */
export class Ref<T = unknown> {
  readonly #text: string;
  declare readonly _to?: T;
  constructor(text: string) {
    this.#text = text;
  }
  /** Return the raw wire key text of this reference. */
  text(): string {
    return this.#text;
  }
  /** The key parts of the target, one per level, decoded (OliviaDB/oliviadb#344). */
  key(): string[] {
    return this.#text === "" ? [] : this.#text.split(/[/,]/).map(decodeURIComponent);
  }
  /** Return `true` when `o` points to the exact same wire reference text. */
  equals(o: Ref<T>): boolean {
    return this.#text === o.#text;
  }
  /** Return the raw wire key text of this reference. */
  toString(): string {
    return this.#text;
  }
  /** Wire codec for encoding and decoding untyped {@link Ref} values. */
  static readonly codec: Codec<Ref> = {
    name: "ref",
    decode: (v) => (typeof v === "string" ? new Ref(v) : bad("reference", v)),
    encode: (t) => t.text(),
  };
  /** The reference codec typed to its target: `Ref.codecOf<User>()` is a `Codec<Ref<User>>`. */
  static codecOf<T = unknown>(): Codec<Ref<T>> {
    return Ref.codec as unknown as Codec<Ref<T>>;
  }
}

/** A cell of a patch: leave the field, set it, or clear it (an optional field only). */
export type Change<T> = { kind: "keep" } | { kind: "set"; value: T } | { kind: "clear" };
/** Constructors for {@link Change} patch cells (`keep`, `clear`, `set`). */
export const Change = {
  keep: { kind: "keep" } as const,
  clear: { kind: "clear" } as const,
  set: <T>(value: T): Change<T> => ({ kind: "set", value }),
};

/** The value of `name` in the `fields` object of a node, decoded; `undefined` when absent or null. */
export function field<T>(fields: unknown, name: string, c: Codec<T>): T | undefined {
  const v = (fields as Record<string, unknown> | null | undefined)?.[name];
  if (v === undefined || v === null) return undefined;
  try {
    return c.decode(v);
  } catch (e) {
    throw new DecodeError(`${name}: ${(e as Error).message}`);
  }
}

/** As `field`, for a field the read must show. */
export function required<T>(fields: unknown, name: string, c: Codec<T>): T {
  const v = field(fields, name, c);
  if (v === undefined) throw new DecodeError(`${name}: missing from the answer`);
  return v;
}

/** What a patch of a field with no value may not do. */
export function refuseClear(what: string): never {
  throw new DecodeError(`${what} is required and cannot be cleared`);
}

/** One hit of a `find`: the node the index leads to and the record's root as the profile shows it. */
export interface FindHit<T> {
  /** The path of the indexed node (`Customer/C1/Card/1`). */
  readonly path: string;
  /** The path of its record (`Customer/C1`). */
  readonly record: string;
  /** The root of the record; `undefined` where the profile has no `get` of the root. */
  readonly root: T | undefined;
}

/** The answer of a `find`: the index the server chose, the hits, and `next` (the `after` of the next page). */
export interface FindAnswer<T> {
  readonly index: string;
  readonly hits: readonly FindHit<T>[];
  readonly next: string | undefined;
}

/**
 * One question of a typed `find` (OliviaDB/oliviadb#114), built by generated v2 code for each
 * index a profile may use: the node type, the fields asked by and their values (as the text the
 * request carries). The server chooses the index and refuses (422 `no-index`) a question no
 * synchronous index serves. Send `typePath`, `by` and `key` with `NativeClient.find` (or
 * `GET /v1/find`) and give the answer to `answer`.
 *
 * @example
 * ```ts
 * import { Find } from "@olivia-db/client/v2";
 *
 * const q = new Find("Customer", ["email"], ["ann@example.com"], (n) => (n as { key: { id: string } }).key.id);
 * const ans = q.answer({
 *   index: "customer_by_email",
 *   items: [{ path: "Customer/C1", record: "Customer/C1", node: { key: { id: "C1" } } }],
 * });
 * console.log(ans.index, ans.hits[0].root);
 * ```
 */
export class Find<T> {
  /** Schema type path of the indexed node type being searched. */
  readonly typePath: string;
  /** Ordered field names matched by the find query. */
  readonly by: readonly string[];
  /** Encoded string values corresponding to each field in {@link by}. */
  readonly key: readonly string[];
  private readonly root: (node: unknown) => T;

  constructor(typePath: string, by: readonly string[], key: readonly string[], root: (node: unknown) => T) {
    if (by.length === 0 || by.length !== key.length) {
      throw new DecodeError("find: one value in key for each field in by");
    }
    this.typePath = typePath;
    this.by = by;
    this.key = key;
    this.root = root;
  }

  /** Reads the JSON answer of the request, in either the canonical `shape=v2` form
   *  (`items`/`node`) or the deprecated v1 form (`results`/`root`). */
  answer(v: unknown): FindAnswer<T> {
    const text = (x: unknown, what: string): string => {
      if (typeof x !== "string") throw new DecodeError(`find answer: ${what} is missing`);
      return x;
    };
    const a = v as { index?: unknown; next?: unknown; results?: unknown; items?: unknown } | null;
    let raw: Record<string, unknown>[];
    let nodeKey: "root" | "node";
    if (Array.isArray(a?.results)) {
      raw = a.results as Record<string, unknown>[];
      nodeKey = "root";
    } else if (Array.isArray(a?.items)) {
      raw = a.items as Record<string, unknown>[];
      nodeKey = "node";
    } else {
      throw new DecodeError("find answer: results or items is missing");
    }
    const hits = raw.map((r) => ({
      path: text(r.path, "path"),
      record: text(r.record, "record"),
      root: r[nodeKey] === undefined || r[nodeKey] === null ? undefined : this.root(r[nodeKey]),
    }));
    return { index: text(a.index, "index"), hits, next: typeof a.next === "string" ? a.next : undefined };
  }
}

/** A key of a transaction that is sent again safely (OliviaDB/oliviadb#322): the operation it is for (a member of a
 *  constant object or string enum, `LedgerOp.Post`, whose value names it) and the value that tells one such operation from another. The wire key is
 *  `post:r1` in every SDK: the name in lower case without underscores, `:`, the value. */
export function idempotencyKey(scope: string, value: string): string {
  return `${scope.replaceAll("_", "").toLowerCase()}:${value}`;
}

/** One path of `Db2.getMany`: the node, or this path's own refusal (403 not granted, 404 not there). */
export interface BatchItem<T> {
  readonly path: string;
  readonly value: T | undefined;
  readonly error: OliviaDbError | undefined;
}

/** The answer of `Db2.getMany`: one item per path, in the order asked, read at one version. */
export interface BatchAnswer<T> {
  readonly items: readonly BatchItem<T>[];
  readonly version: Version;
}

/** One hit of a search, the best first. */
export interface Scored<T> {
  readonly score: number;
  readonly value: T;
}

// ---- the database handle (OliviaDB/oliviadb#565) ----
//
// Generated code builds keys, reads, drafts and patches; `Db2` sends them. Every write is one operation of
// `POST /v1/txn` (spec native-protocol.md 4.11), so conditions, `returning` and the idempotency key are the same
// on a single write and in a transaction. A node is named by the keys of its levels, root first:
// `db.get(Account, CustomerKey.at({ id: "C1" }), AccountKey.at({ number: "A1" }))`.

/** A key of one level of a path, as the generated `XKey.at(...)` makes it: the node type's path (`Customer/Account`)
 *  and the `key` object. */
export interface NodeKey {
  readonly tpath: string;
  readonly wire: Record<string, unknown>;
  /** The key parts' wire names, in order (generated keys have them): an answer's path is read back with them. */
  readonly names?: readonly string[];
}

/*
 * What a profile grants on a node type (`spec/sdk-dsl.md` 3, OliviaDB/oliviadb#355): the generated keys carry
 * these brands and the write calls ask for them, so a write the profile does not grant does not type-check.
 * They exist for the type checker only: nothing is set at run time or sent, and the server decides every write.
 */
declare const canInsert: unique symbol;
declare const canUpdate: unique symbol;
declare const canDelete: unique symbol;
declare const canPut: unique symbol;
/** A key (or key type) of a node type the code may insert. */
export interface CanInsert {
  readonly [canInsert]: true;
}
/** A key of a node type the code may update. */
export interface CanUpdate {
  readonly [canUpdate]: true;
}
/** A key of a node type the code may delete, with what is under the node. */
export interface CanDelete {
  readonly [canDelete]: true;
}
/** A key of a node type the code may `put`: insert it and update every field a new node sets. */
export interface CanPut {
  readonly [canPut]: true;
}
/** The keys of a node's levels, root first; the last one, the node written, carries the grant `G`. */
export type Target<G> = readonly [...NodeKey[], NodeKey & G];

/** The path of the node the keys name, root first (`Customer/C1/Account/A1`). */
export function nodePath(...keys: NodeKey[]): string {
  if (keys.length === 0) throw new DecodeError("a node is named by at least one key");
  const out: string[] = [];
  for (const k of keys) {
    const wire = { ...k.wire };
    const twin = wire["~"];
    delete wire["~"];
    if (Object.values(wire).includes("")) throw emptyKey(k.tpath);
    let level = Object.values(wire)
      .map((p) => encodeKeyPart(typeof p === "string" ? p : String(p)))
      .join(",");
    if (typeof twin === "string") level += `~${encodeKeyPart(twin)}`;
    out.push(encodeKeyPart(k.tpath.slice(k.tpath.lastIndexOf("/") + 1)));
    if (level !== "") out.push(level);
  }
  return out.join("/");
}

/** One condition of `where` or `after` (4.11): the node's field values (a value, or a comparison such as
 *  `{ ge: "0" }`), with a name a refusal reports as `conditionName`. */
export interface Condition {
  readonly cond: Record<string, unknown>;
  readonly name?: string;
}

/** A comparison in a condition: at least one of `eq`, `ne`, `gt`, `ge`, `lt`, `le`. */
export interface Cmp<T> {
  readonly eq?: T;
  readonly ne?: T;
  readonly gt?: T;
  readonly ge?: T;
  readonly lt?: T;
  readonly le?: T;
}

const CMP_OPS = ["eq", "ne", "gt", "ge", "lt", "le"] as const;

function isCmp(x: unknown): x is Cmp<unknown> {
  if (x === null || typeof x !== "object" || Object.getPrototypeOf(x) !== Object.prototype) return false;
  const keys = Object.keys(x);
  return keys.length > 0 && keys.every((k) => (CMP_OPS as readonly string[]).includes(k));
}

/** A condition member on the wire: a value (equal) or the comparisons of a `Cmp`, encoded (used by generated `XCond`). */
export function condValue<T>(x: NoInfer<T | Cmp<T>>, c: Codec<T>): unknown {
  if (isCmp(x)) {
    const out: Record<string, unknown> = {};
    for (const op of CMP_OPS) {
      const v = (x as Record<string, T | undefined>)[op];
      if (v !== undefined) out[op] = c.encode(v);
    }
    return out;
  }
  return c.encode(x);
}

/** What one operation of a write did. */
export interface Result {
  readonly op: string;
  /** What happened to the node (`sdk-dsl.md` 3.10). */
  readonly outcome: NodeOutcome;
  readonly path: string | undefined;
  readonly values: Record<string, unknown> | undefined;
}

/** A read class a handle returns the node as: generated `Customer`. */
export interface ReadOf<T> {
  fromWire(node: unknown): T;
}

/** An operation of a transaction whose `returning` values are read as `T` after the commit: `w.get(handle)`. */
export interface Handle<T> {
  readonly index: number;
  readonly read: ReadOf<T>;
  readonly keys: readonly NodeKey[];
}

/** A write's answer: the version it was committed at, one result per operation, and `replayed`. */
export class Written2 {
  /** Store version at which this transaction committed. */
  readonly version: Version;
  /** Per-operation commit results in transaction order. */
  readonly results: readonly Result[];
  /** `true` when the server replayed a previously committed idempotent transaction, else `false` or `undefined`. */
  readonly replayed: boolean | undefined;
  /** The typed key of the node of the step `step` (`Txn2.lastStep`): its own key parts, also the one the
   *  server assigned, and a twin's identity. */
  nodeKey<K>(step: number, key: KeyClass<K>): K {
    const r = this.results[step];
    if (!r) throw new DecodeError(`the answer has no result ${step}`);
    return nodeKeyOf(key, r.path);
  }

  constructor(v: unknown) {
    const a = v as { version?: unknown; results?: unknown; replayed?: unknown } | null;
    this.version = Version.fromJson(a?.version);
    this.results = (Array.isArray(a?.results) ? (a.results as Record<string, unknown>[]) : []).map((r) => ({
      op: typeof r.op === "string" ? r.op : "",
      outcome: outcomeOf(typeof r.op === "string" ? r.op : ""),
      path: typeof r.path === "string" ? r.path : undefined,
      values: r.values !== null && typeof r.values === "object" ? (r.values as Record<string, unknown>) : undefined,
    }));
    this.replayed = typeof a?.replayed === "boolean" ? a.replayed : undefined;
  }
  /** The node an operation answered (`returning`), as the generated read class the handle names. */
  get<T>(h: Handle<T>): T {
    const r = this.results[h.index];
    if (r === undefined || r.values === undefined)
      throw new DecodeError(`operation ${h.index} answered no values (ask for returning)`);
    const last = h.keys[h.keys.length - 1];
    try {
      return h.read.fromWire({ key: r.path !== undefined ? keyOfPath(last, r.path) : last.wire, fields: r.values });
    } catch (error) {
      throw committedUnreadable(error, this.version); // the write is done
    }
  }
}

/** The answer of one write with `returning`. The write is committed: a node that cannot be read throws
 *  from `value`, not from the write. */
function returned<T>(written: Written2, h: Handle<T> | undefined): { written: Written2; value: T | undefined } {
  try {
    return { written, value: h ? written.get(h) : undefined };
  } catch (error) {
    return {
      written,
      get value(): T {
        throw error;
      },
    };
  }
}

/** The conditions of a write. `returning`: a read class (the node comes back as that type), `true`, or field names. */
export interface Guards<T = unknown> {
  readonly where?: readonly Condition[];
  /** Conditions the schema declares on the node's type (`AccountCondition.open`; capability `txn.require`). */
  readonly require?: readonly DeclaredCondition[];
  readonly after?: readonly Condition[];
  readonly ifVersion?: Version;
  /** With `ifVersion`: nothing below the node changed either. */
  readonly aggregate?: boolean;
  readonly returning?: ReadOf<T> | true | readonly string[];
}

function wireCondition(c: Condition): Record<string, unknown> {
  return c.name === undefined ? { cond: c.cond } : { name: c.name, cond: c.cond };
}

function readOf<T>(r: Guards<T>["returning"]): ReadOf<T> | undefined {
  return r !== undefined && r !== true && !Array.isArray(r) && "fromWire" in (r as object)
    ? (r as ReadOf<T>)
    : undefined;
}

function guardsBody<T>(g: Guards<T>, update: boolean, path: string): Record<string, unknown> {
  const b: Record<string, unknown> = {};
  if (g.require?.length) b.require = requireNames(g.require, nodeType(path));
  if (g.where?.length) b.where = g.where.map(wireCondition);
  if (g.after?.length) {
    if (!update) throw new DecodeError("a delete has no after");
    b.after = g.after.map(wireCondition);
  }
  if (g.ifVersion !== undefined) {
    b.if_version = g.ifVersion.toString();
    if (g.aggregate) b.scope = "aggregate";
  } else if (g.aggregate) throw new DecodeError("aggregate: give ifVersion too");
  if (g.returning !== undefined) {
    if (!update) throw new DecodeError("a delete has no returning");
    b.returning = Array.isArray(g.returning) ? [...(g.returning as string[])] : true;
  }
  return b;
}

/** What turns a generated patch into the members of an update: the function `toFields`, or the generated patch
 *  object itself (`CustomerPatch`), which also has `toAdd` when the type has numeric fields. */
export type PatchCodec<P> =
  | ((p: P) => Record<string, unknown>)
  | { toFields(p: P): Record<string, unknown>; toAdd?(p: P): Record<string, unknown> };

/** The key of a transaction's operations: the module's own, so that a program cannot change what is sent. */
const OPS: unique symbol = Symbol("oliviadb.txn-ops");

/** A value `Txn2.updateAs` bound to a name; `valueIn` reads it from the answer. */
export class Bound {
  /** Variable name bound by `Txn2.updateAs` for later operations in the same transaction. */
  readonly name: string;
  /** Zero-based index of the `updateAs` operation in the transaction. */
  readonly op: number;
  /** Wire field name whose updated value was bound. */
  readonly field: string;
  constructor(name: string, op: number, field: string) {
    this.name = name;
    this.op = op;
    this.field = field;
  }
  /** The new value of the field, as the server sent it. */
  valueIn(w: Written2): unknown {
    return w.results[this.op]?.values?.[this.field];
  }
}

/** The path of a new node of type `tpath` under `parents`, its last key part `part`. */
function childPath(tpath: string, parents: NodeKey[], part: string): string {
  const above = parents.length > 0 ? nodePath(...parents) + "/" : "";
  return `${above}${encodeKeyPart(tpath.slice(tpath.lastIndexOf("/") + 1))}/${part}`;
}

/**
 * The operations of one transaction.
 *
 * @example
 * ```ts
 * import { idempotencyKey } from "@olivia-db/client/v2";
 * import type { Db2, Txn2 } from "@olivia-db/client/v2";
 *
 * async function runKeyed(db: Db2): Promise<void> {
 *   const key = idempotencyKey("post_entry", "ref-42");
 *   const written = await db.transaction(
 *     async (tx: Txn2) => {
 *       tx.idempotencyKey = key;
 *     },
 *     { idempotencyKey: key },
 *   );
 *   console.log(written.version.toString(), written.replayed);
 * }
 * ```
 */
export class Txn2 {
  readonly [OPS]: Record<string, unknown>[] = [];
  #sealed = false;
  /** Optional idempotency key making transaction retries safe across transient failures. */
  idempotencyKey: string | undefined;
  /** The transaction handle the caller gave (`transaction(.., { txnId })`). */
  txnId: string | undefined;
  /** The number of the run of the function in `Db2.runTxn` (1, 2, ... after each 412). */
  readonly attempt: number;
  readonly #db: Db2 | undefined;
  /** The (path, version) pairs this run read itself: only such a version makes a run repeatable. */
  readonly #seen = new Set<string>();
  readonly #names = new Set<string>();
  #pending = 0;

  constructor(db?: Db2, attempt = 1) {
    this.#db = db;
    this.attempt = attempt;
  }

  /** Operations of this transaction that are still reading (an `updateChecked` nobody awaited). */
  get pending(): number {
    return this.#pending;
  }

  /** Read a node now, with its version. The read is **not part of the transaction**: the commit does not
   *  depend on it unless the version is given to `unchangedSince` or `ifVersion`. For a read the commit checks
   *  use `read`. */
  async peek<T>(read: ReadOf<T>, ...keys: NodeKey[]): Promise<Versioned<T>> {
    if (this.#db === undefined)
      throw new DecodeError("this Txn2 has no handle to read with: use Db2.transaction or Db2.runTxn");
    const v = await this.#db.getVersioned(read, ...keys);
    this.#seen.add(`${nodePath(...keys)}\n${v.version.toString()}`);
    return v;
  }

  /** `peek` whose node is part of the transaction: the commit fails with a 412 when the node changed after this
   *  read (spec `sdk-dsl.md` 3), and `Db2.runTxn` then runs the function again. What is under the node is not
   *  covered: `unchangedSinceAggregate` covers it. */
  async read<T>(read: ReadOf<T>, ...keys: NodeKey[]): Promise<Versioned<T>> {
    const v = await this.peek(read, ...keys);
    this.unchangedSince(keys, v.version);
    return v;
  }

  /** @internal No operation is taken from here on: the transaction was sent, or its run has ended. */
  seal(): void {
    this.#sealed = true;
  }

  #add(op: Record<string, unknown>): void {
    if (this.#sealed) throw new TxnClosedError();
    this[OPS].push(op);
  }

  /** The number of the step just made: the place of its result in `Written2.results`. */
  lastStep(): number {
    if (this[OPS].length === 0) throw new DecodeError("the transaction has no step yet");
    return this[OPS].length - 1;
  }

  /** The transaction applies only if the node is as it was at `version` (412 otherwise). */
  unchangedSince(keys: NodeKey[], version: Version): void {
    this.#add({ op: "unchanged", path: nodePath(...keys), since: version.toString() });
  }

  /** The transaction applies only if the node **and everything under it** is as it was at `version`: a child
   *  added, changed or removed since is a change (412). The server refuses it under a profile with `rows`
   *  rules in the aggregate and above 100,000 nodes. */
  unchangedSinceAggregate(keys: NodeKey[], version: Version): void {
    this.#add({ op: "unchanged", path: nodePath(...keys), since: version.toString(), scope: "aggregate" });
  }

  /** Read the node, give its model to `f`, and write the patch `f` returns on the condition that the node is
   *  unchanged since the read. `undefined` writes nothing, and the transaction still depends on the read. */
  async updateChecked<T, P>(
    read: ReadOf<T>,
    codec: PatchCodec<P>,
    keys: Target<CanUpdate>,
    f: (model: T) => P | undefined,
  ): Promise<void> {
    this.#pending++;
    try {
      const v = await this.peek(read, ...keys);
      const patch = f(v.model);
      if (patch === undefined) this.unchangedSince([...keys], v.version);
      else this.update(patch, codec, keys, { ifVersion: v.version });
    } finally {
      this.#pending--;
    }
  }

  /** A precondition on field values (`check(keys, LedgerCond, { status: "open" })`): the transaction fails with
   *  412, and `runTxn` does not run it again, when a field differs. Changes of other fields do not count. */
  check<C>(keys: NodeKey[], codec: { toCond(c: C): Record<string, unknown> }, where: C): void {
    const cond = codec.toCond(where);
    if (Object.keys(cond).length === 0)
      throw new DecodeError("check: the condition names no field, so it would check nothing");
    this.#add({ op: "check", path: nodePath(...keys), where: cond });
  }

  /** An update whose `add` of `field` (the wire name) is bound to `name` (letters, digits, `_`): a later
   *  `insertBound` of this transaction uses the new value as its key, without a read. */
  updateAs<P>(patch: P, codec: PatchCodec<P>, keys: Target<CanUpdate>, name: string, field: string): Bound {
    this.update(patch, codec, keys);
    const op = this[OPS].at(-1)!;
    if ((op.add as Record<string, unknown> | undefined)?.[field] === undefined) {
      this[OPS].pop();
      throw new DecodeError(`updateAs: the patch has no add of ${field}`);
    }
    op.as = { [name]: field };
    this.#names.add(name);
    return new Bound(name, this[OPS].length - 1, field);
  }

  /** `draft` as a new node whose last key part (one integer or decimal) is the value `bound` by `updateAs`
   *  earlier in this transaction. `type` and `parents` as for `insertAuto`. */
  insertBound<D>(
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    bound: Bound,
    type: { readonly tpath: string; readonly names: readonly string[] } & CanInsert,
    parents: NodeKey[],
  ): void {
    if (!this.#names.has(bound.name)) throw new DecodeError(`$${bound.name} is not bound in this transaction`);
    this.write("insert", childPath(type.tpath, parents, `$${bound.name}`), draft, toFields, [], {});
  }

  /** Whether another run can succeed: the version the refused operation states was read by this run. A version
   *  the caller gave is the same in every run (OliviaDB/oliviadb#351). */
  mayRunAgain(e: OliviaDbError): boolean {
    const guards = this[OPS].map((op) => {
      const v = op.since ?? op.if_version;
      return v === undefined ? undefined : `${op.path as string}\n${v as string}`;
    });
    const i = e.problem.op_index;
    if (typeof i === "number" && i >= 0 && i < guards.length) {
      const g = guards[i];
      return g !== undefined && this.#seen.has(g);
    }
    const stated = guards.filter((g) => g !== undefined);
    return stated.length > 0 && stated.every((g) => this.#seen.has(g));
  }

  /** Queue an insert of `draft` at `keys` in this transaction; with `returning`, returns a typed handle. */
  insert<D, T = unknown>(
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    keys: Target<CanInsert>,
    returning?: ReadOf<T>,
  ): Handle<T> | undefined {
    return this.write("insert", nodePath(...keys), draft, toFields, keys, { returning });
  }

  /**
   * An insert of a node whose last key part the server assigns (`auto per_parent`): `type` is the generated key
   * object (`AccountKey`, with `tpath` and `names`), `parents` the keys of the levels above, root first. The new
   * key is in the answer's path (`Written2.results[i].path`); with `returning` the handle reads it back typed.
   */
  insertAuto<D, T = unknown>(
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    type: { readonly tpath: string; readonly names: readonly string[] } & CanInsert,
    parents: NodeKey[],
    returning?: ReadOf<T>,
  ): Handle<T> | undefined {
    const path = childPath(type.tpath, parents, "+");
    return this.write("insert", path, draft, toFields, [{ tpath: type.tpath, wire: {}, names: type.names }], {
      returning,
    });
  }

  /** `draft` as the node `keys` name, updating it when it is there and inserting it when it is not (`put`,
   *  native-protocol.md 4.11): the answer's op says which. */
  put<D, T = unknown>(
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    keys: Target<CanPut>,
    g: Guards<T> = {},
  ): Handle<T> | undefined {
    return this.write("put", nodePath(...keys), draft, toFields, keys, g);
  }

  private write<D, T>(
    op: string,
    path: string,
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    keys: readonly NodeKey[],
    g: Guards<T>,
  ): Handle<T> | undefined {
    const read = readOf(g.returning);
    this.#add({ op, path, fields: toFields(draft), ...guardsBody(g, true, path) });
    return read ? { index: this[OPS].length - 1, read, keys } : undefined;
  }

  /** `patch` on the node `keys` name; with `returning` a read class the handle gives the node back as that type. */
  update<P, T = unknown>(
    patch: P,
    codec: PatchCodec<P>,
    keys: Target<CanUpdate>,
    g: Guards<T> = {},
  ): Handle<T> | undefined {
    const toFields = typeof codec === "function" ? codec : (p: P) => codec.toFields(p);
    const add = typeof codec === "function" || codec.toAdd === undefined ? {} : codec.toAdd(patch);
    const fields = toFields(patch);
    if (Object.keys(fields).length === 0 && Object.keys(add).length === 0)
      throw new DecodeError("the patch sets and adds no field (a member left out stays)");
    const read = readOf(g.returning);
    const body: Record<string, unknown> = {};
    if (Object.keys(fields).length > 0 || Object.keys(add).length === 0) body.fields = fields;
    if (Object.keys(add).length > 0) body.add = add;
    this.#add({ op: "update", path: nodePath(...keys), ...body, ...guardsBody(g, true, nodePath(...keys)) });
    return read ? { index: this[OPS].length - 1, read, keys } : undefined;
  }

  /** Queue a delete of the node at `keys` with optional guards (`ifExists: true` ignores 404). */
  delete(keys: Target<CanDelete>, g: Guards<unknown> & { ifExists?: boolean } = {}): void {
    const op: Record<string, unknown> = {
      op: "delete",
      path: nodePath(...keys),
      ...guardsBody(g, false, nodePath(...keys)),
    };
    if (g.ifExists) op.if_exists = true;
    this.#add(op);
  }
}

// ---- field handles and totals (sdk-dsl 3.5) ----

/** A field of the read type `R` that the profile shows as stored: `Db2.groupBy` takes it. */
export class GroupField<R, T> {
  declare readonly _read?: (r: R) => R;
  /** Wire field name or grouping expression (`year(f)`, `month(f)`, `day(f)`). */
  readonly name: string;
  /** Wire codec used to decode values of this field in aggregate results. */
  readonly codec: Codec<T>;
  constructor(name: string, codec: Codec<T>) {
    this.name = name;
    this.codec = codec;
  }
}
/** A field with an order: `Db2.min` and `Db2.max` take it. */
export class OrderField<R, T> extends GroupField<R, T> {
  declare readonly _ordered: true;
}
/** An integer or decimal field: `Db2.sum` and `Db2.avg` take it. */
export class SumField<R, T> extends OrderField<R, T> {
  declare readonly _summable: true;
}

type Dated<R> = GroupField<R, LegacyPlainDate> | GroupField<R, Instant>;
/** The group key `year(field)`: the value cut to the first day of its year. */
export function year<R>(f: Dated<R>): GroupField<R, LegacyPlainDate> {
  return new GroupField(`year(${f.name})`, W.date);
}
/** The group key `month(field)`. */
export function month<R>(f: Dated<R>): GroupField<R, LegacyPlainDate> {
  return new GroupField(`month(${f.name})`, W.date);
}
/** The group key `day(field)`. */
export function day<R>(f: Dated<R>): GroupField<R, LegacyPlainDate> {
  return new GroupField(`day(${f.name})`, W.date);
}

/** One group of `Db2.groupBy`: the key (field name, or `month(posted)`, to value; `undefined` for no value),
 *  the number of items and the exact sum of the field given. */
export interface Group {
  key: Record<string, unknown>;
  count: bigint;
  sum?: bigint | Decimal;
}

/** A sum of the server's answer: text, and it may be wider than the field's type. */
function totalOf<R>(f: GroupField<R, unknown>, v: unknown): bigint | Decimal {
  if (typeof v === "string") {
    if (f.codec === (W.decimal as Codec<unknown>)) return Decimal.parse(v);
    if (/^-?\d+$/.test(v)) return BigInt(v);
  }
  throw new DecodeError(`sum of ${f.name}: ${JSON.stringify(v)} is not a sum`);
}
function addTotals(a: bigint | Decimal | undefined, b: bigint | Decimal): bigint | Decimal {
  if (a === undefined) return b;
  if (typeof a === "bigint") return a + (b as bigint);
  return a.add(b as Decimal);
}

/** `total / n` at `scale` places, rounded once, from the integers. */
function quotient(total: bigint | Decimal, n: bigint, scale: number, mode: RoundingMode): Decimal {
  if (!Number.isInteger(scale) || scale < 0 || scale > MAX_DIGITS)
    throw new DecodeError(`avg: scale ${scale} must be an integer from 0 to ${MAX_DIGITS}`);
  if (!ROUNDING_MODES.includes(mode))
    throw new TypeError(`avg needs a rounding mode, one of ${ROUNDING_MODES.join(", ")}`);
  const text = total.toString();
  const negative = text.startsWith("-");
  const [whole, frac = ""] = (negative ? text.slice(1) : text).split(".");
  const shift = scale - frac.length;
  const num = BigInt(whole + frac) * pow10(Math.max(shift, 0));
  const den = n * pow10(Math.max(-shift, 0));
  let q = num / den;
  const r = num % den;
  if (r !== 0n) {
    const half = 2n * r - den; // below, at or above one half
    if (mode === "exact") throw new DecodeError(`avg: ${text} / ${n} does not end at ${scale} places`);
    const away = {
      down: false,
      up: true,
      floor: negative,
      ceiling: !negative,
      "half-up": half >= 0n,
      "half-even": half > 0n || (half === 0n && q % 2n === 1n),
    }[mode];
    if (away) q += 1n;
  }
  return Decimal.fromDigits(negative && q !== 0n, q.toString(), scale);
}

/** The answers of an aggregate over a whole listing, a request per page, in one state. */
async function* totals<T>(
  t: V2Transport,
  l: Listing<T, never, never>,
  params: Record<string, string>,
): AsyncGenerator<Record<string, unknown>> {
  const { spec, options: o } = l;
  if (spec.index !== undefined)
    throw new DecodeError("the listing of an index has no totals: the server has no aggregate over an index");
  for (const [name, given] of [
    ["limit", o.limit !== undefined],
    ["after", o.after !== undefined],
    ["descending", o.desc === true],
  ] as const)
    if (given) throw new DecodeError(`a total is of the whole listing: it takes no ${name}`);
  let pinned = o.asOf;
  let pin = true;
  let after: string | undefined;
  for (;;) {
    // With count=true the answer is JSON over the native protocol too.
    const q: Record<string, string> = {
      limit: String(Math.min(spec.grantLimit ?? 1000, 1000)),
      count: "true",
      ...params,
    };
    if (o.from !== undefined) q.from = o.from;
    if (o.to !== undefined) q.to = o.to;
    if (o.where !== undefined) q.where = o.where;
    if (after !== undefined) q.after = after;
    if (pinned !== undefined) q.as_of = pinned;
    let v: Record<string, unknown>;
    try {
      v = await t.total(spec.path, q);
    } catch (e) {
      const soft = o.snapshot === "any" && pin && o.asOf === undefined && pinned !== undefined;
      if (!(soft && e instanceof OliviaDbError && e.refusesAsOf)) throw e;
      pinned = undefined;
      pin = false;
      continue;
    }
    yield v;
    if (pinned === undefined && pin) pinned = Version.member(v, "version").toString();
    if (typeof v.next !== "string") return;
    if (v.next === after)
      throw new DecodeError("the total's next did not advance: stopped instead of reading the same page again");
    after = v.next;
  }
}

async function* aggregates<T, R>(
  t: V2Transport,
  l: Listing<T, never, never>,
  op: "sum" | "min" | "max",
  f: GroupField<R, unknown>,
): AsyncGenerator<{ value?: unknown; values?: unknown }> {
  for await (const v of totals(t, l, { aggregate: `${op}:${f.name}` })) {
    const a = v.aggregate as { value?: unknown; values?: unknown } | undefined;
    if (a === undefined) throw new DecodeError(`${op} of ${f.name}: no aggregate in the answer`);
    yield a;
  }
}

// ---- listings (sdk-dsl 3.2, OliviaDB/oliviadb#353) ----

/** Where a listing goes on: opaque text, to be stored and given back to `after`. */
export class Cursor {
  /** Opaque hex-encoded cursor token carrying listing identity, order, snapshot version, and key. */
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  /** Return the opaque cursor text string. */
  toString(): string {
    return this.text;
  }
}

/** What a cursor of `l` is bound to. */
function identity<T>({ spec, options: o }: Listing<T, never, never>): ListingIdentity {
  return [
    spec.path,
    spec.index?.name ?? null,
    spec.index?.key ?? null,
    o.from ?? null,
    o.to ?? null,
    o.desc ? "desc" : "asc",
    o.where ?? null,
  ];
}

/** `[listing, order, state, next]` of a cursor of a 0.7.0 client: hex of a JSON array, no checksum. */
function olderParts(c: Cursor): [string, string, string, string] | undefined {
  try {
    if (/^(?:[0-9a-f]{2})+$/.test(c.text)) {
      const bytes = Uint8Array.from(c.text.match(/../g) as string[], (h) => parseInt(h, 16));
      const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (Array.isArray(v) && v.length === 4 && v.every((x) => typeof x === "string"))
        return v as [string, string, string, string];
    }
  } catch {
    // Not the text of a cursor.
  }
  return undefined;
}

/** The text of a `from`/`to` bound: the leading key parts that are given, in the key's order. */
export function keyBound(wire: Record<string, unknown>, names: readonly string[]): string {
  const parts: string[] = [];
  for (const [i, n] of names.entries()) {
    const x = wire[n];
    if (x === undefined) {
      const later = names.slice(i + 1).find((m) => wire[m] !== undefined);
      if (later !== undefined)
        throw new DecodeError(`a bound names the leading parts of the key: ${later} is given without ${n}`);
      break;
    }
    parts.push(valueBound(x));
  }
  if (parts.length === 0) throw new DecodeError("a bound names at least the first part of the key");
  return parts.join(",");
}

/** The text of one key or index part, from its wire value. */
export function valueBound(wire: unknown): string {
  return encodeKeyPart(typeof wire === "string" ? wire : String(wire));
}

interface ListOptions2 {
  from?: string;
  to?: string;
  after?: Cursor;
  limit?: number;
  desc?: boolean;
  where?: string;
  asOf?: string;
  snapshot?: Snapshot;
}

interface ListSpec<T> {
  path: string;
  index?: { name: string; key: string };
  item: (node: unknown) => T;
  stateAllowed: boolean;
  /** The most nodes one request may examine: the grant's `limit`. */
  grantLimit?: number;
}

/**
 * One listing a profile grants, made by the generated `list...` function: the options are methods that each
 * return a new listing; `Db2.list` reads a page, `Db2.all` every item. `B` is what `from` and `to` take, `C`
 * the condition `where` takes (`never`: the listing has none).
 *
 * @example
 * ```ts
 * import { Cursor, Version } from "@olivia-db/client/v2";
 * import type { Db2, Listing } from "@olivia-db/client/v2";
 *
 * async function readPages<T>(db: Db2, base: Listing<T, string, never>): Promise<void> {
 *   const first = await db.list(base.from("A").to("Z").descending().limit(25).asOf(Version.parse("7")));
 *   console.log(first.items.length, first.hasMore);
 *   if (first.cursor) {
 *     const next = await db.list(base.after(new Cursor(first.cursor.text)).limit(25));
 *     console.log(next.items.length);
 *   }
 * }
 * ```
 */
export class Listing<T, B, C> {
  /** @internal */
  readonly spec: ListSpec<T>;
  private readonly bound: ((b: B) => string) | undefined;
  private readonly cond: ((c: C) => Record<string, unknown>) | undefined;
  /** @internal */
  readonly options: ListOptions2;
  private constructor(
    spec: ListSpec<T>,
    bound: ((b: B) => string) | undefined,
    cond: ((c: C) => Record<string, unknown>) | undefined,
    options: ListOptions2 = {},
  ) {
    this.spec = spec;
    this.bound = bound;
    this.cond = cond;
    this.options = options;
  }

  /** Used by generated code: the nodes under a collection path. */
  static nodes<T, B, C>(
    path: string,
    read: ReadOf<T>,
    bound: ((b: B) => string) | undefined,
    cond: ((c: C) => Record<string, unknown>) | undefined,
    stateAllowed: boolean,
    grantLimit?: number,
  ): Listing<T, B, C> {
    return new Listing({ path, item: (n) => read.fromWire(n), stateAllowed, grantLimit }, bound, cond);
  }

  /** Used by generated code: the entries of an index, `key` its leading parts. */
  static hits<R, B, C>(
    index: string,
    key: readonly string[],
    read: ReadOf<R>,
    bound: (b: B) => string,
    cond: ((c: C) => Record<string, unknown>) | undefined,
    stateAllowed: boolean,
  ): Listing<FindHit<R>, B, C> {
    const item = (h: unknown): FindHit<R> => {
      const hit = h as { path: string; record: string; root: unknown };
      return {
        path: hit.path,
        record: hit.record,
        root: hit.root === undefined ? undefined : read.fromWire(hit.root),
      };
    };
    return new Listing({ path: "", index: { name: index, key: key.join(",") }, item, stateAllowed }, bound, cond);
  }

  private with(o: ListOptions2): Listing<T, B, C> {
    return new Listing(this.spec, this.bound, this.cond, { ...this.options, ...o });
  }
  private text(b: B): string {
    if (this.bound === undefined)
      throw new DecodeError(`the listing ${this.spec.path} has no from or to: its type has no key`);
    return this.bound(b);
  }
  /** Starts at these leading key parts (inclusive): the lower end, in either order. */
  from(bound: B): Listing<T, B, C> {
    return this.with({ from: this.text(bound) });
  }
  /** Ends at these leading key parts (inclusive). */
  to(bound: B): Listing<T, B, C> {
    return this.with({ to: this.text(bound) });
  }
  /** Goes on behind a page's `cursor`. */
  after(cursor: Cursor): Listing<T, B, C> {
    return this.with({ after: cursor });
  }
  /** The most items of one page. */
  limit(n: number): Listing<T, B, C> {
    return this.with({ limit: n });
  }
  /** Reverse key order (not of an index listing). */
  descending(): Listing<T, B, C> {
    if (this.spec.index !== undefined) throw new DecodeError("an index listing has no descending order");
    return this.with({ desc: true });
  }
  /** Only the items the condition holds for (the generated `...Cond`). */
  where(condition: C): Listing<T, B, C> {
    if (this.cond === undefined) throw new DecodeError("this listing has no condition");
    return this.with({ where: JSON.stringify(this.cond(condition)) });
  }
  /** The state at a version or a moment (the profile must say `as_of allowed`). */
  asOf(at: Version | Date): Listing<T, B, C> {
    return this.with({ asOf: at instanceof Date ? at.toISOString() : at.toString() });
  }
  /** `"required"`: every page from one state, or the server's `ForbiddenError` (the profile does not say
   *  `as_of allowed`). `"any"`: such a profile is read over the data as they change. Without it a page read is
   *  `"any"` and a total (`Db2.sum`, ...) is `"required"`. */
  snapshot(snapshot: Snapshot): Listing<T, B, C> {
    if (snapshot !== "required" && snapshot !== "any")
      throw new DecodeError(`snapshot is "required" or "any", not ${String(snapshot)}`);
    return this.with({ snapshot });
  }
}

/** One page of a listing. */
export class Page<T> {
  /** The page's values, or the hits of an index listing. */
  readonly items: T[];
  /** Where the listing goes on; absent after the last page. A page may hold no item and still have one. */
  readonly cursor: Cursor | undefined;
  /** Whether everything the listing read up to and including this page came from one state. */
  readonly oneState: boolean;
  /** The version the page was read at. */
  readonly version: Version;
  /** @internal */
  readonly listing: Listing<T, never, never>;
  constructor(
    items: T[],
    cursor: Cursor | undefined,
    oneState: boolean,
    version: Version,
    listing: Listing<T, never, never>,
  ) {
    this.items = items;
    this.cursor = cursor;
    this.oneState = oneState;
    this.version = version;
    this.listing = listing;
  }
  /** `true` when another page may follow (`cursor !== undefined`). */
  get hasMore(): boolean {
    return this.cursor !== undefined;
  }
}

async function readPage<T>(t: V2Transport, l: Listing<T, never, never>): Promise<Page<T>> {
  const { spec, options: o } = l;
  const id = spec.index === undefined ? spec.path : `index:${spec.index.name}:${spec.index.key}`;
  const order = o.desc ? "desc" : "asc";
  let pinned = o.asOf;
  let oneState = true;
  const q: Record<string, string> = {};
  if (o.from !== undefined) q.from = o.from;
  if (o.to !== undefined) q.to = o.to;
  if (o.after !== undefined) {
    let found = readCursor(identity(l), o.after.text);
    if (found === undefined) {
      const older = olderParts(o.after);
      if (older === undefined) throw new InvalidCursorError(NOT_A_CURSOR);
      const [of, was, state, next] = older;
      if (of !== id || was !== order)
        throw new InvalidCursorError(`the cursor is of another listing or order (${of} ${was}), not of ${id} ${order}`);
      found = [state, next];
    }
    const [version, after] = found;
    pinned ??= version === "" ? undefined : version;
    if (pinned === undefined && o.snapshot === "required")
      throw new InvalidCursorError("the cursor carries no state: it is of a listing read without one");
    oneState = pinned !== undefined;
    q.after = after;
  }
  if (o.limit !== undefined) q.limit = String(o.limit);
  if (o.desc) q.order = "desc";
  if (o.where !== undefined) q.where = o.where;
  if (pinned !== undefined) q.as_of = pinned;
  let items: T[];
  let next: string | undefined;
  let version: Version;
  if (spec.index === undefined) {
    const v = (await t.list(spec.path, q)) as { nodes?: unknown; next?: unknown; version?: unknown };
    if (!Array.isArray(v.nodes)) throw new DecodeError("a listing without nodes");
    items = v.nodes.map((n) => spec.item(n));
    next = typeof v.next === "string" ? v.next : undefined;
    version = Version.parse(String(v.version));
  } else {
    if (spec.index.key !== "") q.key = spec.index.key;
    const page = await t.lookupPage(spec.index.name, q);
    items = page.hits.map((h) => spec.item(h));
    next = page.next;
    version = Version.parse(String(page.version));
  }
  if (pinned === undefined && (spec.stateAllowed || o.snapshot === "required")) pinned = version.toString();
  const cursor = next === undefined ? undefined : new Cursor(writeCursor(identity(l), pinned ?? "", next));
  return new Page(items, cursor, oneState, version, l);
}

/** A `ref` field of the items of a page, made by the generated `...Include` objects: `Db2.include` reads the
 *  nodes it names (spec sdk-dsl.md 3.7). */
export class Include<T, R> {
  /** The type path of the target (`Account/Txn`). */
  readonly target: string;
  /** The reference's text of one item; `undefined` when unset. */
  readonly ref: (item: T) => string | undefined;
  /** Generated reader used to decode each referenced target node. */
  readonly read: ReadOf<R>;
  constructor(target: string, ref: (item: T) => string | undefined, read: ReadOf<R>) {
    this.target = target;
    this.ref = ref;
    this.read = read;
  }
  /** @internal */
  path(text: string): string {
    const types = this.target.split("/");
    const keys = text.split("/");
    if (types.length !== keys.length)
      throw new DecodeError(`a reference to ${this.target} names ${types.length} levels, got ${JSON.stringify(text)}`);
    return types.map((t, i) => `${t}/${keys[i]}`).join("/");
  }
}

/** A page and the nodes a reference field of its items names (`Db2.include`). */
export class Included<T, R> {
  /** Source page whose reference fields were resolved. */
  readonly page: Page<T>;
  /** The targets that were read, by the reference's text. */
  readonly targets: ReadonlyMap<string, R>;
  /** The targets whose own read failed (forbidden, not found), by the reference's text. */
  readonly failed: ReadonlyMap<string, OliviaDbError>;
  /** Whether the page and the targets are of one state. */
  readonly oneState: boolean;
  constructor(
    page: Page<T>,
    targets: ReadonlyMap<string, R>,
    failed: ReadonlyMap<string, OliviaDbError>,
    oneState: boolean,
  ) {
    this.page = page;
    this.targets = targets;
    this.failed = failed;
    this.oneState = oneState;
  }
  /** The target a reference names; `undefined` when it is unset or in `failed`. */
  get(ref: Ref<unknown> | undefined): R | undefined {
    return ref === undefined ? undefined : this.targets.get(ref.text());
  }
}

/** Used by the generated `watch...` functions (spec sdk-dsl.md 3.8): the path of the levels (a level's type
 *  name and its key, `undefined` for any node of the level) and the reads of the types a change may be of.
 *  `Db2.changes` takes what it gives; a change's node is `{ type, node }`. */
export function watching<C>(
  levels: readonly (readonly [string, NodeKey | undefined])[],
  reads: Readonly<Record<string, ReadOf<unknown>>>,
): CanWatch<C> {
  const path = levels.map(([leaf, key]) => (key === undefined ? `${encodeKeyPart(leaf)}/*` : nodePath(key))).join("/");
  const types = Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, [name, read] as const]));
  return { path: Path.fromText(path), watchTypes: () => types } as unknown as CanWatch<C>;
}

/** A node and what is under it, read from one state (`Db2.getTree`, spec sdk-dsl.md 3.6). */
export class Tree<T> {
  /** Root node of the fetched subtree, including its loaded children. */
  readonly value: T;
  /** The version of the state the whole tree was read from. */
  readonly version: Version;
  /** The listings the server cut (`each`, or more than 1000 nodes): the listing's path and where it goes on. */
  readonly cuts: Readonly<Record<string, string>>;

  constructor(value: T, version: Version, cuts: Readonly<Record<string, string>>) {
    this.value = value;
    this.version = version;
    this.cuts = cuts;
  }

  /** `true` when the server returned the entire subtree with no truncated child listings. */
  get complete(): boolean {
    return Object.keys(this.cuts).length === 0;
  }

  /** What the tree left out of `listing` (a generated `list...` under a node of the tree), as a listing that
   *  starts behind the last node the tree holds; `undefined` when the tree holds all of it. It is read at the
   *  tree's state; without `as_of allowed` as the data are now, and its page says so. */
  rest<M, B, C>(listing: Listing<M, B, C>): Listing<M, B, C> | undefined {
    const { path, index, stateAllowed } = listing.spec;
    const after = this.cuts[path];
    if (after === undefined || index !== undefined) return undefined;
    return listing.after(
      new Cursor(writeCursor(identity(listing), stateAllowed ? this.version.toString() : "", after)),
    );
  }
}

/** A node and the version it was read at; `ifVersion` of a write takes it. */
export interface Versioned<T> {
  model: T;
  version: Version;
}

/** The answer of `db.insertMany`: an outcome per row in the order given, one entry per transaction, and
 *  `advice` when a keyed load stopped because a transaction was too large. */
export interface InsertedMany {
  items: ItemOutcome[];
  transactions: InsertedPart[];
  inserted: number;
  allInserted: boolean;
  advice: string | undefined;
}

/** One transaction of `db.insertMany`: the rows `first` to `last` (counted from 0), what became of them,
 *  the version they were committed at, and the error of a part that failed. */
export interface InsertedPart {
  first: number;
  last: number;
  state: "committed" | "replayed" | "refused" | "unknown" | "not sent";
  version?: Version;
  error?: unknown;
}

/** How `db.insertMany` sends: `chunk` rows at most in a transaction (100, at most 1000), `concurrency`
 *  transactions in flight (1), and the key under which the call can be repeated. */
export interface InsertManyOptions {
  chunk?: number;
  concurrency?: number;
  idempotencyKey?: string;
}

/**
 * Typed v2 database facade over HTTP ({@link OliviaDbClient}) or the native protocol ({@link NativeClient}),
 * working with code generated by `oliviadb codegen --api 2 --lang ts`.
 *
 * @example
 * ```ts
 * import { OliviaDbClient } from "@olivia-db/client";
 * import { Db2 } from "@olivia-db/client/v2";
 * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
 * const db = new Db2(client);
 * console.log(db);
 * ```
 */
export class Db2 {
  private readonly t: V2Transport;
  private readonly db: Db;
  constructor(client: Parameters<typeof v2Transport>[0]) {
    this.t = v2Transport(client);
    this.db = new Db(client);
  }

  /** The changes under the watched paths, the stream of `Db.watchStarted` (spec sdk-dsl.md 8): it
   *  resolves when the server has fixed the start, so a write made after it is on the stream. */
  changes<C>(paths: CanWatch<C> | CanWatch<C>[], o: WatchOptions = {}): Promise<WatchStream<C>> {
    return this.db.watchStarted(paths, o);
  }

  /** The node `keys` name, as the generated read class `read` shows it. */
  async get<T>(read: ReadOf<T>, ...keys: NodeKey[]): Promise<T> {
    return read.fromWire(await this.t.read(nodePath(...keys)));
  }

  /** `get` and the version the node was read at: `ifVersion` of a later write refuses it (412) when the node
   *  changed since (spec native-protocol.md 4.11). */
  async getVersioned<T>(read: ReadOf<T>, ...keys: NodeKey[]): Promise<Versioned<T>> {
    const v = await this.t.read(nodePath(...keys));
    return { model: read.fromWire(v), version: Version.member(v, "version") };
  }

  /** The node `keys` name (an array, root first) with what is under it, as the generated subtree `read` holds
   *  it, from one state (`?tree=true`; the profile must `get` the node's `**`). `each` keeps the first children
   *  of every listing under the node; what is left out is in `Tree.cuts` (`Tree.rest`). */
  async getTree<T>(
    read: ReadOf<T>,
    keys: readonly NodeKey[],
    o: { each?: number; asOf?: Version | Date } = {},
  ): Promise<Tree<T>> {
    const q: Record<string, string> = { tree: "true" };
    if (o.each !== undefined) q.each = String(o.each);
    if (o.asOf !== undefined) q.as_of = o.asOf instanceof Date ? o.asOf.toISOString() : o.asOf.toString();
    const v = await this.t.tree(nodePath(...keys), q);
    const next = (v as { next?: Record<string, unknown> }).next ?? {};
    const cuts = Object.fromEntries(
      Object.entries(next).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    return new Tree(read.fromWire(v), Version.member(v, "version"), cuts);
  }

  /** `get` of the state at a version or a moment (`written.version`, a `Date`): a time reads the newest state at
   *  or before it (spec native-protocol.md 4.10; the profile must say `as_of allowed`; OliviaDB/oliviadb#325). */
  async getAsOf<T>(read: ReadOf<T>, asOf: Version | Date, ...keys: NodeKey[]): Promise<T> {
    return read.fromWire(
      await this.t.read(nodePath(...keys), asOf instanceof Date ? asOf.toISOString() : asOf.toString()),
    );
  }

  /** How many items the listing has. */
  async count<T, B, C>(listing: Listing<T, B, C>): Promise<bigint> {
    let n = 0n;
    for await (const v of totals(this.t, listing as unknown as Listing<T, never, never>, {}))
      n += BigInt(v.count as number | string);
    return n;
  }

  private async added<R, B, C>(
    listing: Listing<R, B, C>,
    field: SumField<R, unknown>,
  ): Promise<{ total: bigint | Decimal | undefined; values: bigint }> {
    let total: bigint | Decimal | undefined;
    let values = 0n;
    for await (const a of aggregates(this.t, listing as unknown as Listing<R, never, never>, "sum", field)) {
      if (a.value === undefined || a.value === null) continue;
      total = addTotals(total, totalOf(field, a.value));
      values += BigInt(a.values as number | string);
    }
    return { total, values };
  }

  /** The exact sum of a field: a `bigint` for an integer field, a `Decimal` for a decimal one, `undefined` for
   *  no value. */
  async sum<R, B, C, T>(
    listing: Listing<R, B, C>,
    field: SumField<R, T>,
  ): Promise<(T extends Decimal ? Decimal : bigint) | undefined> {
    return (await this.added(listing, field)).total as (T extends Decimal ? Decimal : bigint) | undefined;
  }

  /** The sum divided by the number of values, at `scale` places; `undefined` for no value. */
  async avg<R, B, C>(
    listing: Listing<R, B, C>,
    field: SumField<R, unknown>,
    scale: number,
    rounding: RoundingMode,
  ): Promise<Decimal | undefined> {
    const { total, values } = await this.added(listing, field);
    return total === undefined ? undefined : quotient(total, values, scale, rounding);
  }

  private async extreme<R, B, C, T>(
    listing: Listing<R, B, C>,
    op: "min" | "max",
    field: OrderField<R, T>,
  ): Promise<T | undefined> {
    let best: T | undefined;
    for await (const a of aggregates(this.t, listing as unknown as Listing<R, never, never>, op, field)) {
      if (a.value === undefined || a.value === null) continue;
      const x = field.codec.decode(a.value);
      if (best === undefined || (op === "min" ? compareValues(x, best) < 0 : compareValues(x, best) > 0)) best = x;
    }
    return best;
  }

  /** The least value of a field, `undefined` for no value. */
  min<R, B, C, T>(listing: Listing<R, B, C>, field: OrderField<R, T>): Promise<T | undefined> {
    return this.extreme(listing, "min", field);
  }

  /** The greatest value of a field, `undefined` for no value. */
  max<R, B, C, T>(listing: Listing<R, B, C>, field: OrderField<R, T>): Promise<T | undefined> {
    return this.extreme(listing, "max", field);
  }

  /** One group per distinct value of one to four keys (fields, or `year`, `month`, `day` of one), with its
   *  count and, with `sum`, its exact sum. In the order the server gave the groups first. */
  async groupBy<R, B, C>(
    listing: Listing<R, B, C>,
    keys: readonly GroupField<R, unknown>[],
    o: { sum?: SumField<R, unknown> } = {},
  ): Promise<Group[]> {
    const names = keys.map((k) => k.name);
    if (names.length < 1 || names.length > 4 || new Set(names).size !== names.length)
      throw new DecodeError(`groupBy takes one to four different keys, not ${names.join(",")}`);
    const params: Record<string, string> = { group_by: names.join(",") };
    if (o.sum !== undefined) params.aggregate = `sum:${o.sum.name}`;
    const merged = new Map<string, Group & { raw: Record<string, unknown> }>();
    for await (const v of totals(this.t, listing as unknown as Listing<R, never, never>, params)) {
      if (!Array.isArray(v.groups)) throw new DecodeError("groupBy: no groups in the answer");
      for (const g of v.groups as Array<{ key: Record<string, unknown>; count: unknown; aggregate?: unknown }>) {
        const at = JSON.stringify(
          names.map((n) => g.key[n] ?? null),
          (_k, x: unknown) => (typeof x === "bigint" ? `${x}n` : x),
        );
        let cur = merged.get(at);
        if (cur === undefined) merged.set(at, (cur = { key: {}, raw: g.key, count: 0n }));
        cur.count += BigInt(g.count as number | string);
        const a = g.aggregate as { value?: unknown } | undefined;
        if (o.sum !== undefined && a?.value !== undefined && a.value !== null)
          cur.sum = addTotals(cur.sum, totalOf(o.sum, a.value));
      }
    }
    return [...merged.values()].map(({ raw, count, sum }) => {
      const key: Record<string, unknown> = {};
      for (const k of keys)
        key[k.name] = raw[k.name] === null || raw[k.name] === undefined ? undefined : k.codec.decode(raw[k.name]);
      return sum === undefined ? { key, count } : { key, count, sum };
    });
  }

  /** One page of a listing (the generated `list...` functions). */
  list<T, B, C>(listing: Listing<T, B, C>): Promise<Page<T>> {
    return readPage(this.t, listing as unknown as Listing<T, never, never>);
  }

  /** The page after `page`, or `undefined` after the last. */
  async next<T>(page: Page<T>): Promise<Page<T> | undefined> {
    return page.cursor === undefined ? undefined : readPage(this.t, page.listing.after(page.cursor));
  }

  /** Every item of the listing, a page at a time, to the end; a page that cannot be read throws. `oneState`
   *  of the answer says whether everything read came from one state. */
  all<T, B, C>(listing: Listing<T, B, C>): Walk<T> {
    const first = (): Promise<Page<T>> => this.list(listing);
    const after = (p: Page<T>): Promise<Page<T> | undefined> => this.next(p);
    const state = { oneState: true };
    const items = async function* (): AsyncGenerator<T, void, undefined> {
      for (let page: Page<T> | undefined = await first(); page; page = await after(page)) {
        state.oneState &&= page.oneState;
        yield* page.items;
      }
    };
    return Object.defineProperty(items(), "oneState", { get: () => state.oneState }) as Walk<T>;
  }

  /** The nodes the field of `include` names in the items of `page`, each read once
   *  (`POST /v1/aggregates:batchGet`, 100 in a request), at the page's version when the profile says
   *  `as_of allowed` (spec sdk-dsl.md 3.7). */
  async include<T, R>(page: Page<T>, include: Include<T, R>): Promise<Included<T, R>> {
    const texts = [...new Set(page.items.map((m) => include.ref(m)).filter((t): t is string => !!t))];
    const { spec, options } = page.listing;
    const pinned = spec.stateAllowed || options.snapshot === "required";
    const targets = new Map<string, R>();
    const failed = new Map<string, OliviaDbError>();
    for (let i = 0; i < texts.length; i += 100) {
      const chunk = texts.slice(i, i + 100);
      const body: Record<string, unknown> = { paths: chunk.map((t) => include.path(t)) };
      if (pinned) body.as_of = page.version.toString();
      const v = (await this.t.batchGet(body)) as {
        results?: { status?: unknown; node?: unknown; error?: unknown }[];
      };
      if (!Array.isArray(v.results) || v.results.length !== chunk.length)
        throw new DecodeError(`batchGet: ${JSON.stringify(v)} for ${chunk.length} paths`);
      v.results.forEach((r, j) => {
        if (r.status === 200) {
          targets.set(chunk[j], include.read.fromWire(r.node));
          return;
        }
        const error = OliviaDbError.of(Number(r.status), (r.error ?? {}) as Record<string, unknown>);
        if (options.snapshot === "required" && !spec.stateAllowed) throw error;
        failed.set(chunk[j], error);
      });
    }
    const oneState = page.oneState && (spec.stateAllowed || texts.length === 0);
    return new Included(page, targets, failed, oneState);
  }

  /** Send all queued operations in `txn` as a single atomic transaction; throws {@link DecodeError} if `txn` is empty. */
  async send(txn: Txn2): Promise<Written2> {
    txn.seal();
    if (txn[OPS].length === 0) throw new DecodeError("a transaction has no operation to send");
    const body: Record<string, unknown> = { ops: txn[OPS] };
    if (txn.idempotencyKey !== undefined) body.idempotency_key = txn.idempotencyKey;
    if (txn.txnId !== undefined) body.txn_id = txn.txnId;
    try {
      return new Written2(await this.t.txn(body));
    } catch (e) {
      if (e instanceof ConditionFailedError) {
        const { op_index, phase, condition } = e.problem as {
          op_index?: unknown;
          phase?: unknown;
          condition?: unknown;
        };
        const list = txn[OPS][Number(op_index)]?.[String(phase)];
        if (Array.isArray(list)) e.failedCondition = list[Number(condition)] as Condition | undefined;
      }
      throw e;
    }
  }

  /** What became of the write with this transaction handle: `state` `committed`, `refused` or `never`
   *  (`OliviaDbClient.outcome`). `never` closes the handle. */
  outcome(txnId: string): Promise<Outcome> {
    if (!this.t.outcome) throw new DecodeError("outcome: this transport has no transaction handles");
    return this.t.outcome(txnId);
  }

  /** The stored result of the transaction sent under `idempotencyKey`, without writing (spec `schema.md`
   *  6.4): `null` when no request with the key has committed, so sending it is safe; `ConflictError` (409
   *  `in-progress`, retryable) while one is running. Ask before building a transaction from data you read.
   *  Needs a server of 0.7 or later: an older one is `NotSupportedError`. */
  async txnResult(idempotencyKey: string): Promise<Written2 | null> {
    const v = await storedResult((body) => this.t.txn(body), this.t.features?.bind(this.t), idempotencyKey);
    return v === null ? null : new Written2(v);
  }

  /** `build` collects operations on a new `Txn2`; they are sent once, as one transaction. */
  async transaction(
    build: (t: Txn2) => unknown,
    o: { idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written2> {
    return this.runTxn(build, { ...o, retries: 0 });
  }

  /**
   * `transaction` that runs `f` again after a 412 for a version this run read itself (`t.read`,
   * `t.updateChecked`, or `t.peek` with its version given to `t.unchangedSince`), at most `retries` times
   * (default 3; with a `txnId` it runs once: a handle names one request). A stale version the caller gave, or
   * one read outside `t`, and a failed `check` or condition are thrown at once.
   *
   * **`f` may run more than once**, each time with a new `Txn2` (`t.attempt` is the number of the run): it
   * must not do anything that cannot be repeated; do that after `runTxn` returns.
   */
  async runTxn(
    f: (t: Txn2) => unknown,
    o: { retries?: number; idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written2> {
    const retries = o.txnId !== undefined ? 0 : (o.retries ?? TXN_RETRIES);
    if (!Number.isInteger(retries) || retries < 0)
      throw new RangeError("runTxn: retries must be a non-negative integer");
    let last: OliviaDbError | undefined;
    let refused: string | undefined;
    for (let i = 0; i <= retries; i++) {
      if (i > 0) {
        // A random pause, so that writers of one record do not push each other out (spec sdk-dsl.md 3).
        const ms = 1 + Math.floor(Math.random() * Math.min(10 << Math.min(i, 5), 200));
        await new Promise((done) => setTimeout(done, ms));
      }
      const t = new Txn2(this, i + 1);
      t.idempotencyKey = o.idempotencyKey;
      t.txnId = o.txnId;
      try {
        try {
          await f(t);
        } finally {
          t.seal(); // the run is over, however it ended: a kept `t` takes no more
        }
        if (t.pending > 0)
          throw new DecodeError(
            "the transaction function returned while an operation was still running (a missing `await` on `t.updateChecked(...)`?): nothing was sent",
          );
        // The request that was just refused cannot succeed (OliviaDB/oliviadb#262).
        if (last !== undefined && JSON.stringify(t[OPS]) === refused) throw last;
        return await this.send(t);
      } catch (e) {
        if (
          e === last ||
          !(e instanceof OliviaDbError && e.status === 412) ||
          e instanceof ConditionFailedError ||
          (e.problem as { field?: unknown }).field !== undefined ||
          !t.mayRunAgain(e)
        )
          throw e;
        last = e;
        refused = JSON.stringify(t[OPS]);
      }
    }
    // Reached only after a 412 that was to be retried.
    throw last as OliviaDbError;
  }

  /** One insert; with `returning` a read class, `value` of the answer is the node as that type. */
  insert<D, T = unknown>(
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    keys: Target<CanInsert>,
    o: { idempotencyKey?: string; txnId?: string; returning?: ReadOf<T> } = {},
  ): Promise<{ written: Written2; value: T | undefined }> {
    return this.one((t) => t.insert(draft, toFields, keys, o.returning), o.idempotencyKey, o.txnId);
  }

  /**
   * Insert many nodes, each row a draft and the keys of its node. **Not one transaction**: the rows are cut
   * into transactions of at most `chunk`, each all or none, sent one after another; the first that fails stops
   * the rest. With `concurrency` above 1 that many are in flight, every one is sent and the order is not kept.
   * For all or nothing use `transaction`.
   *
   * With `idempotencyKey` the call can be repeated: the same key, rows and `chunk` replay what committed and
   * run the rest; other rows or another `chunk` are a 409 `idempotency-conflict`. The rows are then also cut
   * where the root changes, and a transaction refused as too large is not cut again (`advice`). Without it a
   * transaction refused for its size or for writing several aggregates is sent again in smaller ones
   * (spec sdk-dsl.md 3.9).
   */
  insertMany<D>(
    rows: Iterable<readonly [D, Target<CanInsert>]>,
    toFields: (d: D) => Record<string, unknown>,
    o: InsertManyOptions = {},
  ): Promise<InsertedMany> {
    const ops = [...rows].map(([draft, keys]) => ({ op: "insert", path: nodePath(...keys), fields: toFields(draft) }));
    return this.load(ops, o);
  }

  /** `insertMany` of nodes of one collection whose last key part the server assigns: `type` and `parents` as
   *  for `insertAuto`. Without `idempotencyKey` a repeat after a failure stores the committed rows twice. */
  insertManyAuto<D>(
    drafts: Iterable<D>,
    toFields: (d: D) => Record<string, unknown>,
    type: { readonly tpath: string; readonly names: readonly string[] } & CanInsert,
    parents: NodeKey[],
    o: InsertManyOptions = {},
  ): Promise<InsertedMany> {
    const path = childPath(type.tpath, parents, "+");
    return this.load(
      [...drafts].map((d) => ({ op: "insert", path, fields: toFields(d) })),
      o,
    );
  }

  private async load(ops: Record<string, unknown>[], o: InsertManyOptions): Promise<InsertedMany> {
    const size = Math.max(1, Math.min(o.chunk ?? 100, 1000));
    const key = o.idempotencyKey;
    if (key !== undefined && (key.length < 1 || key.length > 255))
      throw new RangeError("idempotencyKey must be a string of 1 to 255 characters");
    const units: [number, number][] = [];
    if (key === undefined) for (let a = 0; a < ops.length; a += size) units.push([a, Math.min(a + size, ops.length)]);
    else units.push(...cutKeyed(ops, size));
    if (key !== undefined && units.length > 0 && `${key}.${units.length - 1}`.length > 255)
      throw new RangeError(`idempotencyKey is too long for ${units.length} transactions: 255 characters at most`);
    const paths = ops.map((op) => String(op.path));
    const ordered = (o.concurrency ?? 1) <= 1;
    const byRoot = { value: false };
    const done = new Map<number, Written2>();
    const parts: InsertedPart[] = [];
    let stopped = false;
    let next = 0;
    const send = async (a: number, b: number, under?: string): Promise<void> => {
      const body: Record<string, unknown> = { ops: ops.slice(a, b) };
      if (under !== undefined) body.idempotency_key = under;
      done.set(a, new Written2(await this.t.txn(body)));
    };
    const part = (a: number, b: number, sent: boolean, error?: unknown): InsertedPart => {
      if (!sent) return { first: a, last: b - 1, state: "not sent" };
      if (error !== undefined) {
        const state = error instanceof OutcomeUnknownError ? "unknown" : "refused";
        return { first: a, last: b - 1, state, error };
      }
      const w = done.get(a)!;
      return { first: a, last: b - 1, state: w.replayed ? "replayed" : "committed", version: w.version };
    };
    const work = async (): Promise<void> => {
      for (let i = next++; i < units.length; i = next++) {
        const [a, b] = units[i];
        if (ordered && stopped) {
          parts.push(part(a, b, false));
          continue;
        }
        let out: BatchResult[];
        if (key === undefined) out = await sendBatch(paths, a, b, send, byRoot, ordered);
        else {
          try {
            await send(a, b, `${key}.${i}`);
            out = [{ start: a, end: b, sent: true }];
          } catch (error) {
            // The outcome of these rows, not of the call.
            out = [{ start: a, end: b, sent: true, error }];
          }
        }
        for (const r of out) {
          if (r.error !== undefined) stopped = true;
          parts.push(part(r.start, r.end, r.sent, r.error));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 1, units.length)) }, work));
    parts.sort((x, y) => x.first - y.first);
    const items: ItemOutcome[] = [];
    for (const p of parts) {
      const ok = p.state === "committed" || p.state === "replayed";
      for (let i = p.first; i <= p.last; i++)
        items.push({ inserted: ok, sent: p.state !== "not sent", ...(p.error !== undefined && { error: p.error }) });
    }
    const inserted = items.filter((i) => i.inserted).length;
    const large = parts.find((p) => p.error instanceof OliviaDbError && p.error.status === 413);
    const advice =
      key === undefined || large === undefined
        ? undefined
        : `rows ${large.first} to ${large.last} are more than one transaction may hold; ${inserted} rows are ` +
          "committed. Load the rows that are not with a new call, a new idempotency key and a chunk under " +
          `${large.last + 1 - large.first}.`;
    return { items, transactions: parts, inserted, allInserted: inserted === items.length, advice };
  }

  /** One insert of a node whose last key part the server assigns (`Txn2.insertAuto`). */
  insertAuto<D, T = unknown>(
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    type: { readonly tpath: string; readonly names: readonly string[] } & CanInsert,
    parents: NodeKey[],
    o: { idempotencyKey?: string; txnId?: string; returning?: ReadOf<T> } = {},
  ): Promise<{ written: Written2; value: T | undefined }> {
    return this.one((t) => t.insertAuto(draft, toFields, type, parents, o.returning), o.idempotencyKey, o.txnId);
  }

  /** One `put` (`Txn2.put`). */
  put<D, T = unknown>(
    draft: D,
    toFields: (d: D) => Record<string, unknown>,
    keys: Target<CanPut>,
    g: Guards<T> & { idempotencyKey?: string; txnId?: string } = {},
  ): Promise<{ written: Written2; value: T | undefined }> {
    return this.one((t) => t.put(draft, toFields, keys, g), g.idempotencyKey, g.txnId);
  }

  private async one<T>(
    op: (t: Txn2) => Handle<T> | undefined,
    idempotencyKey: string | undefined,
    txnId: string | undefined,
  ): Promise<{ written: Written2; value: T | undefined }> {
    let h: Handle<T> | undefined;
    const written = await this.transaction(
      (t) => {
        h = op(t);
      },
      { idempotencyKey, txnId },
    );
    return returned(written, h);
  }

  /** One update; with `returning` a read class, `value` of the answer is the node as that type. */
  async update<P, T = unknown>(
    patch: P,
    toFields: PatchCodec<P>,
    keys: Target<CanUpdate>,
    g: Guards<T> & { idempotencyKey?: string; txnId?: string } = {},
  ): Promise<{ written: Written2; value: T | undefined }> {
    let h: Handle<T> | undefined;
    const written = await this.transaction(
      (t) => {
        h = t.update(patch, toFields, keys, g);
      },
      { idempotencyKey: g.idempotencyKey, txnId: g.txnId },
    );
    return returned(written, h);
  }

  /** Delete the node at `keys` in a single-operation transaction (`ifExists: true` ignores 404). */
  delete(
    keys: Target<CanDelete>,
    g: Guards<unknown> & { ifExists?: boolean; idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written2> {
    return this.transaction((t) => t.delete(keys, g), { idempotencyKey: g.idempotencyKey, txnId: g.txnId });
  }

  /** Several nodes in one request and one snapshot (`POST /v1/aggregates:batchGet`), at most 100: each node is
   *  named by its keys, and one that is not there or not granted fails alone. */
  async getMany<T>(read: ReadOf<T>, nodes: NodeKey[][]): Promise<BatchAnswer<T>> {
    const paths = nodes.map((k) => nodePath(...k));
    const v = (await this.t.batchGet({ paths })) as {
      version?: unknown;
      results?: { status?: unknown; node?: unknown; error?: unknown }[];
    };
    if (!Array.isArray(v.results) || v.results.length !== paths.length)
      throw new DecodeError(`batchGet: ${JSON.stringify(v)} for ${paths.length} paths`);
    const items = v.results.map((r, i) =>
      r.status === 200
        ? { path: paths[i], value: read.fromWire(r.node), error: undefined }
        : {
            path: paths[i],
            value: undefined,
            error: OliviaDbError.of(Number(r.status), (r.error ?? {}) as Record<string, unknown>),
          },
    );
    return { items, version: Version.parse(String(v.version)) };
  }

  /** Every hit of an index's key (`GET /v1/lookup/{index}`; the pages are followed to the end): `key` has the text
   *  of each key value, not encoded. `find` asks by the fields and lets the server choose the index. */
  async lookup<T>(read: ReadOf<T>, index: string, key: string[]): Promise<FindHit<T>[]> {
    const hits = await this.t.lookup(index, key.map(encodeKeyPart).join(","));
    return hits.map((h) => ({
      path: h.path,
      record: h.record,
      root: h.root === undefined ? undefined : read.fromWire(h.root),
    }));
  }

  /** Ranked text search over an aggregate (`POST /v1/search/{aggregate}`): at most `limit` roots, within `budget`
   *  tokens. */
  async search<T>(
    read: ReadOf<T>,
    aggregate: string,
    query: string,
    o: { limit?: number; budget?: number } = {},
  ): Promise<Scored<T>[]> {
    const body: Record<string, unknown> = { query };
    if (o.limit !== undefined) body.limit = o.limit;
    if (o.budget !== undefined) body.budget = o.budget;
    const hits = await this.t.search(aggregate, body);
    return hits.map(([node, score]) => ({ score, value: read.fromWire(node) }));
  }

  /** The nodes of a vector index nearest to a text (the server embeds it with the index's model) or to a vector
   *  (`POST /v1/vector-search/{index}`), at most `limit` (the server's default is 10). */
  async vectorSearch<T>(
    read: ReadOf<T>,
    index: string,
    near: string | readonly number[],
    o: { limit?: number } = {},
  ): Promise<Scored<T>[]> {
    const body: Record<string, unknown> = typeof near === "string" ? { query: near } : { vector: [...near] };
    if (o.limit !== undefined) body.limit = o.limit;
    const v = (await this.t.vectorSearch(index, body)) as { results?: { score?: unknown }[] };
    if (!Array.isArray(v.results)) throw new DecodeError("vector search: no results");
    return v.results.map((h) => ({ score: Number(h.score ?? 0), value: read.fromWire(h) }));
  }

  /** One page of a `find` (`GET /v1/find/{type}`): the hits and `next`. */
  async find<T>(f: Find<T>, o: { limit?: number; after?: string } = {}): Promise<FindAnswer<T>> {
    const params: Record<string, string> = {};
    if (o.limit !== undefined) params.limit = String(o.limit);
    if (o.after !== undefined) params.after = o.after;
    return f.answer(await this.t.find(f.typePath, [...f.by], [...f.key], params));
  }
}

brandErrors({ AttemptFailed, RetryError });
