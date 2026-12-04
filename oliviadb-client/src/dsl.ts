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
 * lacks or shows masked is a DecodeError naming it, never a default.
 */

import { OliviaDbClient, OliviaDbError, type Json, type U64 } from "./index.ts";

// ---- errors ----

/** An answer the generated code cannot read as its model (a field missing or of another type). */
export class DecodeError extends Error {
  override readonly name = "DecodeError";
}

/** A node written with a layout that conflicts with the generated code's: another type under the
 *  same field number, or a layout the connection cannot describe. */
export class SchemaMismatchError extends Error {
  override readonly name = "SchemaMismatchError";
}

// ---- values ----

/** An exact decimal (`decimal(p,s)`): `unscaled × 10^-scale`. */
export class Decimal {
  readonly unscaled: bigint;
  readonly scale: number;
  constructor(unscaled: bigint, scale: number) {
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
  neg(): Decimal {
    return new Decimal(-this.unscaled, this.scale);
  }
  add(o: Decimal): Decimal {
    const s = Math.max(this.scale, o.scale);
    return new Decimal(this.at(s) + o.at(s), s);
  }
  /** Equal values, whatever their scales (`1.50` equals `1.5`). */
  equals(o: Decimal): boolean {
    const s = Math.max(this.scale, o.scale);
    return this.at(s) === o.at(s);
  }
  toString(): string {
    const neg = this.unscaled < 0n;
    let d = (neg ? -this.unscaled : this.unscaled).toString();
    if (this.scale > 0) {
      d = d.padStart(this.scale + 1, "0");
      d = `${d.slice(0, d.length - this.scale)}.${d.slice(d.length - this.scale)}`;
    }
    return neg ? `-${d}` : d;
  }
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

/** A calendar date (`date`): days since 1970-01-01. */
export class PlainDate {
  readonly days: number;
  constructor(days: number) {
    this.days = days;
  }
  static of(y: number, m: number, d: number): PlainDate {
    return new PlainDate(daysFromCivil(y, m, d));
  }
  /** `YYYY-MM-DD`. */
  static parse(s: string): PlainDate {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) throw new DecodeError(`date ${JSON.stringify(s)}`);
    return PlainDate.of(+m[1], +m[2], +m[3]);
  }
  equals(o: PlainDate): boolean {
    return this.days === o.days;
  }
  toString(): string {
    const [y, m, d] = civilFromDays(this.days);
    return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
  }
  toJSON(): string {
    return this.toString();
  }
}

/** An instant in UTC (`timestamp`): microseconds since 1970-01-01T00:00:00Z. */
export class Instant {
  readonly micros: bigint;
  constructor(micros: bigint) {
    this.micros = micros;
  }
  /** `YYYY-MM-DDTHH:MM:SS[.f{1,6}]Z`, the form the network API shows (it writes six digits). */
  static parse(s: string): Instant {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/.exec(s);
    if (!m) throw new DecodeError(`timestamp ${JSON.stringify(s)}`);
    const day = BigInt(PlainDate.parse(m[1]).days);
    const secs = day * 86400n + BigInt(+m[2] * 3600 + +m[3] * 60 + +m[4]);
    return new Instant(secs * 1_000_000n + BigInt((m[5] ?? "").padEnd(6, "0")));
  }
  equals(o: Instant): boolean {
    return this.micros === o.micros;
  }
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
    return `${new PlainDate(Number(days)).toString()}T${t}.${us.toString().padStart(6, "0")}Z`;
  }
  toJSON(): string {
    return this.toString();
  }
}

/** A reference field (`ref T`): the target's levels below where the reference starts, as the
 *  network API shows them (`""`: none). */
