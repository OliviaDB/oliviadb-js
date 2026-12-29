// SPDX-License-Identifier: Apache-2.0
/**
 * Typed models and queries: the runtime of the code `oliviadb codegen --lang ts` generates
 * (`sdk-dsl.md` of the specification). Generated code holds the schema's models, keys, paths,
 * patches and new-node types as types, and tables that describe them; every request is made
 * here, over HTTP (OliviaDbClient) or the native protocol (NativeClient of
 * `@olivia-db/client/native`).
 *
 *   const db = new Db(new OliviaDbClient({ baseUrl, apiKey }));
 *   const c = await db.get(Customer.key("42"), { tree: true });
 *   await db.txn((t) => {
 *     t.update(Customer.key("42").account("1001"), { add: { balance: amount.neg() } });
 *     t.update(Customer.key("42").account("1002"), { add: { balance: amount } });
 *   });
 *
 * A read's answer is decoded into the model from the node form the network API documents
 * (`docs/network-api.md`, "Native aggregates"): over HTTP its JSON, over the native protocol
 * the rows given in that form by the row reader (`Rows.toJson`). A node written with another
 * layout of its type than the one the generated code was made for (an older version of the
 * schema) is read by field number from that layout's fields (the connection's descriptors, or
 * `GET /v1/layouts/{id}` over HTTP), fields it lacks with their declared defaults (`adapt`); a
 * field whose type conflicts is a SchemaMismatchError naming it, never decoded by guess. A field the model requires and the answer
 * lacks, or shows masked where it is not text (a number, decimal, date ... shows as `****`), is a
 * DecodeError naming it, never a default. A masked text field is text like any other (the answer has no marker for
 * it, for example `********lace`), so the client cannot tell it: generate the code with the profile
 * of the key that reads, and treat a masked profile's text as masked.
 *
 * A node read without `tree` has empty child lists and `isTree` false; a tree read fills them and
 * sets `isTree` (an empty list after a node read is not data: check `isTree`). A tree read that cut
 * a listing (`each`, or the 1000 nodes of a tree) leaves `isTree` false too: its lists hold only what
 * was read, and `getCuts` returns the cut listings and where each goes on.
 */

import { committedUnreadable } from "./outcome.ts";
import { brandErrors } from "./brand.ts";
import { sendBatch } from "./batching.ts";
import { type Outcome as NodeOutcome, outcomeOf } from "./outcome.ts";
import { nodeKeyOf, type KeyClass } from "./nodekey.ts";
import {
  OliviaDbClient,
  OliviaDbError,
  asVersion,
  type Json,
  type RequestOptions,
  type Version,
  NotFoundError,
  NotSupportedError,
  InvalidRequestError,
  ConditionFailedError,
  type Outcome,
  OutcomeUnknownError,
  UnavailableError,
  AuthenticationError,
  ConnectionClosedError,
  GoneError,
  PositionExpired,
} from "./index.ts";

// ---- errors ----

/** An answer the generated code cannot read as its model (a field missing or of another type). */
export class DecodeError extends OliviaDbError {
  /** Standard error name (`"DecodeError"`). */
  override readonly name: string = "DecodeError";
  constructor(message: string) {
    super(0, { type: "decode", detail: message });
    this.message = message;
  }
}

/** A page cursor that is not one, or is of another listing: an invalid request (status 400). It is
 *  a `DecodeError`, so a handler of that keeps working. */
export class InvalidCursorError extends DecodeError {
  /** Standard error name (`"InvalidCursorError"`). */
  override readonly name: string = "InvalidCursorError";
  /** 400: the request that carried the cursor is at fault. */
  override readonly status: number = 400;
  /** `"invalid-request"`. */
  override readonly type: string = "invalid-request";
}

/** The refusal of a key part with no text, before anything is sent. */
export function emptyKey(of: string): InvalidRequestError {
  return new InvalidRequestError(400, { type: "invalid-request", detail: `${of}: a key part is not empty` });
}

/** A node written with a layout that conflicts with the generated code's: another type under the
 *  same field number, or a layout the connection cannot describe. */
export class SchemaMismatchError extends OliviaDbError {
  /** Standard error name (`"SchemaMismatchError"`). */
  override readonly name: string = "SchemaMismatchError";
  constructor(message: string) {
    super(0, { type: "schema-mismatch", detail: message });
    this.message = message;
  }
}

/** A request the client refused before sending it (a listing's limit above the profile's, an
 *  operation the transaction cannot hold): nothing was sent, sending it again unchanged fails
 *  the same way. */
export class RequestRefusedError extends OliviaDbError {
  /** Standard error name (`"RequestRefusedError"`). */
  override readonly name: string = "RequestRefusedError";
  constructor(message: string) {
    super(0, { type: "request-refused", detail: message });
    this.message = message;
  }
}

// ---- values ----

/**
 * An exact decimal (`decimal(p,s)`): `unscaled × 10^-scale`.
 *
 * @example
 * ```ts
 * import { Decimal } from "@olivia-db/client/dsl";
 * const total = Decimal.parse("12.50").add(Decimal.parse("0.25"));
 * console.log(total.toString());
 * ```
 */
export class Decimal {
  /** Unscaled integer digits. */
  readonly unscaled: bigint;
  /** Number of fractional decimal digits (0 to 63). */
  readonly scale: number;
  constructor(unscaled: bigint, scale: number) {
    if (typeof unscaled !== "bigint") throw new TypeError("Decimal: the unscaled value must be a bigint");
    // A negative, fractional or over-wide scale is impossible: `decimal(p,s)` holds at most 63
    // fraction digits (`spec/schema.md`; OliviaDB/oliviadb#341).
    if (!Number.isInteger(scale) || scale < 0 || scale > 63)
      throw new RangeError(`Decimal: the scale ${scale} is not an integer from 0 to 63`);
    this.unscaled = unscaled;
    this.scale = scale;
  }
  /** `-12.50`, `3`, `+0.5`; anything else throws DecodeError. */
  static parse(s: string): Decimal {
    const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
    if (!m || (m[2] === "" && (m[3] ?? "") === "")) throw new DecodeError(`decimal ${JSON.stringify(s)}`);
    const f = m[3] ?? "";
    const u = BigInt(`${m[2]}${f}` || "0");
    return new Decimal(m[1] === "-" ? -u : u, f.length);
  }
  private at(scale: number): bigint {
    return this.unscaled * 10n ** BigInt(scale - this.scale);
  }
  /** Return the negated decimal value. */
  neg(): Decimal {
    return new Decimal(-this.unscaled, this.scale);
  }
  /** Add `o` to this decimal, preserving the larger scale. */
  add(o: Decimal): Decimal {
    const s = Math.max(this.scale, o.scale);
    return new Decimal(this.at(s) + o.at(s), s);
  }
  /** Equal values, whatever their scales (`1.50` equals `1.5`). */
  equals(o: Decimal): boolean {
    const s = Math.max(this.scale, o.scale);
    return this.at(s) === o.at(s);
  }
  /** Format as exact decimal text keeping this instance's scale. */
  toString(): string {
    const neg = this.unscaled < 0n;
    let d = (neg ? -this.unscaled : this.unscaled).toString();
    if (this.scale > 0) {
      d = d.padStart(this.scale + 1, "0");
      d = `${d.slice(0, d.length - this.scale)}.${d.slice(d.length - this.scale)}`;
    }
    return neg ? `-${d}` : d;
  }
  /** Serialize as exact decimal text for `JSON.stringify`. */
  toJSON(): string {
    return this.toString();
  }
}

// Days from a civil date and back (proleptic Gregorian; H. Hinnant, "chrono-Compatible
// Low-Level Date Algorithms", days_from_civil / civil_from_days).
function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * ((m + 9) % 12) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z: number): [number, number, number] {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

const pad = (n: number, w: number) => String(n).padStart(w, "0");

function daysInMonth(y: number, m: number): number {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

const MAKE = Symbol("PlainDate");

/**
 * A calendar date (`date`): days since 1970-01-01. Made with `PlainDate.of`, `parse` or
 * `fromEpochDays`; the constructor is private (it took raw days, so `new PlainDate(2026)` was
 * 1975-07-20; OliviaDB/oliviadb#341).
 *
 * @example
 * ```ts
 * import { PlainDate } from "@olivia-db/client/dsl";
 * const d = PlainDate.of(2026, 12, 26);
 * console.log(d.toString());
 * ```
 */
export class PlainDate {
  /** Whole days since `1970-01-01`. */
  readonly days: number;
  private constructor(days: number, make: symbol) {
    if (make !== MAKE)
      throw new TypeError(
        "PlainDate has no public constructor: use PlainDate.of(y, m, d), PlainDate.parse(text) or PlainDate.fromEpochDays(n)",
      );
    if (!Number.isSafeInteger(days)) throw new RangeError(`PlainDate: ${days} is not a whole number of days`);
    this.days = days;
  }
  /** A date from a count of days since 1970-01-01 (what `days` holds). Prefer `of` and `parse`. */
  static fromEpochDays(days: number): PlainDate {
    return new PlainDate(days, MAKE);
  }
  /** A checked date: an impossible one (`2026-02-31`, month 13) throws `RangeError`; it is never
   *  rolled over to another date (OliviaDB/oliviadb#341). Years 0 to 9999. */
  static of(y: number, m: number, d: number): PlainDate {
    if (![y, m, d].every(Number.isInteger)) throw new RangeError(`PlainDate.of(${y}, ${m}, ${d}): not whole numbers`);
    if (y < 0 || y > 9999) throw new RangeError(`PlainDate.of: the year ${y} is outside 0..9999`);
    if (m < 1 || m > 12) throw new RangeError(`PlainDate.of: the month ${m} is outside 1..12`);
    const last = daysInMonth(y, m);
    if (d < 1 || d > last) throw new RangeError(`PlainDate.of: ${pad(y, 4)}-${pad(m, 2)} has ${last} days, not ${d}`);
    return PlainDate.fromEpochDays(daysFromCivil(y, m, d));
  }
  /** `YYYY-MM-DD`; a date the calendar does not have is a DecodeError. */
  static parse(s: string): PlainDate {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) throw new DecodeError(`date ${JSON.stringify(s)}`);
    try {
      return PlainDate.of(+m[1], +m[2], +m[3]);
    } catch (e) {
      throw new DecodeError(`date ${JSON.stringify(s)}: ${(e as Error).message}`);
    }
  }
  /** Return `true` when `o` represents the same calendar date. */
  equals(o: PlainDate): boolean {
    return this.days === o.days;
  }
  /** Format as `YYYY-MM-DD`. */
  toString(): string {
    const [y, m, d] = civilFromDays(this.days);
    return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
  }
  /** Serialize as `YYYY-MM-DD` for `JSON.stringify`. */
  toJSON(): string {
    return this.toString();
  }
}

/**
 * An instant in UTC (`timestamp`): microseconds since 1970-01-01T00:00:00Z.
 *
 * @example
 * ```ts
 * import { Instant } from "@olivia-db/client/dsl";
 * const ts = Instant.parse("2026-12-26T10:00:00Z");
 * console.log(ts.toString());
 * ```
 */
export class Instant {
  /** Microseconds since `1970-01-01T00:00:00Z`. */
  readonly micros: bigint;
  constructor(micros: bigint) {
    if (typeof micros !== "bigint") throw new TypeError("Instant: the microseconds must be a bigint");
    this.micros = micros;
  }
  /** The current instant (system clock), at millisecond precision from `Date.now()`. */
  static now(): Instant {
    return new Instant(BigInt(Date.now()) * 1000n);
  }
  /** From a JavaScript `Date` (millisecond precision); an invalid `Date` throws `RangeError`. */
  static fromDate(d: Date): Instant {
    if (!(d instanceof Date) || !Number.isFinite(d.getTime()))
      throw new RangeError(`Instant.fromDate: ${String(d)} is not a valid Date`);
    return new Instant(BigInt(Math.trunc(d.getTime())) * 1000n);
  }
  /**
   * `YYYY-MM-DDTHH:MM:SS[.f+]Z` (digits past the sixth are cut off), the form the network API shows (it writes six digits), or an
   * RFC 3339 offset in place of `Z` (`2026-12-16T10:00:00+02:00`): the instant is normalised to
   * UTC (OliviaDB/oliviadb#341). Offsets run from `-23:59` to `+23:59`. `t` and `z` in lower case are
   * accepted as RFC 3339 section 5.6 allows; `toString` always writes the upper-case form.
   */
  static parse(s: string): Instant {
    const m = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/.exec(s);
    if (!m || +m[2] > 23 || +m[3] > 59 || +m[4] > 59 || +(m[7] ?? 0) > 23 || +(m[8] ?? 0) > 59)
      throw new DecodeError(`timestamp ${JSON.stringify(s)}`);
    const day = BigInt(PlainDate.parse(m[1]).days);
    const offset = (m[6] === "-" ? -1 : 1) * (+(m[7] ?? 0) * 3600 + +(m[8] ?? 0) * 60);
    const secs = day * 86400n + BigInt(+m[2] * 3600 + +m[3] * 60 + +m[4] - offset);
    return new Instant(secs * 1_000_000n + BigInt((m[5] ?? "").slice(0, 6).padEnd(6, "0")));
  }
  /** Return `true` when `o` represents the exact same UTC microsecond instant. */
  equals(o: Instant): boolean {
    return this.micros === o.micros;
  }
  /** Format as canonical UTC RFC 3339 timestamp with 6 fractional digits (`YYYY-MM-DDTHH:MM:SS.ffffffZ`). */
  toString(): string {
    let s = this.micros / 1_000_000n;
    let us = this.micros % 1_000_000n;
    if (us < 0n) {
      us += 1_000_000n;
      s -= 1n;
    }
    let days = s / 86400n;
    let rem = s % 86400n;
    if (rem < 0n) {
      rem += 86400n;
      days -= 1n;
    }
    const r = Number(rem);
    const t = `${pad(Math.floor(r / 3600), 2)}:${pad(Math.floor(r / 60) % 60, 2)}:${pad(r % 60, 2)}`;
    return `${PlainDate.fromEpochDays(Number(days)).toString()}T${t}.${us.toString().padStart(6, "0")}Z`;
  }
  /** Serialize as canonical UTC RFC 3339 text for `JSON.stringify`. */
  toJSON(): string {
    return this.toString();
  }
}

/** A reference field (`ref T`): the target's levels below where the reference starts, as the
 *  network API shows them (`""`: none). */
// `K` defaults to `any` so a `new Ref<Merchant>("M1")` (a where value, a model a program builds)
// fits a field typed `Ref<Merchant, MerchantKey>`; `key()` of such a reference throws.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class Ref<T, K = any> {
  /** Encoded slash-separated key levels of the referenced target (`""` when empty). */
  readonly text: string;
  /** Phantom type brand carrying the referenced target model type `T`. */
  declare readonly target?: T;
  private readonly keyOf?: (r: never) => K;
  constructor(text: string, keyOf?: (r: Ref<T, K>) => K) {
    this.text = text;
    this.keyOf = keyOf;
  }
  /** The reference to the node a typed path names: the key part of each of its levels, as the
   *  server writes them (`Customer.key(id)` gives the key of that customer). Percent-encoding
   *  is the path's, so a key with `,` or `/` in it needs no encoding by the caller and the
   *  reference equals the one read back (OliviaDB/oliviadb#344). Its `key()` is that path. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static to<P extends NodePath<any>>(target: P): Ref<P extends NodePath<infer M> ? M : never, P> {
    const levels = target.path.text.split("/");
    return new Ref<P extends NodePath<infer M> ? M : never, P>(
      levels.filter((_, i) => i % 2 === 1).join("/"),
      () => target,
    );
  }
  /** The typed key of the target (`MerchantKey`, the typed path `Merchant.key("M1")`): what
   *  `db.get` takes, where the generated code has one (a type with no parent and no twins; the
   *  field is then a `Ref<Merchant, MerchantKey>`). Elsewhere, and for a reference built from
   *  bare text, it throws: use `keyParts` (OliviaDB/oliviadb#344). */
  key(): K {
    if (this.keyOf === undefined) {
      throw new Error(
        `Ref(${JSON.stringify(this.text)}): no typed key (the target has a parent or twins, or the reference was built from text); use keyParts`,
      );
    }
    return (this.keyOf as (r: Ref<T, K>) => K)(this);
  }
  /** The key parts of the target in order across the levels, decoded (the text holds them percent-encoded, a level's parts joined by `,`):
   *  `Ref.to(Customer.key("S 1")).keyParts` is `["S 1"]`, to compare with the target's own key without
   *  decoding by hand. An empty reference has none (OliviaDB/oliviadb#344). */
  get keyParts(): string[] {
    return this.text === "" ? [] : this.text.split(/[/,]/).map(decodeURIComponent);
  }
  /** @deprecated No reference is `null` (or absent) on an optional field and a required reference
   *  is never `""` (the server refuses it); an empty text is still read and still reports true.
   *  Test the field for `null` instead. */
  isNone(): boolean {
    return this.text === "";
  }
  /** Whether both name the same node. */
  equals(other: Ref<T, unknown>): boolean {
    return this.text === other.text;
  }
  /** Serialize this reference to its wire key text string. */
  toJSON(): string {
    return this.text;
  }
}

function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** A value as the network API's JSON writes it. */
export function toJson(v: unknown): unknown {
  if (v instanceof Decimal || v instanceof PlainDate || v instanceof Instant) return v.toString();
  if (v instanceof Ref) return v.text;
  if (v instanceof Uint8Array) return hex(v);
  if (typeof v === "bigint") return (v < 0n ? -v : v) < 1n << 53n ? Number(v) : v.toString();
  return v;
}

/**
 * A `JSON.stringify` replacer for models: `bigint` fields (`int64`, `uint32`, `uint64`, and a
 * `Written.version`) as the HTTP API writes them (a number up to 2^53, above it a string), bytes
 * as hex and references as their key text. `Decimal`, `PlainDate` and `Instant` have `toJSON`
 * already. `res.json(model)` of Express does not take a replacer: use `stringify(model)`.
 */
export function jsonReplacer(_key: string, v: unknown): unknown {
  return typeof v === "bigint" || v instanceof Uint8Array || v instanceof Ref ? toJson(v) : v;
}

/** `JSON.stringify` of a model (or a page of them) with {@link jsonReplacer}. */
export function stringify(v: unknown, space?: string | number): string {
  return JSON.stringify(v, jsonReplacer, space);
}

/** A key part's text in a path (before percent-encoding). */
export function keyText(v: unknown): string {
  const j = toJson(v);
  return typeof j === "string" ? j : JSON.stringify(j);
}

/** How a field's JSON value becomes the model's value (`undefined`: not of the type). */
export interface Conv<T> {
  from(v: unknown): T | undefined;
}

declare const FIELD_MODEL: unique symbol;

/**
 * A field of the model `M`, of the value type `T`, that has an order: a listing's `min` and `max`
 * take it (`db.min(Note.all(), NoteFields.amount)`). The generated code has one per field the
 * profile shows as stored (`NoteFields`); a masked or hidden field has none, and nor has a field
 * without an order (boolean, enum, bytes, reference): native-protocol.md 4.7. Integer and decimal
 * fields are `SumField`s, which also have `sum`.
 */
export class OrdField<M, T> {
  declare readonly [FIELD_MODEL]: M;
  /** Schema field name sent in aggregate requests. */
  readonly name: string;
  /** Value converter used to decode aggregate results for this field. */
  readonly conv: Conv<T>;
  constructor(name: string, conv: Conv<T>) {
    this.name = name;
    this.conv = conv;
  }
}

/** One group of `Db.groupBy`: each grouped key's value, the number of nodes and, with `sum`, their exact sum
 *  (`undefined` when no node of the group has a value). */
export interface Group<S = never> {
  readonly key: Readonly<Record<string, unknown>>;
  readonly count: bigint;
  readonly sum: S | undefined;
}

/** The key `year(field)` of `Db.groupBy`: the field's value cut to the first day of its year, as a date. */
export const year = (f: { readonly name: string }): string => `year(${f.name})`;
/** The key `month(field)` of `Db.groupBy`. */
export const month = (f: { readonly name: string }): string => `month(${f.name})`;
/** The key `day(field)` of `Db.groupBy`. */
export const day = (f: { readonly name: string }): string => `day(${f.name})`;

