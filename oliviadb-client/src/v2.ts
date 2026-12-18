// SPDX-License-Identifier: Apache-2.0
/**
 * The 0.6 typed facade, "v2" (design `sdk-0.6`, section 17.2): additive, beside the frozen v1
 * surface of `@olivia-db/client/dsl`. Code that `oliviadb codegen --api 2 --lang ts` writes
 * imports from here. It mirrors the Rust SDK's `oliviadb::v2`: `Version`, `Decimal`, key text,
 * the retry controller, `Reported`, and the wire forms of generated read, draft and patch types.
 */
import { DecodeError, Instant, PlainDate as LegacyPlainDate } from "./dsl.ts";

// ---- Version (6.1) ----

const U64_MAX = (1n << 64n) - 1n;

/**
 * A commit's read snapshot: an unsigned 64-bit value, opaque, no default, read from the wire
 * losslessly. Canonical decimal text, strict equality, unsigned order.
 */
export class Version {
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
  equals(o: Version): boolean {
    return this.#bits === o.#bits;
  }
  /** Unsigned order: negative, zero or positive. */
  compare(o: Version): -1 | 0 | 1 {
    return this.#bits < o.#bits ? -1 : this.#bits > o.#bits ? 1 : 0;
  }
  toString(): string {
    return this.#bits.toString();
  }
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

export type RoundingMode = "exact" | "down" | "up" | "floor" | "ceiling" | "half-up" | "half-even";

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

function digitsOf(n: bigint): number {
  return (n < 0n ? -n : n).toString().length;
}

/** An exact decimal: `unscaled` times ten to the power of minus `scale`. A `number` is never accepted. */
export class Decimal {
  readonly #unscaled: bigint;
  readonly #scale: number;
  private constructor(unscaled: bigint, scale: number) {
    this.#unscaled = unscaled;
    this.#scale = scale;
  }
  private static checked(unscaled: bigint, scale: number): Decimal {
    if (scale > MAX_DIGITS || digitsOf(unscaled) > MAX_DIGITS)
      throw new DecodeError(`decimal with more than ${MAX_DIGITS} digits`);
    return new Decimal(unscaled, scale);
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
  static fromInt(v: number | bigint): Decimal {
    if (typeof v === "number" && !Number.isSafeInteger(v)) throw new RangeError("Decimal.fromInt: not a safe integer");
    return Decimal.checked(BigInt(v), 0);
  }
  static fromDigits(negative: boolean, magnitude: string, scale: number): Decimal {
    if (!/^\d+$/.test(magnitude))
      throw new DecodeError(`${JSON.stringify(magnitude.slice(0, 80))} is not decimal digits`);
    const n = BigInt(magnitude);
    return Decimal.checked(negative ? -n : n, scale);
  }
  get scale(): number {
    return this.#scale;
  }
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
  eq(o: Decimal): boolean {
    return this.compare(o) === 0;
  }
  add(o: Decimal): Decimal {
    const [a, b, s] = this.#aligned(o);
    return Decimal.checked(a + b, s);
  }
  sub(o: Decimal): Decimal {
    const [a, b, s] = this.#aligned(o);
    return Decimal.checked(a - b, s);
  }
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
  toJSON(): string {
    return this.toString();
  }
}

// ---- key text (4.2) ----

/** RFC 3986 unreserved characters except `~`, which is the reserved marker of ordered addressing. */
const UNRESERVED = /[A-Za-z0-9\-._]/;

/** One part, UTF-8 percent-encoded once, upper-case hex; everything but the unreserved set is encoded. */
export function encodeKeyPart(part: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(part)) {
    const c = String.fromCharCode(b);
    out += b < 128 && UNRESERVED.test(c) ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** The inverse of `encodeKeyPart`; refuses anything the encoder would not have written. */
export function decodeKeyPart(text: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === "%") {
      const hex = text.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex))
        throw new DecodeError(`key text has a bad percent escape near ${JSON.stringify(text.slice(i, i + 3))}`);
      const v = parseInt(hex, 16);
      if (/[a-f]/.test(hex) || (v < 128 && UNRESERVED.test(String.fromCharCode(v)))) {
        throw new DecodeError(`key text escape %${hex} is not canonical (upper-case hex, only for bytes that need it)`);
      }
      bytes.push(v);
      i += 3;
    } else if (UNRESERVED.test(c)) {
      bytes.push(c.charCodeAt(0));
      i += 1;
    } else {
      throw new DecodeError(
        `key text has the raw character ${JSON.stringify(String.fromCodePoint(text.codePointAt(i) ?? 63))}, which must be percent-encoded`,
      );
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    throw new DecodeError("a key part is not UTF-8 after decoding");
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

/** Send budget of one logical call. The default is one send and no wait. */
export interface RetryBudget {
  /** One monotonic deadline over queueing, sends and waits, in milliseconds. */
  readonly deadlineMs: number;
  /** Most sends, the first included. */
  readonly maxSends: number;
}

export const RetryBudgets = {
  /** One send, no wait: the default of every v2 call. */
  single: { deadlineMs: 0, maxSends: 1 } as RetryBudget,
  /** The explicit opt-in preset for background work: 15 s, at most 5 sends. */
  background: { deadlineMs: 15_000, maxSends: 5 } as RetryBudget,
};

export type CallKind = "read" | "write";

const attemptToken = Symbol("attempt");

/** Permission to send once. Only the controller makes one; a transport takes it before any I/O. */
export class Attempt {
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
  readonly failure: AttemptFailure<E>;
  constructor(failure: AttemptFailure<E>) {
    super(`attempt failed (${failure.kind})`);
    this.failure = failure;
  }
}

/** What the controller ends with. */
export class RetryError<E> extends Error {
  readonly reason: "outcome-unknown" | "rate-limited" | "exhausted" | "failed";
  readonly error: E;
  readonly retryAfterMs?: number;
  constructor(reason: RetryError<E>["reason"], error: E, retryAfterMs?: number) {
    super(`${reason}: ${(error as { message?: string })?.message ?? String(error)}`);
    this.reason = reason;
    this.error = error;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RetryEvent {
  readonly afterSend: number;
  readonly waitMs: number;
}

export interface RetryStats {
  sends: number;
  retries: number;
  waitedMs: number;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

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
  display(): string {
    return this.#text;
  }
  toString(): string {
    return this.#text;
  }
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
  text(): string {
    return this.#text;
  }
  /** The key parts of the target, one per level, decoded (OliviaDB/oliviadb#344). */
  key(): string[] {
    return this.#text === "" ? [] : this.#text.split(/[/,]/).map(decodeURIComponent);
  }
  equals(o: Ref<T>): boolean {
    return this.#text === o.#text;
  }
  toString(): string {
    return this.#text;
  }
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
 */
export class Find<T> {
  readonly typePath: string;
  readonly by: readonly string[];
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

  /** Reads the JSON answer of the request. */
  answer(v: unknown): FindAnswer<T> {
    const text = (x: unknown, what: string): string => {
      if (typeof x !== "string") throw new DecodeError(`find answer: ${what} is missing`);
      return x;
    };
    const a = v as { index?: unknown; next?: unknown; results?: unknown } | null;
    if (!Array.isArray(a?.results)) throw new DecodeError("find answer: results is missing");
    const hits = (a.results as Record<string, unknown>[]).map((r) => ({
      path: text(r.path, "path"),
      record: text(r.record, "record"),
      root: r.root === undefined || r.root === null ? undefined : this.root(r.root),
    }));
    return { index: text(a.index, "index"), hits, next: typeof a.next === "string" ? a.next : undefined };
  }
}