export class Ref<T> {
  readonly text: string;
  declare readonly target?: T;
  constructor(text: string) {
    this.text = text;
  }
  isNone(): boolean {
    return this.text === "";
  }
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

/** A key part's text in a path (before percent-encoding). */
export function keyText(v: unknown): string {
  const j = toJson(v);
  return typeof j === "string" ? j : JSON.stringify(j);
}

/** How a field's JSON value becomes the model's value (`undefined`: not of the type). */
export interface Conv<T> {
  from(v: unknown): T | undefined;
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
  ref<T>(): Conv<Ref<T>> {
    return { from: (v) => (typeof v === "string" ? new Ref<T>(v) : undefined) };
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
  /** A discriminator: its cases' fields by member. */
  readonly cases?: Readonly<Record<string, Readonly<Record<string, FieldDef>>>>;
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
  /** Phantom: the model's type. */
  readonly model?: M;
}

const typeName = (tpath: string) => tpath.slice(tpath.lastIndexOf("/") + 1);

function nodeName(v: Json): string {
  return typeof v.type === "string" ? v.type : "?";
}

function readField(v: Json, where: Json, def: FieldDef, required: boolean): unknown {
  const x = where[def.name];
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

/** Whether a value written as type `written` reads as type `model` under the same field number:
 *  the same type, an enum the model's widens (every member, name and stored value, still there),
 *  or a reference (its value is the target's path either way). */
export function compatible(written: string, model: string): boolean {
  if (written === model) return true;
  let w: Json, m: Json;
  try {
    w = JSON.parse(written) as Json;
    m = JSON.parse(model) as Json;
  } catch {
    return false;
  }
  if (Array.isArray(w.enum) && Array.isArray(m.enum)) {
    const me = m.enum as Json[];
    return (w.enum as Json[]).every((a) => me.some((b) => a.name === b.name && a.value === b.value));
  }
  return w.ref !== undefined && m.ref !== undefined;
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
  const had = (v.fields ?? {}) as Json;
  const out: Json = {};
  for (const [no, name, ty] of mt.numbered) {
    const w = written.find((x) => x[0] === no);
    if (w) {
      if (!compatible(w[2], ty))
        throw new SchemaMismatchError(
          `${mt.type}.${name} (field ${no}): the node was written with layout ${got}, where the field is ${w[2]}; the generated code has ${ty}`,
        );
      if (had[w[1]] !== undefined) out[name] = had[w[1]];
    } else {
      out[name] = had[name] !== undefined ? had[name] : defaultOf(ty);
    }
  }
  return { ...v, fields: out, layout: mt.layout };
}

/** The model of a node in the network API's node form: checked to be of the type, and read by
 *  the layout the generated code knows (a node of another layout through `adapt`). */
export function decode<M>(mt: ModelType<M>, node: Json, layouts?: Layouts): M {
  const got = nodeName(node);
  if (got !== typeName(mt.type)) throw new DecodeError(`a ${got} node where the generated code reads ${mt.type}`);
  const v = adapt(mt, node, layouts);
  const out: Record<string, unknown> = {};
  const key = (v.key ?? {}) as Json;
  for (const [prop, def] of Object.entries(mt.key)) {
    if (!(def.name in key)) throw new DecodeError(`${got}.${def.name}: the answer has no key part ${def.name}`);
    out[prop] = readField(v, key, def, true);
  }
  if (mt.twin && typeof key["~"] === "string") out.ordinal = key["~"];
  readFields(v, mt.fields, out, true);
  const kids = v.children as Record<string, Json[]> | undefined;
  if (Object.keys(mt.children).length > 0) {
    out.isTree = kids !== undefined;
    if (kids)
      for (const [prop, [t, m]] of Object.entries(mt.children))
        out[prop] = (kids[t] ?? []).map((c) => decode(m(), c, layouts));
  }
  return out as M;
}

/** Fields of an object of the language's names as the network API's `fields` (variant cases
 *  with their discriminator). */
export function encodeFields(
  defs: Readonly<Record<string, FieldDef>>,
  o: Record<string, unknown>,
  out: Json = {},
): Json {
  for (const [prop, x] of Object.entries(o)) {
    if (x === undefined) continue;
    const def = defs[prop];
    if (!def) continue;
    if (def.cases) {
      const c = x as Record<string, unknown>;
      const member = c[prop] as string;
      out[def.name] = member;
      encodeFields(def.cases[member] ?? {}, c, out);
    } else out[def.name] = toJson(x);
  }
  return out;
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
  readonly text: string;
  private constructor(text: string) {
    this.text = text;
  }
  static root(aggregate: string): Path {
    return new Path(enc(aggregate));
  }
  /** A node's level: its key parts (each a value of the key part's type). */
  key(...parts: unknown[]): Path {
    return this.level(parts.map((p) => enc(keyText(p))).join(","));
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
  toString(): string {
    return this.text;
  }
}

/** How a path names a twin: by its ordinal (stable) or as the n-th with that key now. */
export type Twin = { ord: string } | { at: number };

/** The suffix a twin adds to its level. */
export function twinSuffix(t: Twin): string {
  return "ord" in t ? `~${enc(t.ord)}` : `@${t.at}`;
}

/** Where an insert puts a new twin among the twins with its key. */
export type Position = "last" | "first" | { before: string } | { after: string };

/** Grants. Generated path classes carry the brand of each operation the profile they were
 *  generated for grants (every one without `--profile`): an operation it does not grant does
 *  not type-check. */
export const GET: unique symbol = Symbol("oliviadb.get");
export const TREE: unique symbol = Symbol("oliviadb.tree");
export const LIST: unique symbol = Symbol("oliviadb.list");
export const INSERT: unique symbol = Symbol("oliviadb.insert");
export const UPDATE: unique symbol = Symbol("oliviadb.update");
export const DELETE: unique symbol = Symbol("oliviadb.delete");
export const WATCH: unique symbol = Symbol("oliviadb.watch");

/** A path to one node of a type. */
export class NodePath<M> {
  readonly path: Path;
  readonly type: ModelType<M>;
  constructor(path: Path, type: ModelType<M>) {
    this.path = path;
    this.type = type;
  }
  toString(): string {
    return this.path.text;
  }
}

/** The nodes of one type under one parent (or an aggregate's roots); `N` is what an insert takes. */
export class CollPath<M, N> {
  readonly path: Path;
  readonly type: ModelType<M>;
  declare readonly newNode?: N;
  constructor(path: Path, type: ModelType<M>) {
    this.path = path;
    this.type = type;
  }
  toString(): string {
    return this.path.text;
  }
}

export interface CanGet<M> extends NodePath<M> {
  readonly [GET]: true;
}
export interface CanTree<M> extends CanGet<M> {
  readonly [TREE]: true;
}
/** `P`: the patch type of the node's type under the profile. */
export interface CanUpdate<M, P> extends NodePath<M> {
  readonly [UPDATE]: P;
}
export interface CanDelete<M> extends NodePath<M> {
  readonly [DELETE]: true;
}
export interface CanList<M> extends CollPath<M, unknown> {
  readonly [LIST]: true;
}
export interface CanInsert<M, N> extends CollPath<M, N> {
  readonly [INSERT]: true;
}

/** A path whose changes the profile lets watch; `C` is the union of its changes' nodes
 *  (`{ type, node }`: the watched type and the types under it). */
export interface CanWatch<C> {
  readonly [WATCH]: C;
  readonly path: Path;
  /** The types a change may be of: by type name, the name the change carries and the model. */
  watchTypes(): Readonly<Record<string, readonly [string, ModelType<unknown>]>>;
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
  version: bigint;
  before?: C;
  after?: C;
}

/** A batch of the change stream and the position after it. */
export interface Changes<C> {
  changes: Change<C>[];
  position: string;
}

/** A change record in the HTTP JSON form: each side decoded as a node of the record's type,
 *  key and layout (the layout of the version shown last). */
export function changeOf<C>(
  v: Json,
  types: Readonly<Record<string, readonly [string, ModelType<unknown>]>>,
  layouts?: Layouts,
): Change<C> {
  const t = types[textOf(v.type)];
  if (!t) throw new DecodeError(`a change of type ${textOf(v.type)}, which the generated code does not know`);
  const side = (s: string): C | undefined => {
    const f = v[s];
    if (!f || typeof f !== "object") return undefined;
    const node = { type: v.type, path: v.path, key: v.node_key, fields: f, layout: v.layout };
    return { type: t[0], node: decode(t[1], node as Json, layouts) } as C;
  };
  const op = v.op;
  if (op !== "insert" && op !== "replace" && op !== "delete") throw new DecodeError(`change op ${String(op)}`);
  const c: Change<C> = {
    key: textOf(v.key),
    position: textOf(v.position),
    path: textOf(v.path),
    type: textOf(v.type),
    op,
    version: versionOf(v),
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
  get(path: string, params?: Record<string, string>): Promise<RowsLike>;
  lookup(index: string, params?: Record<string, string>): Promise<RowsLike>;
  search(aggregate: string, body: Json): Promise<RowsLike>;
  changes(paths: string[], from: string): AsyncGenerator<{ toJson(): Json }>;
  /** The fields of a writer layout a descriptor of the connection described. */
  layoutFields?(id: string): LayoutFields | undefined;
  txn(body: Json): Promise<[number, Json]>;
  write(method: string, path: string, body: Json): Promise<[number, Json]>;
}

interface NodeLike {
  readonly hit: string | undefined;
  readonly parent: string | undefined;
  readonly score: number | undefined;
  toJson(parent: string, defaults: boolean): Json;
}

/** The rows of a native answer (`Rows`). */
export interface RowsLike {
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
  throw new OliviaDbError(st, v);
}

type Hit = { path: string; record: string; root: Json | undefined };

class Conn {
  private readonly http?: OliviaDbClient;
  private readonly native?: NativeConn;
  constructor(c: OliviaDbClient | NativeConn) {
    if (c instanceof OliviaDbClient) this.http = c;
    else this.native = c;
  }

  /** A node, tree or listing as the network API's JSON (rows given in that form). */
  async read(path: Path, params: Record<string, string>, listing: boolean): Promise<Json> {
    if (this.http) return this.http.request("GET", `/v1/aggregates/${path.text}${query(params)}`);
    return (await this.native!.get(path.text, params)).toJson(listing);
  }

  async write(method: string, path: Path, body: Json): Promise<Json> {
    if (this.http) return this.http.request(method, `/v1/aggregates/${path.text}`, body);
    return checked(await this.native!.write(method, path.text, body));
  }

  async txn(body: Json): Promise<Json> {
    if (this.http) return this.http.request("POST", "/v1/txn", body);
    return checked(await this.native!.txn(body));
  }

  /** A writer layout's fields: `GET /v1/layouts/{id}` over HTTP, the connection's descriptors
   *  over the native protocol; null when neither knows it. */
  async layoutFields(id: string): Promise<LayoutFields | null> {
    if (this.native) return this.native.layoutFields?.(id) ?? null;
    try {
      const v = await this.http!.request<{ fields?: Json[] }>("GET", `/v1/layouts/${enc(id)}`);
      return (v.fields ?? []).map((f) => [Number(f.number), textOf(f.name), textOf(f.type)] as const);
    } catch (e) {
      if (e instanceof OliviaDbError && e.status === 404) return null;
      throw e;
    }
  }

  async changes(paths: string[], from: string, limit?: number): Promise<Json> {
    if (!this.http)
      throw new Error("a batch of the change stream is an HTTP request; over the native protocol use watchStream");
    const q = [...paths.map((p) => `path=${enc(p)}`), `from=${enc(from)}`];
    if (limit !== undefined) q.push(`limit=${limit}`);
    return this.http.request("GET", `/v1/changes?${q.join("&")}`);
  }

  async *stream(paths: string[], from: string): AsyncGenerator<Json> {
    if (!this.native)
      throw new Error("the change stream as it comes needs the native protocol; over HTTP read batches with watch");
    for await (const c of this.native.changes(paths, from)) yield c.toJson();
  }

  async lookup(index: string, key: string): Promise<Hit[]> {
    if (this.http) {
      const v = await this.http.request<{ results?: Json[] }>("GET", `/v1/lookup/${enc(index)}${query({ key })}`);
      return (v.results ?? []).map((h) => ({
        path: textOf(h.path),
        record: textOf(h.record),
        root: h.root && typeof h.root === "object" ? (h.root as Json) : undefined,
      }));
    }
    const out: Hit[] = [];
    for (const e of (await this.native!.lookup(index, { key })).entries()) {
      if ("node" in e) {
        const root = e.node.toJson("", true);
        const record = String(root.path);
        out.push({ path: e.node.hit ?? record, record, root });
      } else out.push({ path: e.hitPath, record: e.path, root: undefined });
    }
    return out;
  }

  async search(aggregate: string, body: Json): Promise<Array<[Json, number]>> {
    if (this.http) {
      const v = await this.http.request<{ results?: Json[] }>("POST", `/v1/search/${enc(aggregate)}`, body);
      return (v.results ?? []).map((h) => [h, typeof h.score === "number" ? h.score : 0]);
    }
    return (await this.native!.search(aggregate, body))
      .nodes()
      .map((n) => [n.toJson(n.parent ?? "", true), n.score ?? 0] as [Json, number]);
  }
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
  return writeBody(
    encodeFields(t.decl, (p.set ?? {}) as Record<string, unknown>),
    encodeFields(t.decl, (p.add ?? {}) as Record<string, unknown>),
  );
}

function insertOp<M, N>(c: CollPath<M, N>, n: N, position?: Position): [Path, Json] {
  const o = n as Record<string, unknown>;
  const keys = Object.keys(c.type.key);
  const level = keys.length ? keys.map((k) => enc(keyText(o[k]))).join(",") : undefined;
  const rest = Object.fromEntries(Object.entries(o).filter(([k]) => !(k in c.type.key)));
  const body: Json = { fields: encodeFields(c.type.decl, rest) };
  if (position !== undefined && position !== "last")
    body.position =
      position === "first"
        ? "first"
        : "before" in position
          ? { before: `${level ?? ""}~${position.before}` }
          : { after: `${level ?? ""}~${position.after}` };
  return [level === undefined ? c.path : c.path.level(level), body];
}

/** A write's answer. */
export interface Written {
  version: bigint;
  /** The written node's path, when the answer names it (an insert: a twin's path carries the
   *  ordinal the server gave it). */
  path?: string;
}

function written(v: Json): Written {
  const w: Written = { version: versionOf(v) };
  if (typeof v.path === "string") w.path = v.path;
  return w;
}

export interface GetOptions {
  /** With the node's subtree (each listing the profile grants). */
  tree?: boolean;
  /** At most this many children of every listing in the subtree. */
  each?: number;
  /** At a version. */
  asOf?: U64;
}

export interface ListOptions {
  /** Start after this key (its first parts: a value or an array of values) or a page's `next`
   *  given as `{ next }`. */
  after?: unknown;
  to?: unknown;
  prefix?: unknown;
  limit?: number;
  asOf?: U64;
}

/** One page of a listing. */
export interface Page<M> {
  nodes: M[];
  /** Give it as `after: { next }` for the next page; undefined after the last. */
  next: string | undefined;
  version: bigint;
}

function cursor(k: unknown): string {
  if (k && typeof k === "object" && "next" in k && typeof k.next === "string") return k.next;
  return (Array.isArray(k) ? k : [k]).map((p) => enc(keyText(p))).join(",");
}

function listParams(o: ListOptions): Record<string, string> {
  const p: Record<string, string> = {};
  if (o.after !== undefined) p.after = cursor(o.after);
  if (o.to !== undefined) p.to = cursor(o.to);
  if (o.prefix !== undefined) p.prefix = cursor(o.prefix);
  if (o.limit !== undefined) p.limit = String(o.limit);
  if (o.asOf !== undefined) p.as_of = String(o.asOf);
  return p;
}

function getParams(o: GetOptions): Record<string, string> {
  const p: Record<string, string> = {};
  if (o.tree) p.tree = "true";
  if (o.each !== undefined) p.each = String(o.each);
  if (o.asOf !== undefined) p.as_of = String(o.asOf);
  return p;
}

/** A lookup through a `unique` index: the record's root, or undefined. */
export class Unique<R> {
  readonly kind = "unique";
  readonly index: string;
  readonly key: string;
  readonly root: ModelType<R>;
  constructor(index: string, parts: unknown[], root: ModelType<R>) {
    this.index = index;
    this.key = parts.map((p) => enc(keyText(p))).join(",");
    this.root = root;
  }
}

/** A lookup through an index that is not unique: every node found. */
export class Many<R> {
  readonly kind = "many";
  readonly index: string;
  readonly key: string;
  readonly root: ModelType<R>;
  constructor(index: string, parts: unknown[], root: ModelType<R>) {
    this.index = index;
    this.key = parts.map((p) => enc(keyText(p))).join(",");
    this.root = root;
  }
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
  readonly aggregate: string;
  /** Hit types by type name: the name the hit carries and the model. */
  readonly hits: Readonly<Record<string, readonly [string, ModelType<unknown>]>>;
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

/** A typed database over HTTP (OliviaDbClient) or the native protocol (NativeClient). Create one
 *  per process over a shared client and use it from every request handler: requests in flight at
 *  once each get their own answer. The argument of a `txn` callback collects one transaction and
 *  is sent when the callback returns: use it only inside the callback. */
export class Db {
  private readonly conn: Conn;
  constructor(client: OliviaDbClient | NativeConn) {
    this.conn = new Conn(client);
  }

  /** Writer layouts fetched so far, by id (null: the connection does not know it). */
  private readonly layouts = new Map<string, LayoutFields | null>();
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

  private async readOne<M>(p: CanGet<M>, o: GetOptions): Promise<{ model: M; version: bigint }> {
    const v = await this.conn.read(p.path, getParams(o), false);
    return { model: await this.decoded((l) => decode(p.type, v, l)), version: versionOf(v) };
  }

  /** A page of a listing. */
  async list<M>(c: CanList<M>, o: ListOptions = {}): Promise<Page<M>> {
    const v = await this.conn.read(c.path, listParams(o), true);
    return {
      nodes: await this.decoded((l) => ((v.nodes ?? []) as Json[]).map((n) => decode(c.type, n, l))),
      next: typeof v.next === "string" ? v.next : undefined,
      version: versionOf(v),
    };
  }

  /** The records an index finds: a unique index's root or undefined, another's hits. */
  lookup<R>(k: Unique<R>): Promise<R | undefined>;
  lookup<R>(k: Many<R>): Promise<LookupHit<R>[]>;
  async lookup<R>(k: Unique<R> | Many<R>): Promise<R | undefined | LookupHit<R>[]> {
    const hits = await this.conn.lookup(k.index, k.key);
    const root = (r: Json | undefined, l: Layouts) => (r === undefined ? undefined : decode(k.root, r, l));
    if (k.kind === "many")
      return this.decoded((l) => hits.map((h) => ({ path: h.path, record: h.record, root: root(h.root, l) })));
    const h = hits[0];
    if (!h) return undefined;
    if (!h.root) throw new DecodeError(`${h.record}: the profile does not show the record's root`);
    const r = h.root;
    return this.decoded((l) => root(r, l));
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

  async insert<M, N>(c: CanInsert<M, N>, n: NoInfer<N>, o: { position?: Position } = {}): Promise<Written> {
    const [path, body] = insertOp(c, n, o.position);
    return written(await this.conn.write("POST", path, body));
  }

  async update<M, P extends PatchOf<object, object>>(p: CanUpdate<M, P>, patch: NoInfer<P>): Promise<Written> {
    return written(await this.conn.write("PATCH", p.path, patchBody(p.type, patch)));
  }

  /** `ifExists`: a missing node deletes nothing instead of answering 404 (in a transaction). */
  async delete<M>(p: CanDelete<M>, o: { ifExists?: boolean } = {}): Promise<Written> {
    if (o.ifExists) {
      const v = await this.conn.txn({ ops: [{ op: "delete", path: p.path.text, if_exists: true }] });
      return written(v);
    }
    return written(await this.conn.write("DELETE", p.path, {}));
  }

  /**
   * One batch of the change stream under the paths (`GET /v1/changes`, HTTP): the changes after
   * `from` (`start`, `now` (the default) or a record's position) up to `limit`, and the position
   * after them. The native protocol streams changes instead: `watchStream`.
   */
  async watch<C>(paths: CanWatch<C> | CanWatch<C>[], o: { from?: string; limit?: number } = {}): Promise<Changes<C>> {
    const ws = Array.isArray(paths) ? paths : [paths];
    const v = await this.conn.changes(
      ws.map((w) => w.path.text),
      o.from ?? "now",
      o.limit,
    );
    const types = Object.assign({}, ...ws.map((w) => w.watchTypes())) as Record<
      string,
      readonly [string, ModelType<unknown>]
    >;
    const changes = await this.decoded((l) => ((v.changes ?? []) as Json[]).map((c) => changeOf<C>(c, types, l)));
    return { changes, position: textOf(v.position) };
  }

  /** The changes as they come, over the native protocol's change stream, until the iteration
   *  stops (the stream is then cancelled). Over HTTP, read batches with `watch`. */
  async *watchStream<C>(paths: CanWatch<C> | CanWatch<C>[], o: { from?: string } = {}): AsyncGenerator<Change<C>> {
    const ws = Array.isArray(paths) ? paths : [paths];
    const types = Object.assign({}, ...ws.map((w) => w.watchTypes())) as Record<
      string,
      readonly [string, ModelType<unknown>]
    >;
    for await (const c of this.conn.stream(
      ws.map((w) => w.path.text),
      o.from ?? "now",
    ))
      yield await this.decoded((l) => changeOf<C>(c, types, l));
  }

  /** A node of any type, by an untyped path. */
  async getUntyped(p: Path, o: { tree?: boolean; asOf?: U64 } = {}): Promise<Node> {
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

  /**
   * Operations as one transaction, all or none: `f` collects them (reads in it are sent at
   * once), then they are sent as one `POST /v1/txn`. An answer 412 (a precondition of
   * `unchangedSince` or `updateChecked` failed) runs `f` again, at most TXN_RETRIES times.
   */
  async txn(f: (t: Txn) => void | Promise<void>): Promise<Written> {
    let last: unknown;
    for (let i = 0; i <= TXN_RETRIES; i++) {
      const t = new Txn(this);
      await f(t);
      try {
        return written(await this.conn.txn({ ops: t.ops }));
      } catch (e) {
        if (!(e instanceof OliviaDbError && e.status === 412)) throw e;
        last = e;
      }
    }
    throw last;
  }
}

/** The operations of one transaction, collected by `Db.txn`'s function. */
export class Txn {
  private readonly db: Db;
  readonly ops: Json[] = [];
  constructor(db: Db) {
    this.db = db;
  }
  /** Read a node now; its version is what `unchangedSince` takes. */
  get<M>(p: CanGet<M>): Promise<{ model: M; version: bigint }> {
    return this.db.getVersioned(p);
  }
  insert<M, N>(c: CanInsert<M, N>, n: NoInfer<N>, o: { position?: Position } = {}): void {
    const [path, body] = insertOp(c, n, o.position);
    this.ops.push({ op: "insert", path: path.text, ...body });
  }
  update<M, P extends PatchOf<object, object>>(p: CanUpdate<M, P>, patch: NoInfer<P>): void {
    this.ops.push({ op: "update", path: p.path.text, ...patchBody(p.type, patch) });
  }
  delete<M>(p: CanDelete<M>, o: { ifExists?: boolean } = {}): void {
    this.ops.push(
      o.ifExists ? { op: "delete", path: p.path.text, if_exists: true } : { op: "delete", path: p.path.text },
    );
  }
  /** The transaction applies only if the node is as it was at version `v` (412 otherwise). */
  unchangedSince<M>(p: NodePath<M>, v: U64): void {
    this.ops.push({ op: "unchanged", path: p.path.text, since: toJson(BigInt(v)) });
  }
  /**
   * Read the node, give its model to `f` to change, and write back the fields `f` changed, on
   * the condition that the node is unchanged since the read (a 412 runs the transaction again).
   */
  async updateChecked<M, P>(p: CanGet<M> & CanUpdate<M, P>, f: (m: M) => M | void): Promise<void> {
    const { model, version } = await this.db.getVersioned(p);
    const before = encodeFields(p.type.decl, pick(model, p.type.writable));
    const copy = structuredCloneModel(model);
    const after = f(copy) ?? copy;
    const now = encodeFields(p.type.decl, pick(after, p.type.writable));
    const changed = Object.fromEntries(
      Object.entries(now).filter(([k, x]) => JSON.stringify(before[k]) !== JSON.stringify(x)),
    );
    this.unchangedSince(p, version);
    if (Object.keys(changed).length > 0) this.ops.push({ op: "update", path: p.path.text, fields: changed });
  }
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