/** An integer or decimal field: `min`, `max` and an exact `sum` (`S`: `bigint` or `Decimal`). */
export class SumField<M, T, S> extends OrdField<M, T> {
  /** Numeric kind of this summable field (`"int"` or `"dec"`). */
  readonly kind: "int" | "dec";
  /** Phantom type brand carrying the exact sum result type `S`. */
  declare readonly sumType: S;
  constructor(name: string, conv: Conv<T>, kind: "int" | "dec") {
    super(name, conv);
    this.kind = kind;
  }
}

const intOf = (v: unknown): bigint | undefined => {
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  return undefined;
};

function tryParse<T>(f: (s: string) => T): Conv<T> {
  return {
    from: (v) => {
      if (typeof v === "number") v = String(v);
      if (typeof v !== "string") return undefined;
      try {
        return f(v);
      } catch {
        return undefined;
      }
    },
  };
}

/** The conversions generated tables name, one per schema type. */
export const V = {
  str: { from: (v: unknown) => (typeof v === "string" ? v : undefined) } as Conv<string>,
  /** `int8..int32`, `uint8..uint16`. */
  int: {
    from: (v: unknown) => {
      const b = intOf(v);
      return b === undefined ? undefined : Number(b);
    },
  } as Conv<number>,
  /** `int64`, `uint32`, `uint64`. */
  big: { from: intOf } as Conv<bigint>,
  float: { from: (v: unknown) => (typeof v === "number" ? v : undefined) } as Conv<number>,
  bool: { from: (v: unknown) => (typeof v === "boolean" ? v : undefined) } as Conv<boolean>,
  dec: tryParse((s) => Decimal.parse(s)),
  date: tryParse((s) => PlainDate.parse(s)),
  ts: tryParse((s) => Instant.parse(s)),
  bytes: {
    from: (v: unknown) =>
      typeof v === "string" && /^(?:[0-9a-fA-F]{2})*$/.test(v)
        ? Uint8Array.from(v.match(/../g) ?? [], (h) => parseInt(h, 16))
        : undefined,
  } as Conv<Uint8Array>,
  ref<T, K = unknown>(keyOf?: (r: Ref<T, K>) => K): Conv<Ref<T, K>> {
    return { from: (v) => (typeof v === "string" ? new Ref<T, K>(v, keyOf) : undefined) };
  },
  oneOf<T extends string>(members: readonly T[]): Conv<T> {
    return {
      from: (v) => (typeof v === "string" && (members as readonly string[]).includes(v) ? (v as T) : undefined),
    };
  },
};

// ---- the tables of generated code ----

/** A field of a model (by the language's name in the table that holds it). */
export interface FieldDef {
  /** The schema's name. */
  readonly name: string;
  readonly conv: Conv<unknown>;
  /** Every read shows it. */
  readonly required: boolean;
  /** The schema declares it `optional`: no value is `null` (`spec/schema.md` 3). */
  readonly optional?: boolean;
  /** A discriminator: its cases' fields by member. */
  readonly cases?: Readonly<Record<string, Readonly<Record<string, FieldDef>>>>;
  /** The type's constraint as a type descriptor writes it (`string(40)`, `decimal(18,2)`, `int32`,
   *  `uint8`, `bytes(4)`): `encodeFields` refuses a value that breaks it, as the server would
   *  ({@link checkLimit}). Absent: no limit of this kind. */
  readonly limit?: string;
}

/** A node type as generated code describes it. */
export interface ModelType<M> {
  /** The type path (`Customer/Account`). */
  readonly type: string;
  /** The layout id (`sha256:...`) of the type in the schema the code was generated from. */
  readonly layout: string;
  /** The model's fields as [number, name, type text]: how a node written with another layout
   *  of the type is read (`adapt`). */
  readonly numbered: ReadonlyArray<readonly [number, string, string]>;
  readonly key: Readonly<Record<string, FieldDef>>;
  readonly twin: boolean;
  /** The fields a read shows (masked ones as strings). */
  readonly fields: Readonly<Record<string, FieldDef>>;
  /** Child listings a tree read fills: property -> the child type's name and model. */
  readonly children: Readonly<Record<string, readonly [string, () => ModelType<unknown>]>>;
  /** Every field of the type as declared: what patches and new nodes are written with. */
  readonly decl: Readonly<Record<string, FieldDef>>;
  /** Fields of the model that a write may send back (not masked). */
  readonly writable: readonly string[];
  /** The last key part is `auto per_parent`: a new node does not give it and the insert goes to
   *  `.../+`, where the server assigns it (the answer's path has it). */
  readonly autoKey?: boolean;
  /** Phantom: the model's type. */
  readonly model?: M;
}

/** `as_of` as text: a version, or a `Date` as RFC 3339 (OliviaDB/oliviadb#325, #561). */
function asOfText(x: Version | Date): string {
  if (x instanceof Date) {
    if (Number.isNaN(x.getTime())) throw new RangeError("asOf: an invalid Date");
    return x.toISOString();
  }
  return asVersion(x).toString();
}

const typeName = (tpath: string) => tpath.slice(tpath.lastIndexOf("/") + 1);

function nodeName(v: Json): string {
  return typeof v.type === "string" ? v.type : "?";
}

function readField(v: Json, where: Json, def: FieldDef, required: boolean): unknown {
  const x = where[def.name];
  // An optional field without a value: `null`, not a missing answer.
  if (x === null && def.optional) return null;
  if (x === undefined || x === null) {
    if (required)
      throw new DecodeError(
        `${nodeName(v)}.${def.name}: the answer has no field ${def.name} (a profile that does not show it: generate the code with that profile)`,
      );
    return undefined;
  }
  const out = def.conv.from(x);
  if (out === undefined)
    throw new DecodeError(
      `${nodeName(v)}.${def.name}: ${JSON.stringify(x)} is not of the field's type (a masked value: generate the code with the caller's profile)`,
    );
  return out;
}

function readFields(
  v: Json,
  defs: Readonly<Record<string, FieldDef>>,
  out: Record<string, unknown>,
  all: boolean,
): void {
  const fields = (v.fields ?? {}) as Json;
  for (const [prop, def] of Object.entries(defs)) {
    if (def.cases) {
      const member = readField(v, fields, def, def.required && all) as string | undefined;
      if (member === undefined) continue;
      const fs = def.cases[member];
      if (!fs) throw new DecodeError(`${nodeName(v)}.${def.name}: ${member} is no member`);
      const c: Record<string, unknown> = { [prop]: member };
      readFields(v, fs, c, all);
      out[prop] = c;
    } else {
      const x = readField(v, fields, def, def.required && all);
      if (x !== undefined) out[prop] = x;
    }
  }
}

/** A writer layout's fields: [number, name, type text] each. */
export type LayoutFields = ReadonlyArray<readonly [number, string, string]>;

/** Where the fields of writer layouts come from: `undefined` when not asked for yet (decoding
 *  then stops with `NeedLayout`, the caller fetches it and decodes again), `null` when the
 *  connection does not know the layout. */
export interface Layouts {
  fields(id: string): LayoutFields | null | undefined;
}

/** Decoding needs the fields of a writer layout not fetched yet. */
export class NeedLayout extends Error {
  /** Layout fingerprint (`sha256:...`) whose field definitions must be fetched before decoding. */
  readonly id: string;
  constructor(id: string) {
    super(`the fields of layout ${id} are needed`);
    this.name = "NeedLayout";
    this.id = id;
  }
}

/** The value a field has in a version written before the field existed (`spec/schema.md` 4.5),
 *  by its type as descriptors write it, in the network API's JSON form: an empty string, zero,
 *  false, the first member of an enum, 1970-01-01 for a date and 1970-01-01T00:00:00Z for a
 *  timestamp, bytes of zeros, an empty reference. */
export function defaultOf(ty: string): unknown {
  const inner = (p: string) => (ty.startsWith(p) && ty.endsWith(")") ? ty.slice(p.length, -1) : undefined);
  if (ty.startsWith("string(") || ty === "text") return "";
  const b = inner("bytes(");
  if (b !== undefined) return "00".repeat(Number(b.trim()) || 0);
  const d = inner("decimal(");
  if (d !== undefined) {
    const scale = Number((d.split(",")[1] ?? "0").trim()) || 0;
    return scale === 0 ? "0" : `0.${"0".repeat(scale)}`;
  }
  if (ty.startsWith("int") || ty.startsWith("uint")) return 0;
  if (ty === "date") return "1970-01-01";
  if (ty === "timestamp") return "1970-01-01T00:00:00.000000Z";
  if (ty === "bool") return false;
  if (ty === "float64") return 0;
  try {
    const v = JSON.parse(ty) as Json;
    if (Array.isArray(v.enum)) return ((v.enum as Json[])[0] ?? {}).name ?? "";
  } catch {
    // not JSON: a reference or an unknown type, read as text
  }
  return "";
}

/** `string(n)` or `string(n chars)` to `string(m chars)` of the same collation, m at least n: the widening of
 *  `spec/schema.md` 4.17, which reads either way (`spec/sdk-dsl.md` 1). */
function widensToChars(from: string, to: string): boolean {
  const type = /^string\((\d+)( chars)?(,.*)?\)$/;
  const a = type.exec(from);
  const b = type.exec(to);
  return !!a && !!b && b[2] !== undefined && a[3] === b[3] && Number(b[1]) >= Number(a[1]);
}

/** Whether a value written as type `written` reads as type `model` under the same field number:
 *  the same type, an enum one of the two widens (every member of the narrower, name and stored
 *  value, is in the wider: the model's widens the written one when new code reads an older node,
 *  the written one widens the model's when code a version behind reads a newer node), or a
 *  reference (its value is the target's path either way). A node of the second kind is read only
 *  if it holds none of the members the model lacks (`adapt`). */
export function compatible(written: string, model: string): boolean {
  if (written === model || widensToChars(written, model) || widensToChars(model, written)) return true;
  let w: Json, m: Json;
  try {
    w = JSON.parse(written) as Json;
    m = JSON.parse(model) as Json;
  } catch {
    return false;
  }
  if (Array.isArray(w.enum) && Array.isArray(m.enum)) {
    const within = (x: Json[], y: Json[]) => x.every((a) => y.some((b) => a.name === b.name && a.value === b.value));
    return within(w.enum as Json[], m.enum as Json[]) || within(m.enum as Json[], w.enum as Json[]);
  }
  return w.ref !== undefined && m.ref !== undefined;
}

function enumMembers(ty: string): string[] | undefined {
  try {
    const m = JSON.parse(ty) as Json;
    return Array.isArray(m.enum) ? (m.enum as Json[]).map((x) => String(x.name)) : undefined;
  } catch {
    return undefined;
  }
}

/** The node as the model's layout shows it (`spec/sdk-dsl.md` 1): as it is when written with that
 *  layout; else its fields read by field number from the writer layout's fields: a field the
 *  writer's layout lacks gets the value the server showed for it or its declared default, a field
 *  the model lacks is left out, a field under another name is renamed. A field whose written type
 *  conflicts with the model's is a SchemaMismatchError naming it and both types. */
export function adapt(mt: ModelType<unknown>, v: Json, layouts?: Layouts): Json {
  const got = String(v.layout);
  if (got === mt.layout) return v;
  const written = layouts?.fields(got);
  if (written === undefined && layouts) throw new NeedLayout(got);
  if (!written)
    throw new SchemaMismatchError(
      `${mt.type}: the node was written with layout ${got}, whose fields the connection does not know (the generated code has ${mt.layout})`,
    );
  // A schema may be numbered in two places (spec/sdk-dsl.md 1): a name of the model under another
  // number is read by number only when the server has had the model's layout.
  for (const [no, name] of mt.numbered) {
    const there = written.find((x) => x[1] === name && x[0] !== no);
    if (!there) continue;
    const own = layouts?.fields(mt.layout);
    if (own === undefined && layouts) throw new NeedLayout(mt.layout);
    if (!own)
      throw new SchemaMismatchError(
        `${mt.type}.${name}: field ${no} in the generated code and field ${there[0]} in layout ${got} of the server, which does not have the generated code's layout ${mt.layout}: the numbers were given in two places; generate the code from the schema and its lock file`,
      );
    break;
  }
  const had = (v.fields ?? {}) as Json;
  const out: Json = {};
  for (const [no, name, ty] of mt.numbered) {
    const w = written.find((x) => x[0] === no);
    if (w) {
      if (!compatible(w[2], ty))
        throw new SchemaMismatchError(
          `${mt.type}.${name} (field ${no}): the node was written with layout ${got}, where the field is ${w[2]}; the generated code has ${ty}`,
        );
      if (had[w[1]] !== undefined) {
        // The written enum widens the model's (the code is a version behind): a member the code
        // lacks is refused, not guessed (spec/sdk-dsl.md 1).
        const me = enumMembers(ty);
        if (me && typeof had[w[1]] === "string" && !me.includes(had[w[1]] as string))
          throw new SchemaMismatchError(
            `${mt.type}.${name} (field ${no}): the node, written with layout ${got}, holds the enum member ${String(had[w[1]])}, which the generated code (layout ${mt.layout}) does not have; regenerate it`,
          );
        out[name] = had[w[1]];
      }
    } else {
      const optional = Object.values(mt.decl).some((d) => d.name === name && d.optional);
      out[name] = had[name] !== undefined ? had[name] : optional ? null : defaultOf(ty);
    }
  }
  return { ...v, fields: out, layout: mt.layout };
}

/** The model of a node in the network API's node form: checked to be of the type, and read by
 *  the layout the generated code knows (a node of another layout through `adapt`). */
export function decode<M>(mt: ModelType<M>, node: Json, layouts?: Layouts): M {
  const got = nodeName(node);
  if (got !== typeName(mt.type)) throw new DecodeError(`a ${got} node where the generated code reads ${mt.type}`);
  let v: Json;
  try {
    v = adapt(mt, node, layouts);
  } catch (e) {
    // A listing that fails says which node (OliviaDB/oliviadb#85).
    if (e instanceof SchemaMismatchError && typeof node.path === "string") {
      throw new SchemaMismatchError(`node ${node.path}: ${e.message}`);
    }
    throw e;
  }
  const out: Record<string, unknown> = {};
  const key = (v.key ?? {}) as Json;
  for (const [prop, def] of Object.entries(mt.key)) {
    if (!(def.name in key)) throw new DecodeError(`${got}.${def.name}: the answer has no key part ${def.name}`);
    out[prop] = readField(v, key, def, true);
  }
  if (mt.twin && typeof key["~"] === "string") out.ordinal = key["~"];
  // The node's path as the server named it: `X.node(model)` makes the typed path from it.
  if (typeof v.path === "string") out.path = v.path;
  readFields(v, mt.fields, out, true);
  const kids = v.children as Record<string, Json[]> | undefined;
  if (Object.keys(mt.children).length > 0) {
    // A tree read that cut a listing (`each`, or the 1000 nodes of a tree) names it in `next`: the lists
    // hold only what was read, so the tree is not complete (OliviaDB/oliviadb#266). `getCuts` gives the cut
    // listings and where each goes on.
    out.isTree =
      kids !== undefined && !(v.next !== null && typeof v.next === "object" && Object.keys(v.next).length > 0);
    // A node read leaves the child lists empty (docs/typed-clients.md, as the other clients); `isTree` tells
    // whether they were read.
    for (const [prop, [t, m]] of Object.entries(mt.children))
      out[prop] = (kids?.[t] ?? []).map((c) => decode(m(), c, layouts));
  }
  if (typeof v.path === "string") SERVER_PATHS.set(out, v.path);
  return out as M;
}

/** The path the server named, by the model object that `decode` made of it. A copy (`{ ...model, path }`)
 *  is another object and has none, so `requireServerPath` refuses a model whose `path` was changed after the
 *  read, at any level of the path (OliviaDB/oliviadb#557); a model that was not read from the server has none either. */
const SERVER_PATHS = new WeakMap<object, string>();

/** What a generated `X.node(model)` calls: the model's `path` is the one the server gave when it read the node. */
export function requireServerPath(model: { path?: string }, typeName: string): void {
  const read = SERVER_PATHS.get(model);
  if (read === undefined || read !== model.path) {
    throw new RequestRefusedError(
      `${String(model.path)}: not the path of the ${typeName} node this model was read as (the model was built, copied or its path changed after the read); read the node again instead of building the model`,
    );
  }
}

const LIMIT = /^(?:(string|bytes)\((\d+)( chars)?(?:,.*)?\)|decimal\((\d+),(\d+)\)|(u?)int(\d+))$/;

/** Refuses a value that breaks its type's constraint before it is sent: the UTF-8 bytes of a
 *  `string(n)`, the digits and fraction digits of a `decimal(p,s)`, the range of an integer, the
 *  length of `bytes(n)`. The server checks the same on every write (422 `invalid-request`); this
 *  throws the same {@link InvalidRequestError} (its problem's `field` is the field's name), inside a
 *  transaction before anything is sent. */
export function checkLimit(field: string, limit: string | undefined, value: unknown): void {
  if (limit === undefined || value === undefined || value === null) return;
  const m = LIMIT.exec(limit);
  if (!m) return;
  const [, kind, n1, chars, prec, scale, uns, bits] = m;
  let why: string | undefined;
  if (kind === "string" && typeof value === "string") {
    // a `chars` limit counts code points (the string's iterator), not UTF-16 units (`spec/schema.md` 4.17)
    const size = chars ? [...value].length : new TextEncoder().encode(value).length;
    if (size > Number(n1)) why = `${size} ${chars ? "characters" : "bytes of UTF-8"}, at most ${n1}`;
  } else if (kind === "bytes" && value instanceof Uint8Array) {
    if (value.length !== Number(n1)) why = `${value.length} bytes, bytes(${n1}) wants ${n1}`;
  } else if (
    prec !== undefined &&
    (typeof value === "string" || typeof value === "number" || value instanceof Decimal)
  ) {
    const text = String(value);
    const [ip = "", fp = ""] = text.replace(/^[+-]/, "").split(".");
    if (fp.length > Number(scale)) why = `"${text}" has more than ${scale} fraction digits`;
    else if ((ip + fp.padEnd(Number(scale), "0")).replace(/^0+/, "").length > Number(prec))
      why = `"${text}" has more than ${prec} digits`;
  } else if (bits !== undefined && (typeof value === "number" || typeof value === "bigint")) {
    const b = BigInt(bits);
    const lo = uns ? 0n : -(1n << (b - 1n));
    const hi = uns ? (1n << b) - 1n : (1n << (b - 1n)) - 1n;
    const v = typeof value === "bigint" ? value : Number.isInteger(value) ? BigInt(value) : undefined;
    if (v !== undefined && (v < lo || v > hi)) why = `${v} is outside ${lo}..=${hi}`;
  }
  if (why !== undefined)
    throw OliviaDbError.of(422, {
      type: "https://olivia-db.com/problems/invalid-request",
      title: "invalid request",
      status: 422,
      detail: `${field}: ${why}`,
      field,
      ...(kind === "string" ? { limit: Number(n1) } : {}),
      retryable: false,
    });
}

/** How `encodeFields` takes a property that is `undefined`: an insert leaves it out; a patch
 *  refuses it (it would be a silent no-op: write `null` to clear an optional field). */
export type OnUndefined = "skip" | "refuse";

/** Fields of an object of the language's names as the network API's `fields` (variant cases
 *  with their discriminator). `check: false` skips the types' constraints (a delta to add).
 *  A property the type does not declare is refused, never dropped (OliviaDB/oliviadb#350). */
export function encodeFields(
  defs: Readonly<Record<string, FieldDef>>,
  o: Record<string, unknown>,
  out: Json = {},
  check = true,
  onUndefined: OnUndefined = "skip",
): Json {
  const known = new Set<string>();
  encodeInto(defs, o, out, check, onUndefined, known);
  for (const prop of Object.keys(o)) {
    if (!known.has(prop))
      throw new RequestRefusedError(
        `${JSON.stringify(prop)} is not a field of this type (a misspelled name? it would have been dropped)`,
      );
  }
  return out;
}

function encodeInto(
  defs: Readonly<Record<string, FieldDef>>,
  o: Record<string, unknown>,
  out: Json,
  check: boolean,
  onUndefined: OnUndefined,
  known: Set<string>,
): void {
  for (const [prop, x] of Object.entries(o)) {
    const def = defs[prop];
    if (!def) continue;
    known.add(prop);
    if (x === undefined) {
      if (onUndefined === "refuse")
        throw new RequestRefusedError(
          `${def.name}: undefined is not a value; write null to clear an optional field, or leave the property out`,
        );
      continue;
    }
    if (x === null) {
      // `null` leaves an optional field absent (an insert) or clears it (an update).
      if (!def.optional) throw new Error(`${def.name}: the field is required; null is not a value of it`);
      out[def.name] = null;
      continue;
    }
    if (def.cases) {
      const c = x as Record<string, unknown>;
      const member = c[prop] as string;
      out[def.name] = member;
      // A variant's case fields sit on the same object: they are known to it.
      encodeInto(def.cases[member] ?? {}, c, out, check, onUndefined, known);
    } else {
      if (check) checkLimit(def.name, def.limit, x);
      out[def.name] = toJson(x);
    }
  }
}

// ---- paths ----

/** Percent-encoding of a path level or a query value (`spec/path-keys.md`). */
export function enc(s: string): string {
  let o = "";
  for (const c of new TextEncoder().encode(s)) {
    const ch = String.fromCharCode(c);
    if (/[A-Za-z0-9]/.test(ch) || "-._:".includes(ch)) o += ch;
    else o += `%${c.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return o;
}

/** A path of the network API, built level by level; key parts are percent-encoded and joined
 *  by `,`, a twin's ordinal follows `~` (`spec/path-keys.md`). */
export class Path {
  /** Percent-encoded canonical path string. */
  readonly text: string;
  private constructor(text: string) {
    this.text = text;
  }
  /** A path as the server names it (the `path` of a node read, or of a write's answer). */
  static fromText(text: string): Path {
    return new Path(text);
  }
  /** Start a path at the given top-level aggregate name. */
  static root(aggregate: string): Path {
    return new Path(enc(aggregate));
  }
  /** This path, when it names `typePath` (`Customer/Account`): a node of it, or with `node` false a
   *  listing. Levels alternate a type name and a key. Text read from a refusal (`existing`), a lookup
   *  hit or a request body must not become a typed path of another type (OliviaDB/oliviadb#343, #356):
   *  `RequestRefusedError`. */
  requireType(typePath: string, node: boolean): Path {
    const levels = this.text.split("/");
    const types = typePath.split("/");
    const names = levels.filter((_, i) => i % 2 === 0);
    if (names.join("/") !== typePath || levels.length !== types.length * 2 - (node ? 0 : 1))
      throw new RequestRefusedError(`${this.text}: not ${node ? "a node" : "a listing"} of ${typePath}`);
    return this;
  }
  /** A node's level: its key parts (each a value of the key part's type). */
  key(...parts: unknown[]): Path {
    const texts = parts.map((p) => keyText(p));
    // `Product/` is the listing of all products: the request is not sent.
    if (texts.includes("")) throw emptyKey(this.text);
    return this.level(texts.map((t) => enc(t)).join(","));
  }
  /** A twin by its ordinal, on the level just given (or alone for a type without a key). */
  ordinal(ord: string): Path {
    return new Path(`${this.text}~${enc(ord)}`);
  }
  /** A child type's level. */
  child(type: string): Path {
    return new Path(`${this.text}/${enc(type)}`);
  }
  /** A level given as its encoded text. */
  level(encoded: string): Path {
    return new Path(`${this.text}/${encoded}`);
  }
  /** Return the percent-encoded canonical path string. */
  toString(): string {
    return this.text;
  }
}

/** A level `%2A` is the key `"*"` as a literal, which no wildcard grant matches: the server accepts
 *  such a watch and nothing arrives (OliviaDB/oliviadb#311), so it is refused. A wildcard is a
 *  pattern: `Customer.any().accounts().any()`. */
export function refuseLiteralStar(ws: ReadonlyArray<{ path: Path }>): void {
  for (const w of ws)
    if (w.path.text.split("/").includes("%2A"))
      throw new RangeError(
        `watch ${w.path.text}: a level %2A is the key "*" as a literal, which matches nothing a wildcard would; name a wildcard with a pattern (Customer.any().accounts().any(); .any() below the root needs code generated by oliviadb codegen 0.5.4 or later)`,
      );
}

/** How a path names a twin: by its ordinal (stable) or as the n-th with that key now. */
export type Twin =
  | { ord: string }
  | {
      /** @deprecated since 0.7.1: it names another node after a concurrent insert or delete; use `ord`. */
      at: number;
    };

/** The stable identity of a twin (its ordinal), from a node read or from the answer of the insert
 *  that made it; generated code offers it as `Note.twinId(x)`. */
export function twinIdOf(
  x: { ordinal?: string } | { path?: string; resultsOmitted: boolean },
): { ord: string } | undefined {
  if ("resultsOmitted" in x) {
    const last = x.path?.split("/").pop() ?? "";
    const at = last.lastIndexOf("~");
    return at < 0 ? undefined : { ord: decodeURIComponent(last.slice(at + 1)) };
  }
  const { ordinal } = x;
  return ordinal === undefined ? undefined : { ord: ordinal };
}

/** The suffix a twin adds to its level. */
export function twinSuffix(t: Twin): string {
  return "ord" in t ? `~${enc(t.ord)}` : `@${t.at}`;
}

/** Where an insert puts a new twin among the twins with its key. */
export type Position = "last" | "first" | { before: string | { ord: string } } | { after: string | { ord: string } };

/** Capability brand symbol for `get` on generated path types. */
export const GET: unique symbol = Symbol("oliviadb.get");
/** Capability brand symbol for `tree` reads on generated path types. */
export const TREE: unique symbol = Symbol("oliviadb.tree");
/** Capability brand symbol for `list` on generated collection path types. */
export const LIST: unique symbol = Symbol("oliviadb.list");
/** Capability brand symbol for `insert` on generated collection path types. */
export const INSERT: unique symbol = Symbol("oliviadb.insert");
/** Capability brand symbol for `put` on generated collection path types. */
export const PUT: unique symbol = Symbol("oliviadb.put");
/** Capability brand symbol for `update` on generated path types. */
export const UPDATE: unique symbol = Symbol("oliviadb.update");
/** Capability brand symbol for `delete` on generated path types. */
export const DELETE: unique symbol = Symbol("oliviadb.delete");
/** Capability brand symbol for `watch` on generated path types. */
export const WATCH: unique symbol = Symbol("oliviadb.watch");

/** Refuses a path that does not name `type`: its levels alternate the type names of `type.type`
 *  (`Customer/Account`) and a key (a node: one key level for each type name; a collection: the
 *  last type name has none). A typed path promises it addresses that type, so a path read from
 *  a request body or any other text must not name another one (OliviaDB/oliviadb#343). */
export function checkPathType(path: Path, type: ModelType<unknown>, node: boolean): void {
  const types = type.type.split("/");
  const levels = path.text.split("/");
  const want = types.length * 2 - (node ? 0 : 1);
  const names = levels.filter((_, i) => i % 2 === 0).map((n) => decodeURIComponent(n));
  if (levels.length !== want || names.length !== types.length || names.some((n, i) => n !== types[i]))
    throw new RequestRefusedError(`${path.text}: not the path of a ${node ? "node" : "collection"} of ${type.type}`);
}

/** The path of a node a write names: not by position. A twin addressed `{ at: n }` (`@n` in the
 *  path) is whichever is the n-th when the write arrives, so two concurrent "delete the first
 *  note" delete two notes; an update or delete names the twin by its ordinal (`{ ord }`, stable),
 *  which a read gives (OliviaDB/oliviadb#352). A read may still address by position. */
export function stablePath(p: { path: Path }): Path {
  if (p.path.text.split("/").some((l) => l.includes("@")))
    throw new RequestRefusedError(
      `${p.path.text}: a write cannot address a twin by position (@n): it is whichever is n-th when the write arrives, and a concurrent insert or delete makes it another one. Read the twin and give its ordinal ({ ord: node.ordinal })`,
    );
  return p.path;
}

/** A path to one node of a type. The path must name that type (`RequestRefusedError` otherwise). */
export class NodePath<M> {
  /** Underlying canonical node path. */
  readonly path: Path;
  /** Generated model type descriptor for nodes at this path. */
  readonly type: ModelType<M>;
  constructor(path: Path, type: ModelType<M>) {
    checkPathType(path, type, true);
    this.path = path;
    this.type = type;
  }
  /** Return the canonical path string of this node. */
  toString(): string {
    return this.path.text;
  }
}

/** The nodes of one type under one parent (or an aggregate's roots); `N` is what an insert takes. */
export class CollPath<M, N> {
  /** Underlying canonical collection path. */
  readonly path: Path;
  /** Generated model type descriptor for nodes in this collection. */
  readonly type: ModelType<M>;
  /** Phantom type brand carrying the insert input type `N`. */
  declare readonly newNode?: N;
  /** The profile's limit for a listing (`list ... limit N`): what a listing without `limit` asks
   *  for, and the most `limit` may ask for. Undefined: the server's default. */
  get grantLimit(): number | undefined {
    return undefined;
  }
  constructor(path: Path, type: ModelType<M>) {
    checkPathType(path, type, false);
    this.path = path;
    this.type = type;
  }
  /** Return the canonical path string of this collection. */
  toString(): string {
    return this.path.text;
  }
}

/** A node path whose access profile grants `get`. */
export interface CanGet<M> extends NodePath<M> {
  readonly [GET]: true;
}
/** A node path whose access profile grants subtree reads (`tree: true`). */
export interface CanTree<M> extends CanGet<M> {
  readonly [TREE]: true;
}
/** A node path whose access profile grants `update`; `P` is the patch type under the profile. */
export interface CanUpdate<M, P> extends NodePath<M> {
  readonly [UPDATE]: P;
}
/** A node path whose access profile grants `delete`. */
export interface CanDelete<M> extends NodePath<M> {
  readonly [DELETE]: true;
}
/** A collection path whose access profile grants `list`. */
export interface CanList<M> extends CollPath<M, unknown> {
  readonly [LIST]: true;
}
/** Capability brand symbol for filtered listings (`where` conditions). */
const FILTER: unique symbol = Symbol("oliviadb.filter");
export { FILTER };
/** A listing the profile grants and shows at least one stored field of: `W` is the type of the
 *  `where` conditions (the fields the profile shows, each a value or a `Cmp`). */
export interface CanFilter<M, W> extends CanList<M> {
  readonly [FILTER]: W;
}
/** A collection path whose access profile grants `insert` of `N`. */
export interface CanInsert<M, N> extends CollPath<M, N> {
  readonly [INSERT]: true;
}
/** Generated where the profile grants both `insert` and `update` of every field a new node sets,
 *  and the type has a unique key: `put` is an update of a node that exists and an insert of one
 *  that does not. */
export interface CanPut<M, N> extends CollPath<M, N> {
  readonly [PUT]: true;
}

/** By type name: the name a change carries and how its node is read. */
export type WatchTypes = Readonly<Record<string, readonly [string, ModelType<unknown> | NodeRead]>>;

/** A generated read type of API 2. */
export interface NodeRead {
  fromWire(node: unknown): unknown;
}

/** A path whose changes the profile lets watch; `C` is the union of its changes' nodes
 *  (`{ type, node }`: the watched type and the types under it). */
export interface CanWatch<C> {
  readonly [WATCH]: C;
  readonly path: Path;
  /** The types a change may be of: by type name, the name the change carries and the model (or, for API 2,
   *  the read of the node). */
  watchTypes(): WatchTypes;
}

/** What a change did. */
export type Op = "insert" | "replace" | "delete";

/** One record of the change stream (`docs/network-api.md`, "Change stream"): the node before
 *  and after, each as its model. */
export interface Change<C> {
  /** The idempotency key: the same for the same change on every copy. */
  key: string;
  /** Where to resume after this record. */
  position: string;
  path: string;
  type: string;
  op: Op;
  /** What happened to the node, in the words of a write's result: `replace` is `"updated"`. */
  readonly outcome: NodeOutcome;
  /** The changed node's typed key, `key` a generated key class of API 2 (`sdk-dsl.md` 3.10). */
  nodeKey<K>(key: KeyClass<K>): K;
  version: bigint;
  before?: C;
  after?: C;
  /** The data subject was erased: no node can be shown (`before` and `after` are absent) and `op`
   *  is `"delete"`. A plain delete has `erased: false`. A server older than 0.5.4 does not say
   *  which node it was: `path` and `type` are then empty. */
  erased: boolean;
}

/** Options of a change stream. */
export interface WatchOptions {
  /** `now` (default), `start` or a position. */
  from?: string;
  signal?: AbortSignal;
  /** The most records held that have not been read (default 256). */
  buffer?: number;
  /** As `buffer` (the name of 0.6 over HTTP). */
  limit?: number;
  /** Over the native protocol, the client's bound against a server without credit. */
  highWaterMark?: number;
  /** Over HTTP, the wait after an empty answer (default 500). */
  pollMs?: number;
  /** Not used since 0.7: the start is the answer of the first read. */
  startedWaitMs?: number;
}

interface SourceOptions {
  signal: AbortSignal;
  started: boolean;
  buffer: number | undefined;
  highWaterMark: number | undefined;
  pollMs: number | undefined;
}

/** One connection's worth of a change stream. */
interface ChangeSource {
  readonly start: string | null;
  /** The next record; undefined at the end of the stream. */
  next(): Promise<Json | undefined>;
  close(): Promise<void>;
  /** After the stream ended with 401: whether it can be opened again with another token. */
  refused?(): Promise<boolean>;
}

/** Failures in a row, without a record, after which a change stream gives up. */
const RESUME_ATTEMPTS = 5;
const DEFAULT_POLL_MS = 500;

/** The stream over HTTP: a paged pull of `GET /v1/changes`, the next batch read only when the one
 *  before has been read. The server holds nothing for it. */
async function pullSource(conn: Conn, paths: string[], from: string, o: SourceOptions): Promise<ChangeSource> {
  const limit = Math.min(Math.max(1, Math.floor(o.buffer ?? 256)), 1000);
  let next = from;
  let pending: Json[] = [];
  let waits = false;
  const read = async (): Promise<void> => {
    const v = await conn.changes(paths, next, limit);
    if (!Array.isArray(v.changes) || typeof v.position !== "string")
      throw new DecodeError("a batch of changes without its changes and position");
    pending = v.changes as Json[];
    next = v.position;
  };
  o.signal.throwIfAborted();
  await read();
  const start = from === "now" ? next : from;
  return {
    start,
    next: async () => {
      for (;;) {
        o.signal.throwIfAborted();
        const r = pending.shift();
        if (r !== undefined) return r;
        if (waits) await sleep(o.pollMs ?? DEFAULT_POLL_MS, o.signal);
        o.signal.throwIfAborted();
        await read();
        waits = pending.length === 0;
      }
    },
    close: async () => {},
  };
}

/** A 410 of a change stream as `PositionExpired` with the position (a server older than 0.7 says
 *  only `gone`). */
function named(e: unknown, position: string | null): unknown {
  if (!(e instanceof GoneError) || e instanceof PositionExpired) return e;
  return new PositionExpired(e.status, {
    ...e.problem,
    reason: "position-expired",
    ...(position === null ? {} : { position }),
  });
}

/**
 * A change stream (spec sdk-dsl.md 8), opened by `Db.watchStream`, `watchStarted`, `changes` or
 * the version 2 handle's `changes`: an async iterator of changes that resumes by itself.
 *
 * @example
 * ```ts
 * import type { WatchStream } from "@olivia-db/client/dsl";
 *
 * async function follow<C>(stream: WatchStream<C>): Promise<void> {
 *   for await (const change of stream) {
 *     console.log(change.outcome, change.path, stream.position);
 *     break;
 *   }
 *   await stream.return();
 * }
 * ```
 */
export class WatchStream<C> implements AsyncGenerator<Change<C>, undefined> {
  /** The position the stream starts after; null until it is open, and when the server did not say. */
  start: string | null = null;
  /** The position after the last change read (before the first, the start). */
  position: string | null = null;
  #source: ChangeSource | undefined;
  #done = false;
  #failures = 0;
  /** Calls of `next` are served one after the other, as an async generator's. */
  #turn: Promise<unknown> = Promise.resolve();
  /** Aborted when the stream is closed, or with the caller's signal. */
  readonly #stop = new AbortController();
  readonly #open: (from: string, signal: AbortSignal, started: boolean) => Promise<ChangeSource>;
  readonly #decode: (record: Json) => Promise<Change<C>>;
  readonly #from: string;
  readonly #signal: AbortSignal | undefined;

  /** @internal */
  constructor(
    open: (from: string, signal: AbortSignal, started: boolean) => Promise<ChangeSource>,
    decode: (record: Json) => Promise<Change<C>>,
    from: string,
    signal: AbortSignal | undefined,
  ) {
    this.#open = open;
    this.#decode = decode;
    this.#from = from;
    this.#signal = signal;
    if (from !== "now" && from !== "start") this.position = from;
  }

  /** `true` once the server has confirmed the stream's starting position. */
  get startConfirmed(): boolean {
    return this.start !== null;
  }

  /** The stream itself (the member of 0.6's `watchStarted`). */
  get changes(): this {
    return this;
  }

  /** @internal Opens the stream unless it is open. */
  async open(started = false): Promise<void> {
    if (this.#source || this.#done) return;
    this.#signal?.throwIfAborted();
    if (this.#signal && !this.#listening) {
      this.#listening = true;
      this.#signal.addEventListener("abort", this.#abort, { once: true });
    }
    try {
      const src = await this.#open(this.position ?? this.#from, this.#stop.signal, started);
      if (this.#done) return await src.close();
      this.#source = src;
      this.start ??= src.start;
      this.position ??= src.start;
    } catch (e) {
      throw named(e, this.position);
    }
  }

  #listening = false;
  #abort = (): void => {
    // Wakes a read that waits for the server; the loop then rejects with the signal's reason.
    this.#stop.abort(this.#signal?.reason);
  };

  [Symbol.asyncIterator](): this {
    return this;
  }

  /** Read the next change record from the stream, reconnecting automatically on transient errors. */
  next(): Promise<IteratorResult<Change<C>, undefined>> {
    const r = this.#turn.then(() => this.#next());
    this.#turn = r.catch(() => {});
    return r;
  }

  async #next(): Promise<IteratorResult<Change<C>, undefined>> {
    while (!this.#done) {
      try {
        this.#signal?.throwIfAborted();
        await this.open();
        const record = await this.#source?.next();
        this.#signal?.throwIfAborted();
        if (record === undefined) break;
        const value = await this.#decode(record);
        this.position = value.position || this.position;
        this.#failures = 0;
        return { done: false, value };
      } catch (e) {
        if (this.#signal?.aborted) {
          await this.close();
          throw this.#signal.reason;
        }
        if (this.#done) break;
        await this.#cutOff(e);
      }
    }
    await this.close();
    return { done: true, value: undefined };
  }

  /** Returns when the stream is to be opened again from `position` (`stream-paused`, `busy`,
   *  `shutting-down` and a lost connection), else ends it with the error. */
  async #cutOff(e: unknown): Promise<void> {
    // A token that ran out under an open stream: once more with another one. `#source` is set only
    // when an opening succeeded, so a refused opening is raised.
    const renewed = e instanceof AuthenticationError && ((await this.#source?.refused?.()) ?? false);
    if (
      !(renewed || (e instanceof UnavailableError && (e.retryable || e instanceof ConnectionClosedError))) ||
      this.position === null ||
      this.#failures >= RESUME_ATTEMPTS
    ) {
      const why = named(e, this.position);
      await this.close();
      throw why;
    }
    // `stream-paused` names the position after the last record it sent, all of which have been read:
    // records the caller may not see are passed over.
    const at = e.problem.position;
    if (typeof at === "string") this.position = at;
    const source = this.#source;
    this.#source = undefined;
    await source?.close();
    this.#failures++;
    try {
      await sleep(50 * 2 ** this.#failures, this.#stop.signal);
    } catch (stopped) {
      if (this.#signal?.aborted) {
        await this.close();
        throw stopped;
      }
    }
  }

  /** Ends the stream; a `next` that waits then ends the iteration. */
  async close(): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#signal?.removeEventListener("abort", this.#abort);
    this.#stop.abort();
    const source = this.#source;
    this.#source = undefined;
    await source?.close();
  }

  /** Close the stream and terminate async iteration normally. */
  async return(): Promise<IteratorResult<Change<C>, undefined>> {
    await this.close();
    return { done: true, value: undefined };
  }

  /** Close the stream and rethrow `e` to abort async iteration. */
  async throw(e: unknown): Promise<IteratorResult<Change<C>, undefined>> {
    await this.close();
    throw e;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Alias for {@link WatchStream}.
 * @deprecated The name of 0.6 for what `watchStarted` returns.
 */
export type WatchStarted<C> = WatchStream<C>;

/** A batch of the change stream and the position after it. */
export interface Changes<C> {
  changes: Change<C>[];
  position: string;
}

/** A change record in the HTTP JSON form: each side decoded as a node of the record's type,
 *  key and layout (the layout of the version shown last). */
export function changeOf<C>(v: Json, types: WatchTypes, layouts?: Layouts): Change<C> {
  const erased = v.erased === true;
  const t = types[textOf(v.type)];
  // An erased record has no node to decode, and a server older than 0.5.4 names no type for it.
  if (!t && !erased)
    throw new DecodeError(`a change of type ${textOf(v.type)}, which the generated code does not know`);
  const side = (s: string): C | undefined => {
    const f = v[s];
    if (!t || !f || typeof f !== "object") return undefined;
    const node = { type: v.type, path: v.path, key: v.node_key, fields: f, layout: v.layout };
    const read = t[1];
    return { type: t[0], node: "fromWire" in read ? read.fromWire(node) : decode(read, node as Json, layouts) } as C;
  };
  const op = v.op;
  if (op !== "insert" && op !== "replace" && op !== "delete") throw new DecodeError(`change op ${String(op)}`);
  const c: Change<C> = {
    key: textOf(v.key),
    position: textOf(v.position),
    path: textOf(v.path),
    type: textOf(v.type),
    op,
    outcome: outcomeOf(op),
    nodeKey: <K>(k: KeyClass<K>): K => nodeKeyOf(k, textOf(v.path)),
    version: versionOf(v),
    erased,
  };
  const b = side("before");
  const a = side("after");
  if (b !== undefined) c.before = b;
  if (a !== undefined) c.after = a;
  return c;
}

/** What an update changes: fields set, numbers added (the network API's relative update). */
export interface PatchOf<S, A> {
  set?: S;
  add?: A;
}

// ---- the connection ----

/** What the typed layer needs of the native protocol client (`NativeClient`). */
export interface NativeConn {
  get(path: string, params?: Record<string, string>, o?: RequestOptions): Promise<RowsLike>;
  lookup(index: string, params?: Record<string, string>, o?: RequestOptions): Promise<RowsLike>;
  search(aggregate: string, body: Json, o?: RequestOptions): Promise<RowsLike>;
  changes(
    paths: string[],
    from: string,
    o?: { signal?: AbortSignal; highWaterMark?: number; buffer?: number },
  ): AsyncGenerator<{ toJson(): Json }>;
  /** After the server ended a stream of `changesStarted` with 401: whether it can be opened again. */
  streamRefused?(stream: object): Promise<boolean>;
  /** As `changes`, opened now: resolves when the server has fixed the stream's start. */
  changesStarted?(
    paths: string[],
    from: string,
    o?: { signal?: AbortSignal; highWaterMark?: number; buffer?: number },
  ): Promise<{
    start: string | null;
    startConfirmed: boolean;
    [Symbol.asyncIterator](): AsyncIterator<{ toJson(): Json }>;
    return(): Promise<unknown>;
  }>;
  /** The fields of a writer layout a descriptor of the connection described. */
  layoutFields?(id: string): LayoutFields | undefined;
  layoutGet?(id: string): Promise<[number, Json]>;
  txn(body: Json, o?: RequestOptions): Promise<[number, Json]>;
  /** The server's capabilities (`txnResult` asks after a refusal). */
  features(o?: RequestOptions): Promise<readonly string[]>;
  batchGet(body: Json, o?: RequestOptions): Promise<[number, Json]>;
  vectorSearch(index: string, body: Json, o?: RequestOptions): Promise<[number, Json]>;
  /** A `count=true` read of a listing or (`lookup`) an index: the JSON answer. */
  count(lookup: boolean, path: string, params: Record<string, string>, o?: RequestOptions): Promise<[number, Json]>;
  /** `key`: the idempotency key of the write (parameter `idempotency-key`); `txnId`: its transaction
   *  handle (parameter `txn-id`). */
  write(
    method: string,
    path: string,
    body: Json,
    o?: RequestOptions,
    key?: string,
    txnId?: string,
  ): Promise<[number, Json]>;
  outcome?(txnId: string, o?: RequestOptions): Promise<Outcome>;
}

interface NodeLike {
  readonly hit: string | undefined;
  readonly parent: string | undefined;
  readonly score: number | undefined;
  toJson(parent: string, defaults: boolean): Json;
}

/** The rows of a native answer (`Rows`). */
export interface RowsLike {
  /** A page's `after` for the next page, and the version read. */
  next?: string | undefined;
  version?: bigint | undefined;
  toJson(listing: boolean): Json;
  nodes(): NodeLike[];
  entries(): Iterable<{ node: NodeLike } | { path: string; hitPath: string }>;
}

function query(params: Record<string, string>): string {
  const q = Object.entries(params).map(([k, v]) => `${k}=${enc(v)}`);
  return q.length ? `?${q.join("&")}` : "";
}

function checked([st, v]: [number, Json]): Json {
  if (st >= 200 && st < 300) return v;
  throw OliviaDbError.of(st, v);
}

type Hit = { path: string; record: string; root: Json | undefined };

/** What the typed layer needs of an HTTP-shaped transport: `OliviaDbClient` over the network, or
 *  an in-process client such as `EmbeddedClient` of `@olivia-db/embedded`. A refusal rejects with
 *  an `OliviaDbError`. */
export interface HttpTransport {
  request<T = Json>(method: string, path: string, body?: object, o?: RequestOptions): Promise<T>;
  requestRead<T = Json>(path: string, body: object, o?: RequestOptions): Promise<T>;
  /** A write under an idempotency key (header `Idempotency-Key`); a transport without it refuses a keyed
   *  one-node write. */
  requestKeyed?: OliviaDbClient["requestKeyed"];
  /** A write under a transaction handle (header `OliviaDB-Txn-Id`); a transport without it refuses a
   *  one-node write with `txnId`. */
  requestHandled?: OliviaDbClient["requestHandled"];
  /** The event stream; a transport without one (in process) leaves it out and `watch` refuses. */
  changeStream?: OliviaDbClient["changeStream"];
}

function isTransport(c: OliviaDbClient | NativeConn | HttpTransport): c is HttpTransport {
  return c instanceof OliviaDbClient || (typeof (c as HttpTransport).request === "function" && !("get" in c));
}

/** The requests of the version 2 handle (`Db2` of `@olivia-db/client/v2`), over HTTP or the native protocol. */
export function v2Transport(c: OliviaDbClient | NativeConn | HttpTransport, o?: RequestOptions): V2Transport {
  const conn = new Conn(c, o);
  return {
    read: (path, asOf) => conn.read(Path.fromText(path), asOf === undefined ? {} : { as_of: asOf }, false),
    tree: (path, params) => conn.read(Path.fromText(path), params, false),
    list: (path, params) => conn.read(Path.fromText(path), params, true),
    total: (path, params) => conn.count(false, path, params),
    lookupPage: (index, params) => conn.lookupPage(index, params),
    txn: (body) => conn.txn(body),
    outcome: (txnId) => conn.outcome(txnId),
    features: () => conn.features(),
    find: (type, by, key, params) => conn.find(type, by, key, params),
    batchGet: (body) => conn.batchGet(body),
    lookup: (index, key) => conn.lookup(index, key),
    search: (aggregate, body) => conn.search(aggregate, body),
    vectorSearch: (index, body) => conn.vectorSearch(index, body),
  };
}

/**
 * Internal transport contract shared by {@link Db2} over HTTP, native, and embedded clients.
 * @internal
 */
export interface V2Transport {
  /** The server's capabilities (`txnResult` asks after a refusal). */
  features?(): Promise<unknown>;
  outcome?(txnId: string): Promise<Outcome>;
  read(path: string, asOf?: string): Promise<Json>;
  tree(path: string, params: Record<string, string>): Promise<Json>;
  list(path: string, params: Record<string, string>): Promise<Json>;
  /** A count or aggregate of a listing: a JSON answer on both transports. */
  total(path: string, params: Record<string, string>): Promise<Json>;
  lookupPage(
    index: string,
    params: Record<string, string>,
  ): Promise<{
    hits: Array<{ path: string; record: string; root: Json | undefined }>;
    next: string | undefined;
    version: bigint;
  }>;
  txn(body: Json): Promise<Json>;
  find(type: string, by: string[], key: string[], params: Record<string, string>): Promise<Json>;
  batchGet(body: Json): Promise<Json>;
  lookup(index: string, key: string): Promise<Array<{ path: string; record: string; root: Json | undefined }>>;
  search(aggregate: string, body: Json): Promise<Array<[Json, number]>>;
  vectorSearch(index: string, body: Json): Promise<Json>;
}

/** How often a transaction under an idempotency key is sent again after an unknown outcome. */
const KEYED_RESENDS = 3;

class Conn {
  private readonly http?: HttpTransport;
  private readonly native?: NativeConn;
  private readonly o?: RequestOptions;
  constructor(c: OliviaDbClient | NativeConn | HttpTransport, o?: RequestOptions) {
    this.o = o;
    if (isTransport(c)) this.http = c;
    else this.native = c;
  }

  /** The server's capabilities: `GET /v1/capabilities`, or the list of the handshake. */
  async features(): Promise<unknown> {
    if (this.http) return (await this.http.request("GET", "/v1/capabilities", undefined, this.o)).features;
    return this.native!.features(this.o);
  }

  /** A node, tree or listing as the network API's JSON (rows given in that form). */
  async read(path: Path, params: Record<string, string>, listing: boolean): Promise<Json> {
    if (this.http) return this.http.request("GET", `/v1/aggregates/${path.text}${query(params)}`, undefined, this.o);
    return (await this.native!.get(path.text, params, this.o)).toJson(listing);
  }

  /** A write of one node. Under an idempotency key (header `Idempotency-Key`, native parameter
   *  `idempotency-key`) it is sent again after an unknown outcome, as a keyed transaction is. */
  async outcome(txnId: string): Promise<Outcome> {
    const t = (this.http ?? this.native) as { outcome?: (id: string, o?: RequestOptions) => Promise<Outcome> };
    if (!t.outcome) throw new RequestRefusedError("outcome: this transport has no transaction handles");
    return t.outcome(txnId, this.o);
  }

  async write(method: string, path: Path, body: Json, key?: string, txnId?: string): Promise<Json> {
    const route = `/v1/aggregates/${path.text}`;
    if (key === undefined && txnId !== undefined) {
      if (!this.http) return checked(await this.native!.write(method, path.text, body, this.o, undefined, txnId));
      if (!this.http.requestHandled)
        throw new RequestRefusedError("txnId: this transport cannot send the OliviaDB-Txn-Id header");
      return this.http.requestHandled(method, route, body, txnId, this.o);
    }
    if (key === undefined) {
      if (this.http) return this.http.request(method, route, body, this.o);
      return checked(await this.native!.write(method, path.text, body, this.o));
    }
    checkKey(key);
    const { http, native } = this;
    if (http) {
      if (!/^[\x20-\x7e]*$/.test(key))
        throw new RequestRefusedError("idempotencyKey: printable ASCII over HTTP (it is sent as a header)");
      if (!http.requestKeyed)
        throw new RequestRefusedError("idempotencyKey: this transport cannot send the Idempotency-Key header");
      return this.resending(() => http.requestKeyed!(method, route, body, key, this.o));
    }
    return this.resending(async () => checked(await native!.write(method, path.text, body, this.o, key)));
  }

  async batchGet(body: Json): Promise<Json> {
    if (this.http) return this.http.requestRead("/v1/aggregates:batchGet", body, this.o);
    return checked(await this.native!.batchGet(body, this.o));
  }

  async vectorSearch(index: string, body: Json): Promise<Json> {
    if (this.http) return this.http.requestRead(`/v1/vector-search/${enc(index)}`, body, this.o);
    return checked(await this.native!.vectorSearch(index, body, this.o));
  }

  /** `POST /v1/txn`. A transaction under an idempotency key whose outcome is unknown (504, or no answer after
   *  sending) is sent again under the key, three times at most: the server answers the stored result or applies
   *  it once. A later copy that could not be sent or was not done leaves the outcome of the first unknown
   *  (OliviaDB/oliviadb#322, #659). */
  async txn(body: Json): Promise<Json> {
    if (typeof body.idempotency_key !== "string") return this.txnOnce(body);
    return this.resending(() => this.txnOnce(body));
  }

  /** A request under an idempotency key, sent again while its outcome is unknown. */
  private async resending(once: () => Promise<Json>): Promise<Json> {
    let unknown: OutcomeUnknownError | undefined;
    let lastRefusal: OliviaDbError | undefined;
    const giveUp = (): never => {
      if (lastRefusal !== undefined && unknown !== undefined) {
        const detail = `${String(unknown.problem.detail)}; then ${String(lastRefusal.problem.detail)}`;
        throw new OutcomeUnknownError(
          504,
          { ...unknown.problem, type: "outcome-unknown", detail, retryable: false },
          { cause: unknown },
        );
      }
      throw unknown!;
    };
    for (let sent = 0; ; sent++) {
      try {
        return await once();
      } catch (e) {
        if (e instanceof OutcomeUnknownError) {
          unknown = e;
          lastRefusal = undefined;
        } else if (unknown !== undefined && e instanceof AuthenticationError) {
          lastRefusal = e;
          giveUp();
        } else if (
          unknown !== undefined &&
          (e instanceof UnavailableError || (e instanceof OliviaDbError && e.retryable))
        ) {
          lastRefusal = e;
        } else {
          throw e;
        }
        if (sent === KEYED_RESENDS || this.o?.signal?.aborted) giveUp();
      }
      await new Promise((done) => setTimeout(done, 100 << sent));
    }
  }

  private async txnOnce(body: Json): Promise<Json> {
    if (this.http) return this.http.request("POST", "/v1/txn", body, this.o);
    return checked(await this.native!.txn(body, this.o));
  }

  /** `GET /v1/find/{type}` as JSON (OliviaDB/oliviadb#565). */
  async find(type: string, by: string[], key: string[], params: Record<string, string>): Promise<Json> {
    if (this.http) {
      const q = { ...params, by: by.join(","), key: key.map(encodeURIComponent).join(",") };
      const qs = Object.entries(q)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join("&");
      const path = type.split("/").map(encodeURIComponent).join("/");
      return this.http.request("GET", `/v1/find/${path}?${qs}`, undefined, this.o);
    }
    const n = this.native as unknown as {
      find?: (t: string, b: string[], k: string[], p: Record<string, string>) => Promise<[number, Json]>;
    };
    if (!n.find) throw new Error("find: this connection has no find");
    return checked(await n.find(type, by, key, params));
  }

  /** A writer layout's fields: `GET /v1/layouts/{id}` over HTTP, the connection's descriptors
   *  over the native protocol; null when neither knows it. */
  async layoutFields(id: string): Promise<LayoutFields | null> {
    const fields = (v: { fields?: Json[] }) =>
      (v.fields ?? []).map((f) => [Number(f.number), textOf(f.name), textOf(f.type)] as const);
    if (this.native) {
      // A layout no descriptor of the connection has described is asked for (`LAYOUT_GET`).
      const known = this.native.layoutFields?.(id);
      if (known || !this.native.layoutGet) return known ?? null;
      const [status, v] = await this.native.layoutGet(id);
      return status === 404 ? null : fields(checked([status, v]));
    }
    try {
      return fields(await this.http!.request<{ fields?: Json[] }>("GET", `/v1/layouts/${enc(id)}`));
    } catch (e) {
      if (e instanceof OliviaDbError && e.status === 404) return null;
      throw e;
    }
  }

  async changes(paths: string[], from: string, limit?: number): Promise<Json> {
    if (!this.http)
      throw new Error(
        "a batch of the change stream is an HTTP request; over the native protocol use changes() or watchStream()",
      );
    const q = [...paths.map((p) => `path=${enc(p)}`), `from=${enc(from)}`];
    if (limit !== undefined) q.push(`limit=${limit}`);
    return this.http.request("GET", `/v1/changes?${q.join("&")}`, undefined, this.o);
  }

  /** The source of one change stream: the native protocol's stream, or over HTTP a paged pull. */
  async changeSource(paths: string[], from: string, o: SourceOptions): Promise<ChangeSource> {
    const n = this.native;
    if (!n) return pullSource(this, paths, from, o);
    const native = { signal: o.signal, highWaterMark: o.highWaterMark, buffer: o.buffer };
    let records: AsyncIterator<{ toJson(): Json }>;
    let close: () => Promise<unknown>;
    let start: string | null = null;
    let refused: (() => Promise<boolean>) | undefined;
    if (n.changesStarted) {
      const st = await n.changesStarted(paths, from, native);
      records = st[Symbol.asyncIterator]();
      close = () => st.return();
      start = st.start;
      if (n.streamRefused) refused = () => n.streamRefused!(st);
    } else {
      if (o.started)
        throw new Error("this native connection cannot say where a change stream starts (no changesStarted)");
      const g = n.changes(paths, from, native);
      records = g;
      close = () => g.return(undefined);
    }
    return {
      start,
      refused,
      next: async () => {
        const r = await records.next();
        return r.done ? undefined : r.value.toJson();
      },
      close: async () => void (await close()),
    };
  }

  get isNative(): boolean {
    return this.native !== undefined;
  }

  /** The JSON answer of a `count=true` read of a listing, or (`lookup`) of an index. */
  async count(lookup: boolean, path: string, params: Record<string, string>): Promise<Json> {
    const q = { ...params, count: "true" };
    if (this.http) {
      const head = lookup ? `/v1/lookup/${enc(path)}` : `/v1/aggregates/${path}`;
      return this.http.request("GET", `${head}${query(q)}`, undefined, this.o);
    }
    return checked(await this.native!.count(lookup, path, q, this.o));
  }

  /** A page of an index range: the hits, the `next` cursor and the version. */
  async lookupPage(
    index: string,
    params: Record<string, string>,
  ): Promise<{ hits: Hit[]; next: string | undefined; version: bigint }> {
    if (this.http) {
      const v = await this.http.request<Json>("GET", `/v1/lookup/${enc(index)}${query(params)}`, undefined, this.o);
      const hits = ((v.results ?? []) as Json[]).map((h) => ({
        path: textOf(h.path),
        record: textOf(h.record),
        root: h.root && typeof h.root === "object" ? (h.root as Json) : undefined,
      }));
      return { hits, next: typeof v.next === "string" ? v.next : undefined, version: versionOf(v) };
    }
    const rows = await this.native!.lookup(index, params, this.o);
    return { hits: lookupHits(rows), next: rows.next, version: rows.version ?? 0n };
  }

  /**
   * Every hit of the key: the server answers a page (100 hits by default) and a `next` cursor, which is
   * followed until there is none (OliviaDB/oliviadb#306: 150 hits were 100).
   */
  async lookup(index: string, key: string): Promise<Hit[]> {
    const out: Hit[] = [];
    let params: Record<string, string> = key ? { key } : {};
    for (;;) {
      const page = await this.lookupPage(index, params);
      out.push(...page.hits);
      if (page.next === undefined || page.next === null) return out;
      if (params.after === page.next)
        throw new DecodeError(`lookup ${index}: the server gave the same next cursor twice`);
      params = { ...params, after: page.next };
    }
  }

  async search(aggregate: string, body: Json): Promise<Array<[Json, number]>> {
    if (this.http) {
      const v = await this.http.request<{ results?: Json[] }>("POST", `/v1/search/${enc(aggregate)}`, body, this.o);
      return (v.results ?? []).map((h) => [h, typeof h.score === "number" ? h.score : 0]);
    }
    return (await this.native!.search(aggregate, body, this.o))
      .nodes()
      .map((n) => [n.toJson(n.parent ?? "", true), n.score ?? 0] as [Json, number]);
  }
}

function lookupHits(rows: RowsLike): Hit[] {
  const out: Hit[] = [];
  for (const e of rows.entries()) {
    if ("node" in e) {
      const root = e.node.toJson("", true);
      const record = String(root.path);
      out.push({ path: e.node.hit ?? record, record, root });
    } else out.push({ path: e.hitPath, record: e.path, root: undefined });
  }
  return out;
}

/** A text member of an answer, or "". */
function textOf(x: unknown): string {
  return typeof x === "string" ? x : "";
}

function versionOf(v: Json): bigint {
  const x = v.version;
  if (typeof x === "number" || typeof x === "string" || typeof x === "bigint") return BigInt(x);
  throw new DecodeError(`version: ${JSON.stringify(x)}`);
}

function writeBody(fields: Json, add: Json): Json {
  const b: Json = {};
  if (Object.keys(fields).length > 0 || Object.keys(add).length === 0) b.fields = fields;
  if (Object.keys(add).length > 0) b.add = add;
  return b;
}

function patchBody<M>(t: ModelType<M>, p: PatchOf<object, object>): Json {
  const set = encodeFields(t.decl, (p.set ?? {}) as Record<string, unknown>, {}, true, "refuse");
  const add = encodeFields(t.decl, (p.add ?? {}) as Record<string, unknown>, {}, false, "refuse");
  // `{}` and `{ set: {} }` commit a new version that changes nothing; the Rust client refuses them
  // as well (OliviaDB/oliviadb#338).
  if (Object.keys(set).length === 0 && Object.keys(add).length === 0)
    throw new RequestRefusedError(`${t.type}: the patch sets and adds no field (an empty patch is not sent)`);
  // The same field set and added in one patch reached the server's 422; the Rust and Java clients
  // refuse it before sending (OliviaDB/oliviadb#338).
  const both = Object.keys(set).filter((k) => k in add);
  if (both.length > 0)
    throw new RequestRefusedError(
      `${t.type}: ${both.join(", ")} is both set and added in one patch; give one of them (nothing was sent)`,
    );
  return writeBody(set, add);
}

function insertOp<M, N>(c: CollPath<M, N>, n: N, position?: Position): [Path, Json] {
  const o = n as Record<string, unknown>;
  const keys = Object.keys(c.type.key);
  const given = c.type.autoKey ? keys.slice(0, -1) : keys;
  const parts = given.map((k) => enc(keyText(o[k])));
  if (c.type.autoKey) parts.push("+");
  const level = parts.length ? parts.join(",") : undefined;
  const rest = Object.fromEntries(Object.entries(o).filter(([k]) => !(k in c.type.key)));
  const body: Json = { fields: encodeFields(c.type.decl, rest) };
  const ord = (x: string | { ord: string }) => (typeof x === "string" ? x : x.ord);
  if (position !== undefined && position !== "last")
    body.position =
      position === "first"
        ? "first"
        : "before" in position
          ? { before: `${level ?? ""}~${ord(position.before)}` }
          : { after: `${level ?? ""}~${ord(position.after)}` };
  return [level === undefined ? c.path : c.path.level(level), body];
}

/** The operation of a `put`: an insert's fields, and `null` for every optional field the node
 *  does not give (left out, or `undefined`), because a put of a node that exists writes the whole
 *  node and clears them (OliviaDB/oliviadb#256); on a node that does not exist `null` leaves the
 *  field absent. */
function putOp<M, N>(c: CollPath<M, N>, n: N): [Path, Json] {
  const [path, body] = insertOp(c, n);
  const fields = body.fields as Json;
  for (const [prop, def] of Object.entries(c.type.decl)) {
    if (def.optional && !def.cases && !(def.name in fields) && !(prop in c.type.key)) fields[def.name] = null;
  }
  return [path, body];
}

/** A write's answer. */
/** What happened to one node of `db.insertMany`: inserted; or `error` (its chunk failed: nothing
 *  of the chunk was applied unless it is `OutcomeUnknownError`); or not `sent` (an earlier chunk
 *  failed and the insert was in order). */
export interface ItemOutcome {
  inserted: boolean;
  sent: boolean;
  error?: unknown;
}

/** The outcomes of `db.insertMany`, in the order of the nodes given. */
export interface InsertedMany {
  items: ItemOutcome[];
  inserted: number;
  allInserted: boolean;
}

/** What an operation of a write did (`results[].op`, spec native-protocol.md 4.11); an op this client
 *  does not know is still a string. */
export type WriteOp = "insert" | "update" | "delete" | "move" | "copy" | "unchanged" | "check" | "read" | (string & {});

/** Result returned by a committed write or transaction. */
export interface Written {
  version: bigint;
  /** The written node's path, when the answer names it (an insert: a twin's path carries the
   *  ordinal the server gave it). */
  path?: string;
  /** The `values` each operation answered (an `updateAs`' new value), by operation. */
  values: Json[];
  /** What each operation did, as the server answered: `"insert"`, `"update"` (a `put` says which),
   *  `"delete"`, `"unchanged"`, `"check"`. */
  ops: WriteOp[];
  /** The path each operation answered, by operation (`undefined` for one that names none): the key a `+`
   *  insert took inside a transaction, the ordinal of a twin (OliviaDB/oliviadb#356). */
  paths: (string | undefined)[];
  /** A transaction sent under an idempotency key: `true` when the server answered with the result it stored
   *  for that key (nothing was written again), `false` for the first run; absent for a write without a key
   *  (OliviaDB/oliviadb#322). It can be `true` after one call of the application: the client sends a keyed
   *  request again when the first answer did not come, and the result is then that of this call's own write. */
  replayed?: boolean;
  /** The write committed but its answer did not fit a frame of the native protocol, so the server
   *  left the per-operation results out (`results_omitted`; spec native-protocol.md 4): `values`
   *  and `ops` are then empty. It is applied: do not send it again, read the data back. */
  resultsOmitted: boolean;
  /** What the one operation of this write did (`ops[0]`); undefined when it had several. */
  op?: WriteOp;
}

function written(v: Json): Written {
  const w: Written = {
    version: versionOf(v),
    values: ((v.results ?? []) as Json[]).map((r) => (r && typeof r.values === "object" ? (r.values as Json) : {})),
    ops: ((v.results ?? []) as Json[]).map((r) => (r && typeof r.op === "string" ? r.op : "")),
    paths: ((v.results ?? []) as Json[]).map((r) => (r && typeof r.path === "string" ? r.path : undefined)),
    resultsOmitted: v.results_omitted === true,
  };
  if (w.ops.length === 1 && w.ops[0] !== "") w.op = w.ops[0];
  if (typeof v.replayed === "boolean") w.replayed = v.replayed;
  if (typeof v.path === "string") w.path = v.path;
  else if (w.paths.length === 1 && w.paths[0] !== undefined) w.path = w.paths[0];
  return w;
}

/** Options for {@link Db.get} and {@link Db.getVersioned}. */
export interface GetOptions {
  /** With the node's subtree (each listing the profile grants). */
  tree?: boolean;
  /** At most this many children of every listing in the subtree. */
  each?: number;
  /** At a version, or at a time (a `Date`: the newest state at or before that moment, spec native-protocol.md 4.10). */
  asOf?: Version | Date;
}

/** Options for {@link Db.list}, {@link Db.listAll}, and {@link Db.count}. */
export interface ListOptions<W = never> {
  /** Keep the nodes that hold these field values (a value or a `Cmp` per field; only on a listing
   *  that is a `CanFilter`, typed by its generated conditions): `limit` is then the most
   *  **matches** of a page, which may hold fewer, even none, with a `next` (native-protocol.md 4.6). */
  where?: W;
  /** Start after this key (its first parts: a value or an array of values) or a page's `next`
   *  given as `{ next }`. */
  after?: unknown;
  /** A page's `next` as the server gave it (an opaque token): the same as `after: { next }`, and a
   *  string needs no wrapper. Not together with `after`. */
  cursor?: string;
  /** Start at this key (its first parts), included (native-protocol.md 4.6, `from`; the server
   *  offers `list.from`). */
  from?: unknown;
  /** `"desc"` lists in reverse key order (`order=desc`, 4.6; `list.desc`): the last nodes first. */
  order?: "asc" | "desc";
  to?: unknown;
  prefix?: unknown;
  limit?: number;
  asOf?: Version | Date;
  /** `"required"`: every page from one state, or the server's `ForbiddenError` (the profile does not
   *  say `as_of allowed`). Without it such a profile is read over the data as they change, and
   *  `oneState` says so (OliviaDB/oliviadb#324). */
  snapshot?: Snapshot;
}

/** Snapshot pinning policy for multi-page listings (`"required"` fails without `as_of allowed`; `"any"` allows drift). */
export type Snapshot = "required" | "any";

/** The iteration of `listAll` and `pages`: `oneState` says, at any point and after the end, whether
 *  everything read so far came from one state (OliviaDB/oliviadb#324). */
export type Walk<T> = AsyncGenerator<T, void, unknown> & { readonly oneState: boolean };

function walkOf<T>(body: (state: { oneState: boolean }) => AsyncGenerator<T, void, unknown>): Walk<T> {
  const state = { oneState: true };
  return Object.defineProperty(body(state), "oneState", { get: () => state.oneState }) as Walk<T>;
}

/** A listing that a tree read cut (by `each`, or by the 1000 nodes of a tree) and where it goes on. */
export interface Cut {
  /** The listing's path (`Customer/C9/Note`). */
  listing: string;
  /** What a plain listing gives after the same last child: pass it as `after: { next }`. Empty:
   *  the listing was not started, read it from its start. */
  next: string;
}

/** The cut listings of a tree read's answer (its `next` member). */
export function cutsOf(v: Json): Cut[] {
  const m = v.next;
  if (!m || typeof m !== "object") return [];
  return Object.entries(m as Record<string, unknown>)
    .filter((e): e is [string, string] => typeof e[1] === "string")
    .map(([listing, next]) => ({ listing, next }));
}

/** One path of a `getMany`: the node, or the error of that path's own read. */
export type BatchItem<M> =
  { path: string; node: M; error?: undefined } | { path: string; node?: undefined; error: OliviaDbError };

/** The model of a path (`CanGet<Customer>` gives `Customer`). */
export type ModelOfPath<P> = P extends { readonly type: ModelType<infer M> } ? M : never;

/** The answer of `Db.getMany` for a tuple of paths of different types: `items[i]` is typed by
 *  the i-th path (OliviaDB/oliviadb#361, ts 18). */
export interface TupleBatch<P extends readonly unknown[]> {
  items: { [K in keyof P]: BatchItem<ModelOfPath<P[K]>> };
  version: bigint;
  /** The nodes that were read, in order; the paths that failed are left out. */
  found(): ModelOfPath<P[number]>[];
}

/** The answer of `Db.getMany`: one item per path asked, in that order, all read at `version`. */
export interface Batch<M> {
  items: BatchItem<M>[];
  version: bigint;
  /** The nodes that were read, in order; the paths that failed are left out. */
  found(): M[];
}

/** A page with the targets of a reference field, read at the page's version ({@link Db.listInclude}). */
export interface Included<M, T> {
  page: Page<M>;
  /** The distinct targets that were read, by the reference's text. */
  targets: Map<string, T>;
  /** The targets whose own read failed (403 not granted, 404 gone), by the reference's text. */
  failed: Map<string, OliviaDbError>;
  /** The target a reference names; undefined for an unset reference or one that failed. */
  get(r: Ref<T>): T | undefined;
}

/** One page of a listing. */
export interface Page<M> {
  nodes: M[];
  /** Give it as `after: { next }` for the next page; undefined after the last. */
  next: string | undefined;
  version: bigint;
  /** Whether everything the listing read up to and including this page came from one state: false
   *  once a page was read without the version of the first (OliviaDB/oliviadb#324). */
  oneState?: boolean;
}

/** What reads the page after a page a listing read (`Db.next`); a page is a plain object, so this
 *  is kept beside it and the page's shape is the same as before. */
const continuation = new WeakMap<object, () => Promise<Page<unknown>>>();

function reasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
}

/** Wait `ms`, or throw the signal's reason when it aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    if (signal?.aborted) return rej(reasonOf(signal));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      res();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      rej(reasonOf(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The order `min` and `max` use: numbers, bigints, strings (by code unit, as the server's byte
 *  order for UTF-8 only for ASCII; the server's answer is the page's own extreme, this only
 *  combines pages), decimals, dates and instants. */
export function compareValues(a: unknown, b: unknown): number {
  if (a instanceof Decimal && b instanceof Decimal) {
    const s = Math.max(a.scale, b.scale);
    const x = a.unscaled * 10n ** BigInt(s - a.scale);
    const y = b.unscaled * 10n ** BigInt(s - b.scale);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === "string" && typeof b === "string") {
    const x = new TextEncoder().encode(a);
    const y = new TextEncoder().encode(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return x.length - y.length;
  }
  if (typeof a === "number" || typeof a === "bigint")
    return a < (b as number | bigint) ? -1 : a > (b as number | bigint) ? 1 : 0;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function cursor(k: unknown): string {
  if (k && typeof k === "object" && "next" in k && typeof k.next === "string") return k.next;
  return (Array.isArray(k) ? k : [k]).map((p) => enc(keyText(p))).join(",");
}

function listParams(o: ListOptions<unknown>): Record<string, string> {
  const p: Record<string, string> = {};
  // The empty `next` of a listing a cut tree never started is no `after`.
  if (
    o.after !== undefined &&
    !(typeof o.after === "object" && o.after !== null && "next" in o.after && o.after.next === "")
  )
    p.after = cursor(o.after);
  if (o.cursor !== undefined) {
    if (p.after !== undefined) throw new RequestRefusedError("list: give `cursor` or `after`, not both");
    if (o.cursor !== "") p.after = o.cursor;
  }
  if (o.from !== undefined) p.from = cursor(o.from);
  if (o.order !== undefined) {
    if (o.order !== "asc" && o.order !== "desc") throw new RequestRefusedError(`list: order ${String(o.order)}`);
    p.order = o.order;
  }
  if (o.to !== undefined) p.to = cursor(o.to);
  if (o.prefix !== undefined) p.prefix = cursor(o.prefix);
  if (o.limit !== undefined) p.limit = String(o.limit);
  if (o.asOf !== undefined) p.as_of = asOfText(o.asOf);
  return p;
}

/** The `where` parameter of a listing, or of a transaction's `check`: field names of the model to
 *  the wire's, a value or a comparison each. */
function whereBody(mt: ModelType<unknown>, where: object, what: string): Json {
  const w: Json = {};
  for (const [prop, x] of Object.entries(where)) {
    if (x === undefined) continue;
    const def = mt.fields[prop];
    if (!def) throw new RequestRefusedError(`${what}: ${mt.type} has no field ${prop}`);
    const isCmp = x !== null && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype;
    w[def.name] = isCmp
      ? Object.fromEntries(Object.entries(x as object).map(([c, v]) => [c, v instanceof FieldOf ? v.wire : toJson(v)]))
      : x instanceof FieldOf
        ? { eq: x.wire }
        : toJson(x);
  }
  return w;
}

/** A condition list of `where` or `after`: the node's field values (a value or a `Cmp` per field), or up to 16
 *  named conditions. */
export type Conditions = object | { name?: string; cond: object }[];

/** The conditions a write states (OliviaDB/oliviadb#321, #561). */
export interface Guards {
  where?: Conditions;
  after?: Conditions;
  /** The node has not changed since this version. */
  ifVersion?: Version;
  /** With `ifVersion`: `"aggregate"` guards the node and everything below it. */
  scope?: "node" | "aggregate";
  /** `true` or field names: their values after the update, in `Written.values`. */
  returning?: true | string[];
  /** Conditions the schema declares on the node's type (`AccountCondition.open`), at most 16 with
   *  `where` and `after` (spec `native-protocol.md` 4.11, capability `txn.require`). */
  require?: readonly DeclaredCondition[];
}

/** A condition the schema declares on a node type (`condition NAME`, spec `schema.md` 4.21), as the
 *  generated code writes it: the type path and the name (`Customer/Account:open`). */
export type DeclaredCondition = `${string}:${string}`;

/** The condition of `set` (a generated `AccountCondition`) that `e` refused: 412 `condition-failed`,
 *  `declared`. Undefined for another error, an ad-hoc condition, a condition of another node type and a
 *  name this code does not know. */
export function declaredCondition<C extends DeclaredCondition>(
  e: unknown,
  set: Readonly<Record<string, C>>,
): C | undefined {
  if (!(e instanceof ConditionFailedError) || e.problem.declared !== true || e.path === undefined) return undefined;
  const c = `${nodeType(e.path)}:${e.conditionName}`;
  return Object.values(set).find((x) => x === c);
}

/** The value of a field of another node, read in the same transaction (spec `native-protocol.md` 4.11,
 *  capability `txn.condition-of`), for a comparison of `where` or `after`. */
export class FieldOf {
  /** Wire JSON reference object `{ field, of }` sent in transaction conditions. */
  readonly wire: Json;
  constructor(node: { readonly path: Path }, field: string) {
    this.wire = { field, of: node.path.text };
  }
}

/** `fieldOf(path, "currency")`: `{ currency: { eq: fieldOf(other, "currency") } }`. */
export function fieldOf(node: { readonly path: Path }, field: string): FieldOf {
  return new FieldOf(node, field);
}

function conditionList(mt: ModelType<unknown>, c: Conditions, what: string): Json[] {
  const list: { name?: string; cond: object }[] = Array.isArray(c)
    ? (c as { name?: string; cond: object }[])
    : [{ cond: c }];
  if (list.length > 16) throw new RequestRefusedError(`${what}: at most 16 conditions`);
  return list.map((x: { name?: string; cond: object }) => {
    const cond = whereBody(mt, x.cond, what);
    return x.name === undefined ? { cond } : { name: x.name, cond };
  });
}

/** The type path of a node path: every other segment (`Customer/C1/Account/A1` is `Customer/Account`). */
export function nodeType(path: string): string {
  return path
    .split("/")
    .filter((_, i) => i % 2 === 0)
    .join("/");
}

/** The names of declared conditions for the node type `type`, refused before anything is sent when one
 *  is another type's. */
export function requireNames(require: readonly DeclaredCondition[], type: string): string[] {
  return require.map((c) => {
    const at = c.lastIndexOf(":");
    if (c.slice(0, at) !== type)
      throw new RequestRefusedError(`require: ${c.slice(at + 1)} is a condition of ${c.slice(0, at)}, not of ${type}`);
    return c.slice(at + 1);
  });
}

function guardsBody(mt: ModelType<unknown>, g: Guards): Json {
  const b: Json = {};
  if (g.require !== undefined && g.require.length > 0) b.require = requireNames(g.require, mt.type);
  if (g.where !== undefined) b.where = conditionList(mt, g.where, "where");
  if (g.after !== undefined) b.after = conditionList(mt, g.after, "after");
  if (g.ifVersion !== undefined) b.if_version = asVersion(g.ifVersion).toString();
  if (g.scope !== undefined) {
    if (g.ifVersion === undefined) throw new RequestRefusedError("scope: given with ifVersion");
    if (g.scope === "aggregate") b.scope = "aggregate";
  }
  if (g.returning !== undefined) {
    if (g.returning === true) b.returning = true;
    else
      b.returning = g.returning.map((n) => {
        const def = mt.fields[n] ?? Object.values(mt.fields).find((f) => f.name === n);
        if (!def) throw new RequestRefusedError(`returning: ${mt.type} has no field ${n}`);
        return def.name;
      });
  }
  return b;
}

/** A listing's options with the profile's limit: asked for when no `limit` is given, and a
 *  `limit` above it is refused before anything is sent. */
function withGrantLimit<W>(c: CollPath<unknown, unknown>, o: ListOptions<W>): ListOptions<W> {
  const max = c.grantLimit;
  if (max === undefined) return o;
  if (o.limit === undefined) return { ...o, limit: max };
  if (o.limit > max)
    throw new RequestRefusedError(
      `limit ${o.limit} is above the profile's limit ${max} for this listing; nothing was sent`,
    );
  return o;
}

function getParams(o: GetOptions): Record<string, string> {
  const p: Record<string, string> = {};
  if (o.tree) p.tree = "true";
  if (o.each !== undefined) p.each = String(o.each);
  if (o.asOf !== undefined) p.as_of = asOfText(o.asOf);
  return p;
}

/** A lookup through a `unique` index: the node found (with its path), or undefined. */
export class Unique<R> {
  /** Discriminant identifying a unique index lookup (`"unique"`). */
  readonly kind = "unique";
  /** Name of the unique index to query. */
  readonly index: string;
  /** Encoded lookup key string. */
  readonly key: string;
  /** Generated root model descriptor used to decode the matching record's root. */
  readonly root: ModelType<R>;
  constructor(index: string, parts: unknown[], root: ModelType<R>) {
    this.index = index;
    this.key = parts.map((p) => enc(keyText(p))).join(",");
    this.root = root;
  }
}

/** A lookup through an index that is not unique: every node found. */
export class Many<R> {
  /** Discriminant identifying a non-unique index lookup (`"many"`). */
  readonly kind = "many";
  /** Name of the secondary index to query. */
  readonly index: string;
  /** Encoded lookup key string. */
  readonly key: string;
  /** Generated root model descriptor used to decode each matching record's root. */
  readonly root: ModelType<R>;
  constructor(index: string, parts: unknown[], root: ModelType<R>) {
    this.index = index;
    this.key = parts.map((p) => enc(keyText(p))).join(",");
    this.root = root;
  }
}

/** The bounds of a range of an index (`Db.lookupPage`). */
export interface RangeOptions {
  /** The entries whose parts after the key's sort at or after these (a value or an array of parts). */
  from?: unknown;
  /** At or before these; fewer parts than the index has left include every entry starting with them. */
  to?: unknown;
  /** Instead of `from` and `to`: the first part after the key's is an ascending string starting with this. */
  prefix?: string;
  /** A page's `next`, as `{ next }`. */
  after?: unknown;
  limit?: number;
  asOf?: Version | Date;
}

/** One page of an index range. */
export interface LookupPage<R> {
  hits: LookupHit<R>[];
  /** Give it as `after: { next }` for the next page; undefined after the last. */
  next: string | undefined;
  version: bigint;
}

function rangeParams(k: Many<unknown>, o: RangeOptions): Record<string, string> {
  const p: Record<string, string> = {};
  if (k.key !== "") p.key = k.key;
  if (o.from !== undefined) p.from = cursor(o.from);
  if (o.to !== undefined) p.to = cursor(o.to);
  if (o.prefix !== undefined) p.prefix = enc(o.prefix);
  if (o.after !== undefined) p.after = cursor(o.after);
  if (o.limit !== undefined) p.limit = String(o.limit);
  if (o.asOf !== undefined) p.as_of = asOfText(o.asOf);
  return p;
}

/** One node found through an index. */
export interface LookupHit<R> {
  /** The indexed node's path. */
  path: string;
  /** Its record's path (the root's). */
  record: string;
  /** The record's root, when the caller's profile shows it. */
  root: R | undefined;
}

/** An aggregate that may be searched; `H` the union of its hits (`{ type, node }`). */
export class Searchable<H> {
  /** Name of the searchable aggregate. */
  readonly aggregate: string;
  /** Hit types by type name: the name the hit carries and the model. */
  readonly hits: Readonly<Record<string, readonly [string, ModelType<unknown>]>>;
  /** Phantom type brand carrying the union type `H` of search hits. */
  declare readonly hit?: H;
  constructor(aggregate: string, hits: Record<string, readonly [string, ModelType<unknown>]>) {
    this.aggregate = aggregate;
    this.hits = hits;
  }
}

/** A ranked search result. */
export interface Scored<H> {
  hit: H;
  path: string;
  score: number;
}

/** A node of any type (`getUntyped`, `listUntyped`). */
export interface Node {
  type: string;
  path: string;
  key: Json;
  fields: Json;
  layout: string;
  /** Children by type, in a tree read. */
  children?: Record<string, Node[]>;
}

function untyped(v: Json): Node {
  const obj = (k: string) => (v[k] && typeof v[k] === "object" ? (v[k] as Json) : {});
  const n: Node = {
    type: textOf(v.type),
    path: textOf(v.path),
    key: obj("key"),
    fields: obj("fields"),
    layout: textOf(v.layout),
  };
  if (v.children && typeof v.children === "object")
    n.children = Object.fromEntries(
      Object.entries(v.children as Record<string, Json[]>).map(([t, a]) => [t, a.map(untyped)]),
    );
  return n;
}

/** How often `txn` runs its function again after a 412. */
export const TXN_RETRIES = 3;

/**
 * A typed database over HTTP (`OliviaDbClient`) or the native protocol (`NativeClient`). Create one
 * per process over a shared client and use it from every request handler: requests in flight at
 * once each get their own answer. The argument of a `txn` callback collects one transaction and
 * is sent when the callback returns: use it only inside the callback.
 *
 * @example
 * ```ts
 * import { OliviaDbClient } from "@olivia-db/client";
 * import { Db } from "@olivia-db/client/dsl";
 * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
 * const db = new Db(client);
 * const scoped = db.with({ timeoutMs: 2000 });
 * console.log(scoped);
 * ```
 * @deprecated since 0.7.1: API 1 is deprecated (keeps working through 0.7); use your classes as the
 *   model (`EntityDb` in `@olivia-db/client/model`) or `oliviadb codegen --api 2` (`Db2` in
 *   `@olivia-db/client/v2`).
 */
export class Db {
  private readonly conn: Conn;
  private readonly client: OliviaDbClient | NativeConn | HttpTransport;
  constructor(
    client: OliviaDbClient | NativeConn | HttpTransport,
    o?: RequestOptions,
    layouts?: Map<string, LayoutFields | null>,
  ) {
    this.client = client;
    this.conn = new Conn(client, o);
    if (layouts) this.layouts = layouts;
  }

  /** The same database with limits for each request it makes (`RequestOptions`): `signal` ends the
   *  wait of a request (a read throws the signal's reason; a write that was already sent rejects
   *  with `OutcomeUnknownError`: it may have been applied, read before you write again) and
   *  `timeoutMs` replaces the client's timeout. A `txn` is one request: the options apply to its
   *  reads and to the commit. Use it per call: `await db.with({ timeoutMs: 2000 }).get(..)`. */
  with(o: RequestOptions): Db {
    return new Db(this.client, o, this.layouts);
  }

  /** Writer layouts fetched so far, by id (null: the connection does not know it). */
  private readonly layouts: Map<string, LayoutFields | null> = new Map();
  private readonly layoutsView: Layouts = { fields: (id) => this.layouts.get(id) };

  /** `f` run with the writer layouts it needs: each one it stops at (`NeedLayout`) is fetched
   *  once (`GET /v1/layouts/{id}`, or the connection's descriptors), then `f` runs again. */
  private async decoded<T>(f: (l: Layouts) => T): Promise<T> {
    for (;;) {
      try {
        return f(this.layoutsView);
      } catch (e) {
        if (!(e instanceof NeedLayout) || this.layouts.has(e.id)) throw e;
        this.layouts.set(e.id, await this.conn.layoutFields(e.id));
      }
    }
  }

  /** Read a node (`tree`: with its subtree, `asOf`: at a version). */
  get<M>(p: CanTree<M>, o: GetOptions & { tree: true }): Promise<M>;
  get<M>(p: CanGet<M>, o?: GetOptions & { tree?: false; each?: undefined }): Promise<M>;
  async get<M>(p: CanGet<M>, o: GetOptions = {}): Promise<M> {
    return (await this.readOne(p, o)).model;
  }

  /** The model and the version it was read at. */
  getVersioned<M>(p: CanTree<M>, o: GetOptions & { tree: true }): Promise<{ model: M; version: bigint }>;
  getVersioned<M>(
    p: CanGet<M>,
    o?: GetOptions & { tree?: false; each?: undefined },
  ): Promise<{ model: M; version: bigint }>;
  getVersioned<M>(p: CanGet<M>, o: GetOptions = {}): Promise<{ model: M; version: bigint }> {
    return this.readOne(p, o);
  }

  /** Several nodes in one request and one snapshot (`POST /v1/aggregates:batchGet`): one item
   *  per path in the order given, so a node the profile does not grant or that is not there fails
   *  alone (`item.error`). At most 100 paths (10 with `tree`). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- paths of different models
  getMany<const P extends readonly CanGet<any>[]>(paths: P, o?: GetOptions): Promise<TupleBatch<P>>;
  getMany<M>(paths: CanGet<M>[], o?: GetOptions): Promise<Batch<M>>;
  async getMany<M>(paths: CanGet<M>[], o: GetOptions = {}): Promise<Batch<M>> {
    const none = (): Batch<M> => ({ items: [], version: 0n, found: () => [] });
    if (paths.length === 0) return none();
    const body: Json = { paths: paths.map((p) => p.path.text) };
    if (o.tree) body.tree = true;
    if (o.each !== undefined) body.each = o.each;
    if (o.asOf !== undefined) body.as_of = asOfText(o.asOf);
    const v = await this.conn.batchGet(body);
    const results = v.results;
    if (!Array.isArray(results) || results.length !== paths.length)
      throw OliviaDbError.of(502, {
        detail: `batchGet: ${JSON.stringify(results)} for ${paths.length} paths`,
        retryable: false,
      });
    const items: BatchItem<M>[] = [];
    for (const [i, r] of (results as Json[]).entries()) {
      const path = textOf(r.path);
      if (r.status === 200) {
        const p = paths[i];
        items.push({ path, node: await this.decoded((l) => decode(p.type, r.node as Json, l)) });
      } else {
        const prob = r.error && typeof r.error === "object" ? (r.error as Json) : {};
        items.push({ path, error: OliviaDbError.of(Number(r.status) || 0, prob) });
      }
    }
    return { items, version: versionOf(v), found: () => items.flatMap((x) => (x.error ? [] : [x.node])) };
  }

  /** A tree read with the listings it cut: `each` cuts a listing with more than `each` children
   *  and a tree is cut at 1000 nodes. Continue a cut listing with `list(path, { after: { next:
   *  cut.next }, asOf: version })`. */
  async getCuts<M>(p: CanTree<M>, o: GetOptions & { tree: true }): Promise<{ model: M; version: bigint; cuts: Cut[] }> {
    const v = await this.conn.read(p.path, getParams(o), false);
    return { model: await this.decoded((l) => decode(p.type, v, l)), version: versionOf(v), cuts: cutsOf(v) };
  }

  private async readOne<M>(p: CanGet<M>, o: GetOptions): Promise<{ model: M; version: bigint }> {
    const v = await this.conn.read(p.path, getParams(o), false);
    return { model: await this.decoded((l) => decode(p.type, v, l)), version: versionOf(v) };
  }

  /** A page of a listing. */
  async list<M, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    o: ListOptions<NoInfer<W>> = {},
  ): Promise<Page<M>> {
    return this.listWalk(c, o, false, true);
  }

  /**
   * `list`. `soft`: the `asOf` was pinned by an earlier page, not given by the caller, so a profile
   * that does not allow it (403) is read again without it; `pin`: the next pages are read at this
   * page's version (false once a profile has refused; OliviaDB/oliviadb#252).
   */
  private async listWalk<M, W>(
    c: CanList<M> & { readonly [FILTER]?: W },
    o: ListOptions<NoInfer<W>>,
    soft: boolean,
    pin: boolean,
    continued = false,
  ): Promise<Page<M>> {
    const params = listParams(withGrantLimit(c, o));
    if (o.where !== undefined) params.where = JSON.stringify(whereBody(c.type, o.where as object, "where"));
    let asOf = o.asOf;
    let v: Json;
    try {
      v = await this.conn.read(c.path, params, true);
    } catch (e) {
      if (o.snapshot === "required" || !(soft && asOf !== undefined && e instanceof OliviaDbError && e.refusesAsOf))
        throw e;
      asOf = undefined;
      pin = false;
      delete params.as_of;
      v = await this.conn.read(c.path, params, true);
    }
    const page: Page<M> = {
      nodes: await this.decoded((l) => ((v.nodes ?? []) as Json[]).map((n) => decode(c.type, n, l))),
      next: typeof v.next === "string" ? v.next : undefined,
      version: versionOf(v),
      oneState: !(continued && asOf === undefined),
    };
    if (page.next !== undefined) {
      const next = page.next;
      const again =
        asOf !== undefined ? { asOf, soft, pin } : { asOf: pin ? page.version : undefined, soft: true, pin };
      continuation.set(page, () =>
        this.listWalk(c, { ...o, after: { next }, asOf: again.asOf }, again.soft, again.pin, true),
      );
    }
    return page;
  }

  /**
   * The page after `page` (OliviaDB/oliviadb#104): the same listing after its `next`, read at the
   * page's version so the pages are one snapshot when the profile allows `asOf` (on one that does
   * not, the 403 is answered by reading the page again without it); `undefined` after the last. A page that was not read by `list` (built by hand) cannot continue: it throws.
   */
  async next<M>(page: Page<M>): Promise<Page<M> | undefined> {
    if (page.next === undefined) return undefined;
    const more = continuation.get(page);
    if (!more) throw new Error("this page was not read by a listing: use list(c, { after: { next: page.next } })");
    return (await more()) as Page<M>;
  }

  /**
   * A page of a listing and the nodes a reference field of the listed nodes names
   * (OliviaDB/oliviadb#116): one listing and one batch read of the distinct targets at the
   * listing's version (at most 100 to a batch), not a `get` per node:
   * `db.listInclude(Account.all(), (a) => a.customer, Customer.of)`. `of` is the generated
   * `of` of the target type, a path that has `get` only where the profile grants a read. A target
   * that cannot be read (not granted, gone) is in `failed` and does not fail the page.
   */
  async listInclude<M, T>(
    c: CanList<M>,
    field: (m: M) => Ref<T>,
    of: (r: Ref<T>) => CanGet<T>,
    o: ListOptions = {},
  ): Promise<Included<M, T>> {
    const page = await this.list(c, o);
    const asked = new Map<string, CanGet<T>>();
    for (const m of page.nodes) {
      const r = field(m);
      if (r && r.text !== "" && !asked.has(r.text)) asked.set(r.text, of(r));
    }
    const targets = new Map<string, T>();
    const failed = new Map<string, OliviaDbError>();
    const entries = [...asked];
    for (let i = 0; i < entries.length; i += 100) {
      const chunk = entries.slice(i, i + 100);
      const batch = await this.getMany(
        chunk.map(([, p]) => p),
        { asOf: page.version },
      );
      chunk.forEach(([text], k) => {
        const item = batch.items[k];
        if (item.error) failed.set(text, item.error);
        else targets.set(text, item.node);
      });
    }
    return { page, targets, failed, get: (r) => targets.get(r.text) };
  }

  /**
   * Every node of a listing, page after page, as one snapshot: the first page's version is the
   * `asOf` of the others (a listing given `asOf` keeps it). A profile that does not say `as_of
   * allowed` answers 403 for it: the pages after the first are then read without `asOf`, over the
   * data as they change (`snapshot: false` does that from the start, with no request wasted;
   * OliviaDB/oliviadb#252). `signal` stops it between pages. A
   * `next` that does not advance throws instead of looping. It also continues a listing a tree
   * read cut: `listAll(path, { after: { next: cut.next }, asOf: version })`.
   */
  listAll<M, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    o: ListOptions<NoInfer<W>> = {},
    s: { signal?: AbortSignal; snapshot?: boolean | Snapshot } = {},
  ): Walk<M> {
    const pages = this.pages(c, o, s);
    return walkOf(async function* (state) {
      for await (const page of pages) {
        state.oneState = pages.oneState;
        yield* page.nodes;
      }
    });
  }

  /**
   * How many nodes of a listing the profile shows (matching `where`): the sum of the pages, each
   * `limit` nodes examined (the profile's limit when none is given), read at one version
   * (native-protocol.md 4.6).
   */
  async count<M, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    o: ListOptions<NoInfer<W>> = {},
  ): Promise<bigint> {
    const params = listParams(withGrantLimit(c, { ...o, after: undefined }));
    if (o.where !== undefined) params.where = JSON.stringify(whereBody(c.type, o.where as object, "where"));
    return this.countPages(false, c.path.text, params, o.snapshot === "required");
  }

  private async countPages(
    lookup: boolean,
    path: string,
    params: Record<string, string>,
    required = false,
  ): Promise<bigint> {
    let total = 0n;
    let pin = params.as_of === undefined; // the version of the first answer, unless the profile refuses it
    for (;;) {
      let v: Json;
      try {
        v = await this.conn.count(lookup, path, params);
      } catch (e) {
        if (required || !(pin && params.as_of !== undefined && e instanceof OliviaDbError && e.refusesAsOf)) throw e;
        delete params.as_of;
        pin = false;
        continue;
      }
      total += BigInt(typeof v.count === "number" || typeof v.count === "string" ? v.count : 0);
      if (typeof v.next !== "string") return total;
      if (pin) params.as_of ??= String(versionOf(v));
      params.after = v.next;
    }
  }

  /**
   * The exact sum of an integer (`bigint`) or decimal (`Decimal`) field over a listing, `undefined`
   * for no value (an empty range, nothing matching): the sum of the pages' sums, each `limit`
   * nodes examined, read at one version (native-protocol.md 4.7). A total that does not fit is an
   * error (422 `aggregate overflow`), never a wrapped number.
   */
  async sum<M, S, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    f: SumField<NoInfer<M>, unknown, S>,
    o: ListOptions<NoInfer<W>> = {},
  ): Promise<S | undefined> {
    let total: bigint | Decimal | undefined;
    await this.aggregate(c, "sum", f, o, (v) => {
      if (f.kind === "int") {
        const x = intOf(v);
        if (x === undefined) throw new DecodeError(`sum of ${f.name}: ${JSON.stringify(v)} is no integer`);
        total = ((total as bigint | undefined) ?? 0n) + x;
      } else {
        const x = typeof v === "string" ? Decimal.parse(v) : undefined;
        if (x === undefined) throw new DecodeError(`sum of ${f.name}: ${JSON.stringify(v)} is no decimal`);
        total = total === undefined ? x : (total as Decimal).add(x);
      }
    });
    return total as S | undefined;
  }

  /**
   * The counts (and, with `sum`, the exact sums) of a listing per distinct value of one to four keys, in one read
   * instead of a `count` per value: the pages are read at one version and their groups merged, so a group is never
   * cut at a page; the groups come in the order the values first appear (OliviaDB/oliviadb#324). A key is a
   * field (its value is decoded as the model does) or a name (`"kind"`, `month(Posting.fields.posted)`; its value
   * is the JSON value).
   */
  async groupBy<M, S = never, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    keys: readonly (string | OrdField<NoInfer<M>, unknown>)[],
    o: ListOptions<NoInfer<W>> & { sum?: SumField<NoInfer<M>, unknown, S> } = {},
  ): Promise<Group<S>[]> {
    const names = keys.map((k) => (typeof k === "string" ? k : k.name));
    if (names.length < 1 || names.length > 4)
      throw new RequestRefusedError(`groupBy takes one to four keys, not ${names.length}`);
    if (new Set(names).size !== names.length) throw new RequestRefusedError("groupBy names a key twice");
    const f = o.sum;
    const params = listParams(withGrantLimit(c, o));
    if (o.where !== undefined) params.where = JSON.stringify(whereBody(c.type, o.where as object, "where"));
    const required = o.snapshot === "required";
    params.group_by = names.join(",");
    params.count = "true";
    if (f !== undefined) params.aggregate = `sum:${f.name}`;
    const merged = new Map<string, { key: Json; count: bigint; sum: bigint | Decimal | undefined }>();
    let last: string | undefined;
    let pin = params.as_of === undefined; // the version of the first answer, unless the profile refuses it
    for (;;) {
      let v: Json;
      try {
        v = await this.conn.count(false, c.path.text, params);
      } catch (e) {
        if (required || !(pin && params.as_of !== undefined && e instanceof OliviaDbError && e.refusesAsOf)) throw e;
        delete params.as_of;
        pin = false;
        continue;
      }
      if (!Array.isArray(v.groups))
        throw new DecodeError("groupBy: no groups in the answer (the server lacks group_by?)");
      for (const g of v.groups as { key: Json; count: number | string; aggregate?: { value?: unknown } }[]) {
        const id = JSON.stringify(names.map((n) => g.key[n] ?? null));
        const value = g.aggregate?.value;
        let x: bigint | Decimal | undefined;
        if (f !== undefined && value !== null && value !== undefined) {
          x = f.kind === "int" ? intOf(value) : typeof value === "string" ? Decimal.parse(value) : undefined;
          if (x === undefined) throw new DecodeError(`sum of ${f.name}: ${JSON.stringify(value)} is of the wrong type`);
        }
        const cur = merged.get(id);
        if (cur === undefined) merged.set(id, { key: g.key, count: BigInt(g.count), sum: x });
        else {
          cur.count += BigInt(g.count);
          if (x !== undefined)
            cur.sum =
              cur.sum === undefined ? x : typeof x === "bigint" ? (cur.sum as bigint) + x : (cur.sum as Decimal).add(x);
        }
      }
      if (typeof v.next !== "string") break;
      if (v.next === last)
        throw new DecodeError("the groupBy's next did not advance: stopped instead of reading the same page again");
      last = v.next;
      if (pin) params.as_of ??= String(versionOf(v));
      params.after = v.next;
    }
    return [...merged.values()].map((g) => ({
      key: Object.fromEntries(
        keys.map((k, i) => {
          const raw = g.key[names[i]] ?? null;
          return [names[i], typeof k === "string" || raw === null ? raw : k.conv.from(raw)];
        }),
      ),
      count: g.count,
      sum: g.sum as S | undefined,
    }));
  }

  /** The least value of a field over a listing, `undefined` for no value (see `sum`). */
  min<M, T, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    f: OrdField<NoInfer<M>, T>,
    o: ListOptions<NoInfer<W>> = {},
  ): Promise<T | undefined> {
    return this.extreme(c, "min", f, o, -1);
  }

  /** The greatest value of a field over a listing, `undefined` for no value (see `sum`). */
  max<M, T, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    f: OrdField<NoInfer<M>, T>,
    o: ListOptions<NoInfer<W>> = {},
  ): Promise<T | undefined> {
    return this.extreme(c, "max", f, o, 1);
  }

  private async extreme<M, T, W>(
    c: CanList<M> & { readonly [FILTER]?: W },
    op: "min" | "max",
    f: OrdField<M, T>,
    o: ListOptions<W>,
    keep: number,
  ): Promise<T | undefined> {
    let best: T | undefined;
    await this.aggregate(c, op, f, o, (v) => {
      const x = f.conv.from(v);
      if (x === undefined) throw new DecodeError(`${op} of ${f.name}: ${JSON.stringify(v)} is of the wrong type`);
      if (best === undefined || Math.sign(compareValues(x, best)) === keep) best = x;
    });
    return best;
  }

  /**
   * Hands the non-null `value` of each page's aggregate to `fold` as the page arrives (one
   * accumulator, no per-page buffer), the pages read at one version. The first error `fold` throws
   * is thrown after the last page, so a later failed read or a `next` that does not advance is
   * reported first.
   */
  private async aggregate<M, W>(
    c: CanList<M> & { readonly [FILTER]?: W },
    op: "sum" | "min" | "max",
    f: OrdField<M, unknown>,
    o: ListOptions<W>,
    fold: (v: unknown) => void,
  ): Promise<void> {
    const params = listParams(withGrantLimit(c, o));
    if (o.where !== undefined) params.where = JSON.stringify(whereBody(c.type, o.where as object, "where"));
    params.aggregate = `${op}:${f.name}`;
    const required = o.snapshot === "required";
    let failed: { error: unknown } | undefined;
    let last: string | undefined;
    let pin = params.as_of === undefined; // the version of the first answer, unless the profile refuses it
    for (;;) {
      let v: Json;
      try {
        v = await this.conn.count(false, c.path.text, params);
      } catch (e) {
        if (required || !(pin && params.as_of !== undefined && e instanceof OliviaDbError && e.refusesAsOf)) throw e;
        delete params.as_of;
        pin = false;
        continue;
      }
      const a = v.aggregate;
      if (!a || typeof a !== "object") throw new DecodeError(`${op} of ${f.name}: no aggregate in the answer`);
      const value = (a as Json).value;
      if (failed === undefined && value !== null && value !== undefined) {
        try {
          fold(value);
        } catch (error) {
          failed = { error };
        }
      }
      if (typeof v.next !== "string") {
        if (failed !== undefined) throw failed.error;
        return;
      }
      if (v.next === last)
        throw new DecodeError("the aggregate's next did not advance: stopped instead of reading the same page again");
      last = v.next;
      if (pin) params.as_of ??= String(versionOf(v));
      params.after = v.next;
    }
  }

  /**
   * One page of a range of an index that is not unique (`Index.nameRange(...)`): the entries whose
   * parts after the key's sort from `from` to `to` (both ends included; a value or an array of
   * parts), or the first part after the key's is an ascending string that starts with `prefix`.
   * The server examines at most 10 000 entries per call, so a page may hold fewer than `limit` hits
   * and still have a `next` (native-protocol.md 4.5).
   */
  async lookupPage<R>(k: Many<R>, o: RangeOptions = {}): Promise<LookupPage<R>> {
    const p = await this.conn.lookupPage(k.index, rangeParams(k, o));
    const root = (r: Json | undefined, l: Layouts) => (r === undefined ? undefined : decode(k.root, r, l));
    return this.decoded((l) => ({
      hits: p.hits.map((h) => ({ path: h.path, record: h.record, root: root(h.root, l) })),
      next: p.next,
      version: p.version,
    }));
  }

  /** How many entries of an index range the profile shows: the sum of the pages (`limit` entries
   *  examined each), read at one version. */
  async lookupCount<R>(k: Many<R>, o: RangeOptions = {}): Promise<bigint> {
    return this.countPages(true, k.index, rangeParams(k, { ...o, after: undefined }));
  }

  /** The nodes an index finds: a unique index's hit or undefined, another's hits. */
  lookup<R>(k: Unique<R>): Promise<LookupHit<R> | undefined>;
  lookup<R>(k: Many<R>): Promise<LookupHit<R>[]>;
  async lookup<R>(k: Unique<R> | Many<R>): Promise<LookupHit<R> | undefined | LookupHit<R>[]> {
    const hits = await this.conn.lookup(k.index, k.key);
    const root = (r: Json | undefined, l: Layouts) => (r === undefined ? undefined : decode(k.root, r, l));
    if (k.kind === "many")
      return this.decoded((l) => hits.map((h) => ({ path: h.path, record: h.record, root: root(h.root, l) })));
    const h = hits[0];
    if (!h) return undefined;
    return this.decoded((l) => ({ path: h.path, record: h.record, root: root(h.root, l) }));
  }

  /** Ranked text search over an aggregate. */
  async search<H>(s: Searchable<H>, text: string, o: { budget?: number; limit?: number } = {}): Promise<Scored<H>[]> {
    const body: Json = { query: text };
    if (o.budget !== undefined) body.budget = o.budget;
    if (o.limit !== undefined) body.limit = o.limit;
    const found = await this.conn.search(s.aggregate, body);
    return this.decoded((l) =>
      found.map(([v, score]) => {
        const h = s.hits[nodeName(v)];
        if (!h) throw new DecodeError(`a search hit of type ${nodeName(v)}, which the generated code does not know`);
        return { hit: { type: h[0], node: decode(h[1], v, l) } as H, path: textOf(v.path), score };
      }),
    );
  }

  /** `idempotencyKey` (here and in `put`, `update` and `delete`; as in `txn`): a repeat of the write under
   *  the key answers the stored result (`Written.replayed`) and writes nothing, and a request that got no
   *  answer is sent again under it (OliviaDB/oliviadb#322). */
  async insert<M, N>(
    c: CanInsert<M, N>,
    n: NoInfer<N>,
    o: { position?: Position; idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written> {
    const [path, body] = insertOp(c, n, o.position);
    return written(await this.conn.write("POST", path, body, o.idempotencyKey, o.txnId));
  }

  /** Insert many nodes: cut into chunks (default 100, at most 1000), each chunk one transaction
   *  (`POST /v1/txn`), all or none, so a failed chunk fails its nodes together. Under the
   *  default `txn scope aggregate` a transaction may write one aggregate record only: a chunk that
   *  holds several roots is refused (403, nothing applied) and is then sent again as one transaction
   *  for each run of nodes of the same root (so give the nodes grouped by root, a root with its
   *  children, to fill the transactions; the later chunks are cut that way at once). A chunk must fit the profile's
   *  bound on a transaction (`txn scope ... max N records`): a larger one is refused (413
   *  `txn-too-large`, nothing applied) and is sent again in halves, down to one node (one that is too
   *  large alone fails); `chunk` set to the bound avoids the refusals. Gives the outcome of
   *  every node, in the order given. By default the chunks go one after another and the first failed
   *  chunk stops the rest (`sent: false` for the nodes not sent); with `concurrency` > 1 up to that
   *  many chunks are in flight, every chunk is attempted, and the nodes are inserted in no fixed
   *  order. A write that was sent and got no answer is not sent again: its chunk fails with
   *  `OutcomeUnknownError`; read before you write again. A busy server (429, 503) is waited for by
   *  the client's own retry rules; nothing else is retried here, so a bulk load slows itself by
   *  lowering `concurrency`. Pass `signal` to stop between chunks. */
  async insertMany<M, N>(
    c: CanInsert<M, N>,
    items: Iterable<NoInfer<N>>,
    o: { chunk?: number; concurrency?: number; signal?: AbortSignal } = {},
  ): Promise<InsertedMany> {
    const ops: Json[] = [];
    for (const n of items) {
      const [path, body] = insertOp(c, n, undefined);
      ops.push({ op: "insert", path: path.text, ...body });
    }
    const size = Math.max(1, Math.min(o.chunk ?? 100, 1000));
    const paths = ops.map((x) => String(x.path));
    const results = Array.from<ItemOutcome | undefined>({ length: ops.length });
    const concurrency = Math.max(1, o.concurrency ?? 1);
    const byRoot = { value: false };
    let next = 0;
    let stop = false;
    const worker = async (): Promise<void> => {
      for (;;) {
        if ((concurrency === 1 && stop) || o.signal?.aborted) return;
        const a = next;
        next += size;
        if (a >= ops.length) return;
        const sent = await sendBatch(
          paths,
          a,
          Math.min(a + size, ops.length),
          (s, e) => this.conn.txn({ ops: ops.slice(s, e) }),
          byRoot,
          concurrency === 1,
        );
        for (const r of sent) {
          if (!r.sent) continue;
          if (r.error !== undefined) stop = true;
          for (let k = r.start; k < r.end; k++)
            results[k] =
              r.error === undefined ? { inserted: true, sent: true } : { inserted: false, sent: true, error: r.error };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, Math.ceil(ops.length / size))) }, worker));
    const out: ItemOutcome[] = results.map((x) => x ?? { inserted: false, sent: false });
    return { items: out, inserted: out.filter((x) => x.inserted).length, allInserted: out.every((x) => x.inserted) };
  }

  /** An update of the node when it exists and an insert when it does not, in one transaction
   *  (`POST /v1/txn`, op `put`): `Written.op` says which. Only on a type whose profile grants
   *  both; the node is named by the key in `n`. A write that was sent and got no answer is not sent
   *  again (`OutcomeUnknownError`); read the node before writing it again. */
  async put<M, N>(
    c: CanPut<M, N>,
    n: NoInfer<N>,
    o: { idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written> {
    const [path, body] = putOp(c, n);
    return written(await this.conn.txn(oneOp({ op: "put", path: path.text, ...body }, o.idempotencyKey, o.txnId)));
  }

  /** Update fields of the node at `p` with `patch` (`PATCH`), returning the server's commit result. */
  async update<M, P extends PatchOf<object, object>>(
    p: CanUpdate<M, P>,
    patch: NoInfer<P>,
    o: { idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written> {
    const body = patchBody(p.type, patch);
    return written(await this.conn.write("PATCH", stablePath(p), body, o.idempotencyKey, o.txnId));
  }

  /** `ifExists`: a missing node deletes nothing instead of answering 404 (in a transaction). */
  async delete<M>(
    p: CanDelete<M>,
    o: { ifExists?: boolean; idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written> {
    const path = stablePath(p);
    if (o.ifExists) {
      const v = await this.conn.txn(
        oneOp({ op: "delete", path: path.text, if_exists: true }, o.idempotencyKey, o.txnId),
      );
      return written(v);
    }
    return written(await this.conn.write("DELETE", path, {}, o.idempotencyKey, o.txnId));
  }

  /**
   * One batch of the change stream under the paths (`GET /v1/changes`, HTTP): the changes after
   * `from` (`start`, `now` (the default) or a record's position) up to `limit`, and the position
   * after them. The native protocol streams changes instead: `watchStream`.
   */
  async watch<C>(paths: CanWatch<C> | CanWatch<C>[], o: { from?: string; limit?: number } = {}): Promise<Changes<C>> {
    const ws = Array.isArray(paths) ? paths : [paths];
    refuseLiteralStar(ws);
    const v = await this.conn.changes(
      ws.map((w) => w.path.text),
      o.from ?? "now",
      o.limit,
    );
    const types = Object.assign({}, ...ws.map((w) => w.watchTypes())) as WatchTypes;
    const changes = await this.decoded((l) => ((v.changes ?? []) as Json[]).map((c) => changeOf<C>(c, types, l)));
    return { changes, position: textOf(v.position) };
  }

  /**
   * The changes under the paths as they come (spec sdk-dsl.md 8), the same over HTTP and the native
   * protocol, for `for await`. The loop's pace is the only flow control: at most `buffer` records
   * (default 256) are held that have not been read, and none is dropped. The stream has a
   * `position` (open a later one with `from` = it), resumes by itself after `stream-paused`, a lost
   * connection and a busy server, and fails with `PositionExpired` when the changes after the
   * position are no longer kept. `break`, `close()` or `signal` (which rejects with its reason) end
   * it. Over HTTP it is a paged pull, `pollMs` (default 500) after an empty answer. The stream is
   * opened at the first `next()`; `watchStarted` opens it now. A path that cannot match is refused
   * here, when `watchStream` is called (OliviaDB/oliviadb#311).
   */
  watchStream<C>(paths: CanWatch<C> | CanWatch<C>[], o: WatchOptions = {}): WatchStream<C> {
    const ws = Array.isArray(paths) ? paths : [paths];
    refuseLiteralStar(ws);
    const types = Object.assign({}, ...ws.map((w) => w.watchTypes())) as WatchTypes;
    const names = ws.map((w) => w.path.text);
    return new WatchStream<C>(
      (from, signal, started) =>
        this.conn.changeSource(names, from, {
          signal,
          started,
          buffer: o.buffer ?? o.limit,
          highWaterMark: o.highWaterMark,
          pollMs: o.pollMs,
        }),
      (record) => this.decoded((l) => changeOf<C>(record, types, l)),
      o.from ?? "now",
      o.signal,
    );
  }

  /**
   * `watchStream`, opened now: it resolves when the server has fixed the stream's start, so a write
   * made after it resolves is on the stream (OliviaDB/oliviadb#379). `start` is that position;
   * `startConfirmed` is false, and `start` null, over the native protocol against a server older
   * than 0.6, which does not say (a write made right after may then fall before the start).
   */
  async watchStarted<C>(paths: CanWatch<C> | CanWatch<C>[], o: WatchOptions = {}): Promise<WatchStream<C>> {
    const st = this.watchStream(paths, o);
    await st.open(true);
    return st;
  }

  /** `watchStream` under the name the four SDKs share. */
  changes<C>(paths: CanWatch<C> | CanWatch<C>[], o: WatchOptions = {}): WatchStream<C> {
    return this.watchStream(paths, o);
  }

  /**
   * The pages of a listing, one snapshot (the first page's version is the `asOf` of the others), for
   * `for await (const page of db.pages(coll))`; `listAll` gives the nodes one by one. `signal` stops
   * it between pages; a `next` that does not advance throws instead of looping.
   *
   * A backfill that must survive a crash (OliviaDB/oliviadb#118) passes `snapshot: false`: no
   * `asOf` is pinned (the profile need not allow it) and a cursor is a key position, so nodes
   * written meanwhile that sort after it are read and the ones the loop itself updates are not read
   * again. Each page's `next` is the checkpoint: when its nodes have been processed, store it; after
   * a crash start again with `after: { next: stored }`, and the walk goes on after the last processed
   * page. A crash between processing a page and storing its `next` repeats that page: make the work
   * of a page idempotent.
   *
   * ```ts
   * for await (const page of db.pages(Accounts, { limit: 100, after: stored && { next: stored } }, { snapshot: false })) {
   *   for (const a of page.nodes) await backfill(a);
   *   if (page.next !== undefined) store(page.next);
   * }
   * ```
   */
  pages<M, W = never>(
    c: CanList<M> & { readonly [FILTER]?: W },
    o: ListOptions<NoInfer<W>> = {},
    s: { signal?: AbortSignal; snapshot?: boolean | Snapshot } = {},
  ): Walk<Page<M>> {
    return walkOf((state) => this.pageWalk(c, o, s, state));
  }

  private async *pageWalk<M, W>(
    c: CanList<M> & { readonly [FILTER]?: W },
    o: ListOptions<NoInfer<W>>,
    s: { signal?: AbortSignal; snapshot?: boolean | Snapshot },
    state: { oneState: boolean },
  ): AsyncGenerator<Page<M>, void, unknown> {
    let opts: ListOptions<W> = s.snapshot === "required" ? { ...o, snapshot: "required" } : o;
    s.signal?.throwIfAborted();
    let page = await this.list(c, opts);
    for (;;) {
      state.oneState &&= page.oneState !== false;
      yield page;
      if (page.next === undefined) return;
      s.signal?.throwIfAborted();
      const prev =
        opts.after !== undefined && typeof opts.after === "object" && opts.after !== null && "next" in opts.after
          ? opts.after.next
          : undefined;
      if (page.next === prev)
        throw new DecodeError("the listing's next did not advance: stopped instead of reading the same page again");
      opts = { ...opts, after: { next: page.next } };
      // At the first page's version when the profile allows `asOf`, else (403) without it.
      const more = s.snapshot !== false ? continuation.get(page) : undefined;
      if (more) {
        page = (await more()) as Page<M>;
      } else {
        page = await this.list(c, opts);
        if (opts.asOf === undefined) page.oneState = false;
      }
    }
  }

  /** A node of any type, by an untyped path. */
  async getUntyped(p: Path, o: { tree?: boolean; asOf?: Version | Date } = {}): Promise<Node> {
    return untyped(await this.conn.read(p, getParams(o), false));
  }

  /** A page of a listing, by an untyped path. */
  async listUntyped(p: Path, o: ListOptions = {}): Promise<Page<Node>> {
    const v = await this.conn.read(p, listParams(o), true);
    return {
      nodes: ((v.nodes ?? []) as Json[]).map(untyped),
      next: typeof v.next === "string" ? v.next : undefined,
      version: versionOf(v),
    };
  }

  /** What became of the write with this transaction handle (`OliviaDbClient.outcome`). */
  outcome(txnId: string): Promise<Outcome> {
    return this.conn.outcome(txnId);
  }

  /** The stored result of the transaction sent under `idempotencyKey`, without writing (spec `schema.md`
   *  6.4): null when no request with the key has committed, so sending it is safe; a retryable
   *  `ConflictError` (409 `in-progress`) while one is running. Ask before building a transaction from
   *  data you read. Needs a server of 0.7 or later: an older one is
   *  `NotSupportedError`. */
  async txnResult(idempotencyKey: string): Promise<Written | null> {
    const v = await storedResult(
      (body) => this.conn.txn(body),
      () => this.conn.features(),
      idempotencyKey,
    );
    return v === null ? null : written(v);
  }

  /**
   * Operations as one transaction, all or none: `f` collects them, then they are sent as one
   * `POST /v1/txn`. A 412 for a version this run read itself (`t.read`, `t.updateChecked`, or `t.get` with
   * the version given to `unchangedSince`) runs `f` again, at most `retries` times (default TXN_RETRIES, 3).
   * A stale version that the caller gave, or that `f` read outside `t`, is thrown at once and `f` is not
   * run again: it would be as stale the next time (OliviaDB/oliviadb#351).
   *
   * **`f` may run more than once**, each time with a new `Txn` (`t.attempt` is the number of the
   * run, from 1): it must not do anything that cannot be repeated (send mail, write a file, count a
   * metric); do those after `txn` returns. `t.get` is a plain read of the newest version, not
   * part of the transaction: only `unchangedSince` or `updateChecked` make the commit depend on
   * what `f` read.
   *
   * `idempotencyKey` (1 to 255 characters; the profile must say `idempotency keep <duration>`): a repeat of
   * the request within that time answers the stored result (`Written.replayed` is `true`) and writes
   * nothing; the same key with another request is a `IdempotencyConflictError` (OliviaDB/oliviadb#322).
   */
  async txn(
    f: (t: Txn) => unknown,
    o: { retries?: number; idempotencyKey?: string; txnId?: string } = {},
  ): Promise<Written> {
    const key = o.idempotencyKey;
    if (key !== undefined) checkKey(key);
    let last: unknown;
    let refused: string | undefined;
    const same = (ops: unknown): string =>
      JSON.stringify(ops, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v));
    // A handle names one request: with the caller's own the function runs once.
    const retries = o.txnId !== undefined ? 0 : (o.retries ?? TXN_RETRIES);
    if (!Number.isInteger(retries) || retries < 0) throw new RangeError("txn: retries must be a non-negative integer");
    for (let i = 0; i <= retries; i++) {
      // A random pause, so that writers of one record do not push each other out (spec sdk-dsl.md 3,
      // OliviaDB/oliviadb#351): 1 ms to min(20 * 2^(i-1), 200) ms before the i-th further run.
      if (i > 0) {
        const ms = 1 + Math.floor(Math.random() * Math.min(10 << Math.min(i, 5), 200));
        await new Promise((done) => setTimeout(done, ms));
      }
      const t = new Txn(this, i + 1);
      try {
        await f(t);
        // An operation still running (an `updateChecked` nobody awaited) would add its writes
        // after this point: refuse to send a transaction that is not complete.
        if (t.pendingCount > 0)
          throw new TxnClosedError(
            "the transaction function returned while an operation was still running (a missing `await` on `t.updateChecked(...)`?): nothing was sent",
          );
        t.seal();
        if (last !== undefined && same(t.ops) === refused) throw last as Error;
        const body: Json = key === undefined ? { ops: t.ops } : { ops: t.ops, idempotency_key: key };
        if (o.txnId !== undefined) body.txn_id = o.txnId;
        return written(await this.conn.txn(body));
      } catch (e) {
        // A failed `check` names the field and fails again in the same way: only `unchanged` runs again.
        if (
          e === last ||
          !(e instanceof OliviaDbError && e.status === 412) ||
          e instanceof ConditionFailedError || // the condition would fail again
          !t.mayRunAgain(e) || // a version the caller gave stays stale
          (e as { field?: unknown }).field !== undefined
        )
          throw e;
        last = e;
        refused = same(t.ops);
      } finally {
        t.seal();
      }
    }
    throw last;
  }
}

/** The body of a transaction of one operation, under an idempotency key when there is one. */
function oneOp(op: Json, key: string | undefined, txnId?: string): Json {
  const body: Json = txnId === undefined ? { ops: [op] } : { ops: [op], txn_id: txnId };
  if (key === undefined) return body;
  checkKey(key);
  return { ...body, idempotency_key: key };
}

/** The capability of a server that answers `txnResult` (spec `native-protocol.md` 5). */
const LOOKUP_CAPABILITY = "txn.idempotency-lookup";

/** The answer of a `lookup` request (both typed handles): `null` when the key has committed nothing.
 *  `features` asks for the server's capabilities, after a 422 only. */
export async function storedResult(
  send: (body: Json) => Promise<Json>,
  features: (() => Promise<unknown>) | undefined,
  key: string,
): Promise<Json | null> {
  checkKey(key);
  try {
    return await send({ idempotency_key: key, lookup: true });
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    // A server before 0.7 refuses `lookup` in its own words, so the answer is not read: it also lacks
    // the capability (spec `sdk-dsl.md` 3). When the capabilities cannot be read, the refusal stands.
    if (e instanceof InvalidRequestError && e.status === 422 && features) {
      const names = await features().catch((failed: unknown) => {
        if (failed instanceof OliviaDbError) return undefined;
        throw failed;
      });
      if (Array.isArray(names) && !names.includes(LOOKUP_CAPABILITY))
        throw new NotSupportedError(e.status, {
          ...e.problem,
          detail: `txnResult needs a server of 0.7 or later (capability ${LOOKUP_CAPABILITY})`,
        });
    }
    throw e;
  }
}

function checkKey(key: unknown): void {
  if (typeof key !== "string" || [...key].length < 1 || [...key].length > 255)
    throw new RequestRefusedError("idempotencyKey: 1 to 255 characters");
}

/** An operation was added to a transaction that was sent already (or is being sent): it would
 *  never reach the server, so it is an error. */
/** A comparison of a `check`: one of `eq`, `ne`, `gt`, `ge`, `lt`, `le`. */
export type Cmp<T> = [NonNullable<T>] extends [Ref<unknown> | boolean]
  ? AtLeastOne<{ eq?: T | FieldOf; ne?: T | FieldOf }>
  : AtLeastOne<{
      eq?: T | FieldOf;
      ne?: T | FieldOf;
      gt?: T | FieldOf;
      ge?: T | FieldOf;
      lt?: T | FieldOf;
      le?: T | FieldOf;
    }>;
/** `C` with at least one of its members present: an empty comparison is a 422 on the server
 *  (OliviaDB/oliviadb#361), so it does not compile. */
type AtLeastOne<C> = { [K in keyof C]-?: Required<Pick<C, K>> & Partial<Omit<C, K>> }[keyof C];
/** Capability brand symbol for transaction `check` preconditions on generated path types. */
const CHECK: unique symbol = Symbol("oliviadb.check");
export { CHECK };

/** A node on which a transaction may `check` field values: `W` is its conditions' type (the
 *  fields the profile shows, each a value or a `Cmp`). */
export interface CanCheck<M, W> extends NodePath<M> {
  readonly [CHECK]: W;
}

/** A value an `updateAs` bound to a name: usable as the key of a later `insertBound` of the same
 *  transaction, and read from the answer with `valueOf`. */
export class Bound {
  /** @internal */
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
  /** The value in a transaction's answer (a number, or a decimal's text), once it is sent. */
  valueIn(w: Written): unknown {
    return w.values[this.op]?.[this.field];
  }
}

/**
 * An operation of a transaction whose `returning` values are read as the model `M` after the commit:
 * `h.in(written)` (OliviaDB/oliviadb#320). `update(p, patch, { returning: true })` makes one; reading
 * it from an answer that has no values (no `returning`) throws.
 */
export class Returning<M> {
  /** Zero-based index of the operation in the transaction whose returned fields this handle decodes. */
  readonly op: number;
  private readonly type: ModelType<M>;
  private readonly path: string;
  constructor(op: number, type: ModelType<M>, path: string) {
    this.op = op;
    this.type = type;
    this.path = path;
  }
  /** The node as the update left it, as the generated model (a decimal as its type, not text). */
  in(w: Written): M {
    if (w.resultsOmitted)
      throw new DecodeError("the write is committed but the server left its results out: read the node back");
    const values = w.values[this.op];
    if (values === undefined || Object.keys(values).length === 0)
      throw new DecodeError(`operation ${this.op} answered no values (give returning: true to the update)`);
    const parts = (w.paths[this.op] ?? this.path).split("/").pop()!.split("~")[0].split(",");
    const key: Json = {};
    Object.values(this.type.key).forEach((def, i) => {
      key[def.name] = decodeURIComponent(parts[i] ?? "");
    });
    try {
      return decode(this.type, {
        type: typeName(this.type.type),
        path: w.paths[this.op] ?? this.path,
        key,
        fields: values,
        layout: this.type.layout,
      });
    } catch (error) {
      throw committedUnreadable(error, w.version); // the write is done
    }
  }
}

/** Raised when a {@link Txn} method is called after `Db.txn` has already sealed and sent the transaction. */
export class TxnClosedError extends Error {
  constructor(message = "this transaction was already sent: an operation added now would never reach the server") {
    super(message);
    this.name = "TxnClosedError";
  }
}

/** The operations of one transaction, collected by `Db.txn`'s function. Once `Db.txn` sends
 *  it, the transaction is sealed: any later operation throws {@link TxnClosedError}. */
export class Txn {
  private readonly db: Db;
  /** Queued wire operations accumulated for this transaction. */
  readonly ops: Json[] = [];
  private sealed = false;
  private pending = 0;
  private readonly names = new Set<string>();
  /** The path and version of the nodes this run read itself: only such a version makes a run repeatable. */
  private readonly seen = new Set<string>();
  /** The number of the run of the function in `Db.txn` (1, 2, ... after each 412): a function
   *  that is run again sees it and must not repeat side effects. */
  readonly attempt: number;
  constructor(db: Db, attempt = 1) {
    this.db = db;
    this.attempt = attempt;
  }
  /** @internal Operations that were started and have not finished adding their writes. */
  get pendingCount(): number {
    return this.pending;
  }
  /** @internal Called by `Db.txn` when it sends the transaction (and when it is done with it). */
  seal(): void {
    this.sealed = true;
  }
  private async readNode<M>(p: CanGet<M>): Promise<{ model: M; version: bigint }> {
    const found = await this.db.getVersioned(p);
    this.seen.add(`${p.path.text}\n${found.version}`);
    return found;
  }
  /** @internal Whether another run can succeed where this one was refused: the version the refused
   *  operation states was read by this run, so the next run reads a newer one. */
  mayRunAgain(e: OliviaDbError): boolean {
    const guards = this.ops.map((op) => {
      const v = op.since ?? op.if_version;
      return v === undefined ? undefined : `${op.path as string}\n${v as string | number}`;
    });
    const i = e.problem.op_index;
    if (typeof i === "number" && i >= 0 && i < guards.length) {
      const g = guards[i];
      return g !== undefined && this.seen.has(g);
    }
    const stated = guards.filter((g) => g !== undefined);
    return stated.length > 0 && stated.every((g) => this.seen.has(g));
  }
  private push(op: Json): void {
    if (this.sealed) throw new TxnClosedError();
    this.ops.push(op);
  }
  /** Read a node now; its version is what `unchangedSince` takes. The read is **not part of the
   *  transaction**: it is the newest version at this moment, and the commit does not depend on it
   *  unless the function gives the version to `unchangedSince` (or uses `updateChecked`, which
   *  does). */
  get<M>(p: CanGet<M>): Promise<{ model: M; version: bigint }> {
    return this.readNode(p);
  }
  /** `get` whose node is part of the transaction: the commit fails with a 412 when the node changed
   *  after this read (`unchangedSince` the version returned, spec `sdk-dsl.md` 3), and `Db.txn` then
   *  runs the function again. What is under the node is not covered: `unchangedSinceAggregate` covers it. */
  async read<M>(p: CanGet<M>): Promise<{ model: M; version: bigint }> {
    if (this.sealed) throw new TxnClosedError();
    this.pending++;
    try {
      const found = await this.get(p);
      this.unchangedSince(p, found.version);
      return found;
    } finally {
      this.pending--;
    }
  }
  /** Queue an insert of `n` into collection `c` in this transaction. */
  insert<M, N>(c: CanInsert<M, N>, n: NoInfer<N>, o: { position?: Position } = {}): void {
    const [path, body] = insertOp(c, n, o.position);
    this.push({ op: "insert", path: path.text, ...body });
  }
  /**
   * An update. `where` (the node as it is), `after` (as the update leaves it), `ifVersion` (it has not
   * changed since; `scope: "aggregate"`: nor anything below it) and `returning` (`true` or field names:
   * their values after the update are in `Written.values`) are checked by the server in this transaction
   * with no read before it (spec native-protocol.md 4.11). A refusal is a `ConditionFailedError` or a
   * `StaleRecordError`; the condition names are in `conditionName`.
   */
  update<M, P extends PatchOf<object, object>>(p: CanUpdate<M, P>, patch: NoInfer<P>, g: Guards = {}): Returning<M> {
    const path = stablePath(p).text;
    this.push({ op: "update", path, ...patchBody(p.type, patch), ...guardsBody(p.type, g) });
    return new Returning<M>(this.ops.length - 1, p.type, path);
  }
  /** A delete; `where`, `ifVersion` and `scope` as for `update` (a delete has no `after` or `returning`). */
  delete<M>(
    p: CanDelete<M>,
    o: { ifExists?: boolean } & Pick<Guards, "where" | "require" | "ifVersion" | "scope"> = {},
  ): void {
    const path = stablePath(p).text;
    const { ifExists, ...g } = o;
    this.push({ op: "delete", path, ...(ifExists ? { if_exists: true } : {}), ...guardsBody(p.type, g) });
  }
  /**
   * A precondition on field values: the transaction fails with 412 (and is not run again, it
   * would fail again) when a field differs. Unlike `unchangedSince` it ignores changes of other
   * fields. Each field is a value or a comparison (`{ ge: 0 }`).
   */
  check<M, W extends object>(p: CanCheck<M, W>, where: NoInfer<W>): void {
    this.push({ op: "check", path: p.path.text, where: whereBody(p.type, where, "check") });
  }
  /** An update whose `add` of one field is bound to `name` (letters, digits, `_`) for later
   *  operations of this transaction; the new value is `bound.valueIn(answer)`. */
  updateAs<M, P extends PatchOf<object, object>>(
    p: CanUpdate<M, P>,
    patch: NoInfer<P>,
    name: string,
    field: string,
  ): Bound {
    const body = patchBody(p.type, patch);
    const add = (body.add ?? {}) as Json;
    const def = p.type.fields[field];
    const wire = def ? def.name : field;
    if (!(wire in add)) throw new RequestRefusedError(`updateAs: the patch has no add of ${field}`);
    this.push({ op: "update", path: stablePath(p).text, ...body, as: { [name]: wire } });
    this.names.add(name);
    return new Bound(name, this.ops.length - 1, wire);
  }
  /** An update when the node exists, an insert when it does not (`Written.op` of the transaction's
   *  answer: `ops[i]`). */
  put<M, N>(c: CanPut<M, N>, n: NoInfer<N>): void {
    const [path, body] = putOp(c, n);
    this.push({ op: "put", path: path.text, ...body });
  }

  /** An insert whose key (one integer or decimal key part) is a value bound by `updateAs`
   *  earlier in this transaction; the new node's own key part is replaced by it. */
  insertBound<M, N>(c: CanInsert<M, N>, b: Bound, n: NoInfer<N>): void {
    if (!this.names.has(b.name)) throw new RequestRefusedError(`$${b.name} is not bound in this transaction`);
    const [, body] = insertOp(c, n, undefined);
    this.push({ op: "insert", path: c.path.level(`$${b.name}`).text, ...body });
  }
  /** The transaction applies only if the node is as it was at version `v` (412 otherwise). */
  unchangedSince<M>(p: NodePath<M>, v: Version): void {
    this.push({ op: "unchanged", path: p.path.text, since: toJson(asVersion(v)) });
  }
  /** The transaction applies only if the node **and everything under it** is as it was at version `v`: a
   *  child added, changed or removed since is a change (412). The server refuses it under a profile with
   *  `rows` rules in the aggregate and above 100,000 nodes. */
  unchangedSinceAggregate<M>(p: NodePath<M>, v: Version): void {
    this.push({ op: "unchanged", path: p.path.text, since: toJson(asVersion(v)), scope: "aggregate" });
  }
  /**
   * Read the node, give its model to `f` to change, and write back the fields `f` changed, on
   * the condition that the node is unchanged since the read (a 412 runs the transaction again).
   *
   * `f` may change only what an update can write: the fields the patch type `P` grants (the other
   * properties of `m` are `readonly`, so `m.status = ...` does not compile when the profile does
   * not grant it). A change to a key, a path or a child listing cannot be expressed as an update
   * and throws `RequestRefusedError` instead of being dropped. An optional field set to `null`
   * (or `undefined`) is cleared; a required one set to `undefined` throws.
   */
  async updateChecked<M, P>(p: CanGet<M> & CanUpdate<M, P>, f: (m: Editable<M, P>) => M | void): Promise<void> {
    if (this.sealed) throw new TxnClosedError();
    this.pending++;
    try {
      await this.updateCheckedNow(p, f);
    } finally {
      this.pending--;
    }
  }

  private async updateCheckedNow<M, P>(p: CanGet<M> & CanUpdate<M, P>, f: (m: M) => M | void): Promise<void> {
    stablePath(p);
    const { model, version } = await this.readNode(p);
    const before = encodeFields(p.type.decl, pick(model, p.type.writable));
    const copy = structuredCloneModel(model);
    const after = (f(copy) ?? copy) as Record<string, unknown>;
    const original = model as Record<string, unknown>;
    // What `f` changed outside the writable fields, or added, cannot be written by an update.
    for (const prop of new Set([...Object.keys(original), ...Object.keys(after)])) {
      if (p.type.writable.includes(prop)) continue;
      if (!sameValue(original[prop], after[prop]))
        throw new RequestRefusedError(
          `updateChecked: ${JSON.stringify(prop)} cannot be changed by an update (a key, a path, a child listing or a field the profile does not show); the change would have been dropped`,
        );
    }
    const now = encodeFields(p.type.decl, pick(after, p.type.writable));
    for (const prop of p.type.writable) {
      const def = p.type.decl[prop];
      if (def && !def.cases && original[prop] !== undefined && after[prop] === undefined) {
        if (!def.optional)
          throw new RequestRefusedError(`updateChecked: ${def.name} is required and cannot be removed`);
        now[def.name] = null; // an optional field the function removed is cleared (OliviaDB/oliviadb#338)
      }
    }
    const changed = Object.fromEntries(
      Object.entries(now).filter(([k, x]) => JSON.stringify(before[k]) !== JSON.stringify(x)),
    );
    this.unchangedSince(p, version);
    if (Object.keys(changed).length > 0) this.push({ op: "update", path: p.path.text, fields: changed });
  }
}

/** The model `updateChecked`'s function gets: the fields the patch type grants can be assigned,
 *  the others are `readonly`. */
export type Editable<M, P> = Readonly<Omit<M, GrantedKeys<M, P>>> & Pick<M, GrantedKeys<M, P>>;
type GrantedKeys<M, P> =
  P extends PatchOf<infer S, infer A> ? keyof M & (keyof NonNullable<S> | keyof NonNullable<A>) : never;

function sameValue(a: unknown, b: unknown): boolean {
  const j = (x: unknown) =>
    JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? `${v}n` : (v as unknown))) ?? "undefined";
  return j(a) === j(b);
}

function pick(m: unknown, props: readonly string[]): Record<string, unknown> {
  const o = m as Record<string, unknown>;
  return Object.fromEntries(props.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}

/** A copy of a model that `updateChecked`'s function may change: its fields copied, values
 *  (immutable classes) shared. */
function structuredCloneModel<M>(m: M): M {
  const copy = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(copy)
      : x && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype
        ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, copy(v)]))
        : x;
  return copy(m) as M;
}

brandErrors({ DecodeError, InvalidCursorError, SchemaMismatchError, RequestRefusedError, NeedLayout, TxnClosedError });
