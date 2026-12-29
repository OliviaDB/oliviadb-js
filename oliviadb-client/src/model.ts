// SPDX-License-Identifier: Apache-2.0
/**
 * The application's own classes as the model (spec `sdk-model.md`): a class bound to a node of a
 * code-first schema is what the SDK reads, writes and returns. There is no second, generated model and
 * no path, layout or field number on a user's type.
 *
 * ```ts
 * import { aggregate, child, f, k, schema, t } from "@olivia-db/client/schema";
 * import { EntityDb, entity } from "@olivia-db/client/model";
 *
 * const customerNode = aggregate("Customer", {
 *   key: [k("id", t.string(32))],
 *   fields: { name: f(t.string(80)), balance: f(t.decimal(12, 2)) },
 * });
 * class Customer extends entity(customerNode) {}
 *
 * const db = await EntityDb.open(client, schema("shop", 1, { aggregates: [customerNode] }), [Customer]);
 * const customer = await db.repository(Customer).get(db.ref(Customer, "C1"));
 * customer.name = "Ann B.";
 * await db.save(customer);
 * ```
 */
import { committedUnreadable, type Outcome, outcomeOf } from "./outcome.ts";
import { brandErrors } from "./brand.ts";
import { Instant, PlainDate, DecodeError, InvalidCursorError, emptyKey, TXN_RETRIES, TxnClosedError } from "./dsl.ts";
export { InvalidCursorError, TxnClosedError } from "./dsl.ts";
import { NOT_A_CURSOR, readCursor, writeCursor, type ListingIdentity } from "./cursor.ts";
import {
  answerOf,
  ConditionFailedError,
  GoneError,
  NotFoundError,
  OliviaDbError,
  OutcomeUnknownError,
  StaleRecordError,
  UnavailableError,
} from "./index.ts";
import type { Json } from "./index.ts";
import { childNodes, discriminatorType, SchemaError } from "./schema.ts";
import type { ConditionDef, ExceptionClass, Field, Index, KeyPart, Node, Schema, ValueType } from "./schema.ts";
import { Cursor, Decimal, Version, decodeKeyPart, encodeKeyPart, parseJson } from "./v2.ts";

export { Cursor, Decimal, Version, Instant, PlainDate };

/** Options of `save`, `update` and `delete`. */
export interface IfVersion {
  /** Write only if the node was not written since this version, the one an earlier read showed. */
  ifVersion?: Version | string;
}

const CAPABILITIES = ["txn.returning", "read.fetch", "txn.idempotency-lookup"];
const GET_ALL = 100;
const KEYED_RESENDS = 3;

// ---- errors (6) ----

/**
 * A declared field or collection that the read did not give was used, or a receipt of a transaction
 * was read before the commit.
 *
 * @example
 * ```ts
 * import { NotLoaded, StaleEntity, ConcurrentUpdate, OutcomeUnknown } from "@olivia-db/client/model";
 *
 * function handleModelError(err: unknown): string {
 *   if (err instanceof NotLoaded) return "fetch the missing collection first";
 *   if (err instanceof StaleEntity) return "re-read before saving";
 *   if (err instanceof ConcurrentUpdate) return "retry transaction";
 *   if (err instanceof OutcomeUnknown) return `check txnResult(${err.key ?? "none"})`;
 *   throw err;
 * }
 * ```
 */
export class NotLoaded extends Error {
  /** Standard error name (`"NotLoaded"`). */
  override readonly name: string = "NotLoaded";
}
/** The object is stale, or this `EntityDb` never read or inserted it: read it again. */
export class StaleEntity extends Error {
  /** Standard error name (`"StaleEntity"`). */
  override readonly name: string = "StaleEntity";
}
/** A read after the first queued write of a transaction: first read, then write. */
export class ReadAfterWrite extends Error {
  /** Standard error name (`"ReadAfterWrite"`). */
  override readonly name: string = "ReadAfterWrite";
}
/** A second `save` or `update` of one node in one run. */
export class DuplicateWrite extends Error {
  /** Standard error name (`"DuplicateWrite"`). */
  override readonly name: string = "DuplicateWrite";
}
/** A node under a guard of `save`, `update`, `delete` or a read changed. */
export class ConcurrentUpdate extends StaleRecordError {
  /** Standard error name (`"ConcurrentUpdate"`). */
  override readonly name: string = "ConcurrentUpdate";
}
/** No answer came, also not to the same request under the same key: `db.txnResult(key)` says what
 *  happened. */
export class OutcomeUnknown extends OutcomeUnknownError {
  /** Standard error name (`"OutcomeUnknown"`). */
  override readonly name: string = "OutcomeUnknown";
  /** Idempotency key supplied for the ambiguous transaction, or `undefined` if unkeyed. */
  readonly key: string | undefined;
  constructor(status: number, problem: Json, key: string | undefined) {
    super(status, problem);
    this.key = key;
  }
}
/** `runTxn` under a key whose result is stored: `work` was not run. After a restart this is the success
 *  path, and `result` says what was committed. */
export class AlreadyCommitted extends Error {
  /** Standard error name (`"AlreadyCommitted"`). */
  override readonly name: string = "AlreadyCommitted";
  /** Idempotency key whose stored commit result was found. */
  readonly key: string;
  /** Stored commit version and receipts returned by the server for {@link key}. */
  readonly result: TxnResult;
  constructor(key: string, result: TxnResult) {
    super(`the transaction under the idempotency key ${JSON.stringify(key)} has committed`);
    this.key = key;
    this.result = result;
  }
}

/** What the application's exception is built from. */
export interface Refusal {
  readonly kind: "not_found" | "already_exists" | "unique_index" | "condition" | "check";
  readonly address: Address<object> | undefined;
  readonly index: string | undefined;
  readonly condition: string | undefined;
  readonly cause: OliviaDbError;
}

export type { Outcome };

// ---- the types of a class ----

declare const CONDITION_NAMES: unique symbol;

type KeyValues<O> = O extends { key: readonly (infer P)[] }
  ? { [X in P as X extends KeyPart<infer N, unknown> ? N : never]: X extends KeyPart<string, infer V> ? V : never }
  : unknown;
type FieldValues<O> = O extends { fields: infer F }
  ? { -readonly [N in keyof F]: F[N] extends Field<infer V> ? V : never }
  : unknown;
type ChildValues<O> = O extends { children: infer C }
  ? C extends readonly unknown[]
    ? unknown
    : { readonly [N in keyof C]: Children<Instance<C[N]>> }
  : unknown;
type VersionValue<O> = O extends { version: infer V extends string } ? { readonly [N in V]: Version } : unknown;
type Discriminator<O> = O extends { discriminator: infer D extends string } ? { -readonly [N in D]: string } : unknown;
type NamesOfConditions<O> = O extends { conditions: infer C } ? keyof C : never;

/** The object of a node's class. */
export type Instance<N> =
  N extends Node<infer O>
    ? KeyValues<O> &
        FieldValues<O> &
        ChildValues<O> &
        VersionValue<O> &
        Discriminator<O> & { readonly [CONDITION_NAMES]?: NamesOfConditions<O> }
    : never;

type Optional<T> = { [K in keyof T]: null extends T[K] ? K : never }[keyof T];
type Given<T> = Omit<T, Optional<T>> & Partial<Pick<T, Optional<T>>>;
/** What `new Customer({...})` takes: the key and the fields, the optional ones at will. */
export type Values<N> = N extends Node<infer O> ? Given<KeyValues<O> & FieldValues<O>> : never;

/** A class bound to a node: `class Customer extends entity(customerNode) {}`. */
export interface EntityClass<N> {
  new (values?: Values<N>): Instance<N>;
  readonly node: N;
}

/** A class of a schema. */
export type Class<T extends object = object> = abstract new (...args: never[]) => T;

const NODE = Symbol("oliviadb.node");
const CASE = Symbol("oliviadb.case");
const PROJECTION = Symbol("oliviadb.projection");

interface Bound {
  [NODE]: Node;
  [PROJECTION]?: readonly string[];
  /** A case class: its base and the members it stands for, none for the unknown case. */
  [CASE]?: { base: Class; members: readonly string[] };
}

/** The base of a class of `node`. The constructor only takes the application's values: an object the
 *  SDK reads is built from the class's prototype, with no constructor run. */
export function entity<const N extends Node<never> | Node>(node: N): EntityClass<N> {
  class Entity {
    static readonly node = node;
    static readonly [NODE] = node;
    constructor(values?: object) {
      if (values) Object.assign(this, values);
    }
  }
  return Entity as unknown as EntityClass<N>;
}

/** The base of a read only class that declares some fields of `node` (a projection). */
export function projection<const N extends Node, const F extends string>(
  node: N,
  fields: readonly F[],
): EntityClass<N> {
  const base = entity(node) as unknown as { new (values?: object): object } & Bound;
  class Projection extends base {
    static override readonly [PROJECTION] = fields;
  }
  return Projection as unknown as EntityClass<N>;
}

type OptionsOf<B> = B extends { readonly node: Node<infer O> } ? O : never;
type CaseFields<O, M> = O extends { cases: infer C; discriminator: infer D extends string }
  ? FieldValues<C[M & keyof C]> & { -readonly [N in D]: M }
  : unknown;
type Members<O> = O extends { cases: infer C } ? keyof C & string : never;
type CaseValuesGiven<O, M> = O extends { cases: infer C; discriminator: infer D extends string }
  ? Given<KeyValues<O> & FieldValues<O> & FieldValues<C[M & keyof C]>> & Partial<Record<D, M>>
  : never;

/** The class of one or more members of `base`'s `variant on`:
 *  `class Person extends variant(Party, "person") {}`. A class of several members holds which one it is in
 *  the discriminator. */
export function variant<B extends Class & { readonly node: Node }, const M extends Members<OptionsOf<B>>>(
  base: B,
  ...members: M[]
): {
  new (values?: CaseValuesGiven<OptionsOf<B>, M>): InstanceType<B> & CaseFields<OptionsOf<B>, M>;
  readonly node: B["node"];
} {
  const options = base.node.options;
  if (!options.discriminator) throw new SchemaError(`${base.name}: its node declares no discriminator`);
  if (!members.length) throw new SchemaError(`a case of ${base.name} names its member`);
  for (const m of members)
    if (!Object.hasOwn(options.cases ?? {}, m)) throw new SchemaError(`${base.name} has no case ${String(m)}`);
  return caseClass(base, members) as never;
}

/** The class a node is read as when its member has no case class (a newer schema): the common fields
 *  and, in the discriminator, the member's name. */
export function unknownCase<B extends Class & { readonly node: Node }>(
  base: B,
): { new (values?: object): InstanceType<B>; readonly node: B["node"] } {
  if (!base.node.options.discriminator) throw new SchemaError(`${base.name}: its node declares no discriminator`);
  return caseClass(base, []) as never;
}

function caseClass(base: Class & { readonly node: Node }, members: readonly string[]): unknown {
  const parent = base as unknown as new (values?: object) => object;
  const disc = base.node.options.discriminator!;
  class Case extends parent {
    static readonly [CASE] = { base, members };
    constructor(values?: object) {
      super(values);
      if (members.length === 1) (this as Record<string, unknown>)[disc] = members[0];
    }
  }
  return Case;
}

/** A read through the repository of one case found a node of another (1.5). */
export class OtherCase extends Error {
  /** Canonical path of the node that matched a different variant case. */
  readonly path: string;
  /** Actual discriminator member name stored on the node. */
  readonly member: string;
  constructor(path: string, asked: string, member: string) {
    super(`${path}: asked for a ${asked}, the node is of case ${member}`);
    this.name = "OtherCase";
    this.path = path;
    this.member = member;
  }
}

// ---- conditions and field handles (7) ----

/** A condition on a node's fields: `c.balance.ge(total)`, joined with `and`, `or`, `not`. */
export class Cond {
  /** @internal */
  readonly wire: Json;
  /** @internal */
  constructor(wire: Json) {
    this.wire = wire;
  }
  /** Combine this condition with `other` using logical AND. */
  and(other: Cond): Cond {
    return new Cond({ and: [this.wire, asCond(other).wire] });
  }
  /** Combine this condition with `other` using logical OR. */
  or(other: Cond): Cond {
    return new Cond({ or: [this.wire, asCond(other).wire] });
  }
  /** Negate this condition using logical NOT. */
  not(): Cond {
    return new Cond({ not: this.wire });
  }
}

function asCond(x: unknown): Cond {
  if (!(x instanceof Cond)) throw new TypeError(`not a condition of fields: ${String(x)}`);
  return x;
}

/** Typed field proxy passed to condition lambdas (`where`, `check`) in {@link EntityDb} and {@link Tx}. */
export class FieldHandle<V> {
  /** @internal */
  readonly field: FieldInfo;
  /** @internal */
  declare readonly __value?: V;
  /** @internal */
  constructor(field: FieldInfo) {
    this.field = field;
  }
  private compare(op: string, other: unknown): Cond {
    if (this.field.key) throw new TypeError(`${this.field.name} is a key: a condition is on fields`);
    return new Cond({ [this.field.name]: { [op]: other === null ? null : this.field.encode(other) } });
  }
  /** Field equals `other`. */
  eq(other: V): Cond {
    return this.compare("eq", other);
  }
  /** Field does not equal `other`. */
  ne(other: V): Cond {
    return this.compare("ne", other);
  }
  /** Field is strictly greater than `other`. */
  gt(other: V): Cond {
    return this.compare("gt", other);
  }
  /** Field is greater than or equal to `other`. */
  ge(other: V): Cond {
    return this.compare("ge", other);
  }
  /** Field is strictly less than `other`. */
  lt(other: V): Cond {
    return this.compare("lt", other);
  }
  /** Field is less than or equal to `other`. */
  le(other: V): Cond {
    return this.compare("le", other);
  }
  /** Optional field has no stored value. */
  isAbsent(): Cond {
    return this.compare("eq", null);
  }
}

/** Child collection proxy passed to `fetch` lambdas (`(c) => [c.orders]`) in {@link Repository.get} and {@link Tx.get}. */
export class ChildHandle<C> {
  /** @internal */
  readonly attribute: string;
  /** @internal */
  readonly node: Node;
  /** @internal */
  declare readonly __child?: C;
  /** @internal */
  constructor(attribute: string, node: Node) {
    this.attribute = attribute;
    this.node = node;
  }
}

/** A declared condition, named like a field: `c.funds`. */
export class DeclaredHandle {
  /** @internal */
  readonly conditionName: string;
  /** @internal */
  readonly def: ConditionDef;
  /** @internal */
  constructor(name: string, def: ConditionDef) {
    this.conditionName = name;
    this.def = def;
  }
}

type ConditionNames<T> = T extends { readonly [CONDITION_NAMES]?: infer C } ? C & string : never;

/** What a field lambda gets: typed handles of the fields, collections and declared conditions. */
export type Fields<T> = {
  readonly [K in keyof T as K extends symbol ? never : K]-?: T[K] extends Children<infer C>
    ? ChildHandle<C>
    : FieldHandle<NonNullable<T[K]>>;
} & { readonly [K in ConditionNames<T>]: DeclaredHandle };

type Member<T> = (c: Fields<T>) => unknown;

// ---- collections and references ----

/** The children of one type that a fetch gave. Iterating one that was not fetched throws `NotLoaded`;
 *  one that the fetch cut goes on with pages at the same version. */
export class Children<T> {
  /** @internal */
  source: (() => AsyncIterable<T>) | undefined;
  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.source === undefined)
      throw new NotLoaded("these children were not fetched: get(at, { fetch: (c) => [c.<name>] })");
    return this.source()[Symbol.asyncIterator]();
  }
}

/** A stored reference: compares by address and loads nothing by itself; `get(ref)` reads it. */
export class Ref<T = unknown> {
  /** @internal */
  readonly target: Node;
  /** The keys, level by level. */
  readonly keys: string;
  /** @internal */
  declare readonly __target?: T;
  constructor(target: Address<T & object> | (T & object)) {
    const address = target instanceof Address ? target : STATES.get(target)?.address;
    if (address === undefined)
      throw new StaleEntity("a reference is made from an address or from an entity that was read or inserted");
    this.target = address.info.node;
    this.keys = address.keyText();
    Object.freeze(this);
  }
  /** @internal */
  static of<T>(target: Node, keys: string): Ref<T> {
    const r = Object.create(Ref.prototype) as Ref<T>;
    Object.defineProperties(r, { target: { value: target }, keys: { value: keys, enumerable: true } });
    return Object.freeze(r);
  }
  /** Return `true` when `other` is a {@link Ref} pointing to the same target node type and keys. */
  equals(other: unknown): boolean {
    return other instanceof Ref && other.target === this.target && other.keys === this.keys;
  }
}

// ---- what a node says ----

/** @internal */
export interface FieldInfo {
  name: string;
  key: boolean;
  optional: boolean;
  type: string;
  decode: (wire: unknown) => unknown;
  encode: (value: unknown) => unknown;
}

function kind(type: string): string {
  if (type.startsWith("{")) {
    const k = JSON.parse(type) as Json;
    return "ref" in k ? "ref" : "enum" in k ? "enum" : "";
  }
  return type.split("(")[0].trim().split(/\s+/)[0];
}

function scaleOf(type: string): number {
  const m = /^decimal\(\s*\d+\s*(?:,\s*(\d+)\s*)?\)$/.exec(type.trim());
  return m?.[1] === undefined ? 0 : Number(m[1]);
}

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function codec(type: string, where: string, resolve: (path: string) => Node): Pick<FieldInfo, "decode" | "encode"> {
  const need = (ok: boolean, what: string, value: unknown): void => {
    if (!ok) throw new TypeError(`${where}: ${what}, not ${value === null ? "null" : typeof value}`);
  };
  switch (kind(type)) {
    case "decimal": {
      const scale = scaleOf(type);
      return {
        decode: (w) => Decimal.parse(String(w)),
        encode: (v) => {
          need(v instanceof Decimal, "a Decimal", v);
          const d = v as Decimal;
          // More digits than the scale are sent as they are, for the server to refuse.
          return (d.scale < scale ? d.rescale(scale, "exact") : d).toString();
        },
      };
    }
    case "date":
      return {
        decode: (w) => PlainDate.parse(String(w)),
        encode: (v) => {
          need(v instanceof PlainDate, "a PlainDate", v);
          return (v as PlainDate).toString();
        },
      };
    case "timestamp":
      return {
        decode: (w) => Instant.parse(String(w)),
        encode: (v) => {
          need(v instanceof Instant, "an Instant", v);
          return (v as Instant).toString();
        },
      };
    case "bytes":
      return {
        decode: (w) => Uint8Array.from(String(w).match(/../g) ?? [], (h) => parseInt(h, 16)),
        encode: (v) => {
          need(v instanceof Uint8Array, "a Uint8Array", v);
          return hex(v as Uint8Array);
        },
      };
    case "int64":
    case "uint64":
      return {
        decode: (w) => BigInt(w as string | number | bigint),
        encode: (v) => {
          need(typeof v === "bigint", "a bigint", v);
          const n = v as bigint;
          return n >= -(1n << 53n) && n <= 1n << 53n ? Number(n) : n.toString();
        },
      };
    case "int8":
    case "int16":
    case "int32":
    case "uint8":
    case "uint16":
    case "uint32":
    case "float64":
      return {
        decode: (w) => Number(w),
        encode: (v) => {
          need(typeof v === "number", "a number", v);
          return v;
        },
      };
    case "bool":
      return {
        decode: (w) => w,
        encode: (v) => {
          need(typeof v === "boolean", "a boolean", v);
          return v;
        },
      };
    case "ref": {
      const path = type.split(/\s+/)[1];
      return {
        decode: (w) => Ref.of(resolve(path), String(w)),
        encode: (v) => {
          need(v instanceof Ref, "a Ref", v);
          return (v as Ref).keys;
        },
      };
    }
    default: {
      // A member of an enum is its name on the wire; a name the type lacks is a decode error.
      const names = kind(type) === "enum" ? [...type.matchAll(/([A-Za-z_]\w*)\s*=/g)].map((m) => m[1]) : undefined;
      const check = (v: unknown): unknown => {
        need(typeof v === "string", "a string", v);
        if (names && !names.includes(v as string))
          throw new DecodeError(`${where}: ${JSON.stringify(v)} is not a member of the enum`);
        return v;
      };
      return { decode: check, encode: check };
    }
  }
}

function withValue(
  inner: Pick<FieldInfo, "decode" | "encode">,
  type: ValueType<unknown>,
): Pick<FieldInfo, "decode" | "encode"> {
  const v = type;
  return { decode: (w) => v.from(inner.decode(w)), encode: (x) => inner.encode(v.to(x)) };
}

/** Where a node stands in the schema. */
interface Place {
  node: Node;
  parent: Place | undefined;
  path: string;
}

class Info {
  readonly cls: Class;
  readonly place: Place;
  readonly node: Node;
  readonly name: string;
  readonly path: string;
  readonly projection: boolean;
  /** Whether `rows` rules of the profile apply to the type, as the catalog says (1.4). */
  rows = false;
  readonly fields = new Map<string, FieldInfo>();
  /** collection attribute -> node */
  readonly collections = new Map<string, Node>();
  readonly version: string | undefined;
  readonly conditions: Record<string, ConditionDef>;
  /** The key parts of the node, in the order of the schema. */
  readonly keys: FieldInfo[] = [];
  /** Variants (1.5): the discriminator; the base's info, of a case class; the cases by member and the
   *  unknown case, of the base; the members a case class stands for. */
  readonly disc: string | undefined;
  readonly root: Info | undefined;
  readonly members: readonly string[];
  readonly cases = new Map<string, Info>();
  fallback: Info | undefined;

  constructor(
    cls: Class,
    place: Place,
    only: readonly string[] | undefined,
    resolve: (path: string) => Node,
    variantOf?: { root: Info; members: readonly string[] },
  ) {
    this.root = variantOf?.root;
    this.members = variantOf?.members ?? [];
    this.cls = cls;
    this.place = place;
    this.node = place.node;
    this.name = place.node.name;
    this.path = place.path;
    this.projection = only !== undefined;
    const o = this.node.options;
    this.version = o.version;
    this.conditions = o.conditions ?? {};
    const add = (name: string, type: string, key: boolean, optional: boolean, value?: ValueType<unknown>) => {
      let c = codec(type, `${cls.name}.${name}`, resolve);
      if (value) c = withValue(c, value);
      const info: FieldInfo = { name, key, optional, type, ...c };
      if (key) this.keys.push(info);
      this.fields.set(name, info);
    };
    for (const k of o.key ?? []) add(k.name, k.type, true, false, k.codec);
    for (const [name, fl] of Object.entries(o.fields ?? {})) {
      if (only && !only.includes(name)) continue;
      add(name, fl.type, false, fl.optional === true, fl.codec);
    }
    this.disc = only ? undefined : o.discriminator;
    if (this.disc !== undefined) {
      for (const [name, fl] of Object.entries(o.cases?.[this.members[0]]?.fields ?? {}))
        add(name, fl.type, false, false, fl.codec);
      const members = this.members;
      const where = `${cls.name}.${this.disc}`;
      this.fields.set(this.disc, {
        name: this.disc,
        key: false,
        optional: false,
        type: discriminatorType(o.cases ?? {}),
        decode: (v) => v,
        encode: (v) => {
          if (members.length && !members.includes(v as string))
            throw new TypeError(`${where}: ${JSON.stringify(v)} is not one of ${members.join(", ")}`);
          return v;
        },
      });
    }
    for (const name of only ?? [])
      if (!this.fields.has(name)) throw new SchemaError(`${cls.name}: ${name} is not a field of ${this.name}`);
    const children = o.children;
    if (children && !Array.isArray(children)) {
      for (const [attribute, child] of Object.entries(children as Record<string, Node>)) {
        if (this.fields.has(attribute) || attribute === this.version)
          throw new SchemaError(`${this.name}: the collection ${attribute} has the name of a field`);
        this.collections.set(attribute, child);
      }
    }
  }

  get frozen(): boolean {
    return false;
  }
}

/** The type as the data catalog names it: the aggregate and the type. */
function typeOf(info: Info): string {
  const parts = info.path.split("/");
  return `${parts[0]}/${parts[parts.length - 1]}`;
}

// ---- addresses and state ----

/** A child's path names each node above it: one that may share its key, or has none, by the
 *  ordinal the server gave it, which an insert not yet committed does not have. */
function needOrdinals(address: Address | undefined): void {
  for (let a = address; a !== undefined; a = a.parent) {
    const options: { unique?: boolean; duplicate?: boolean } = a.info.node.options;
    const keyed = a.info.keys.length > 0;
    const twins = !keyed || (a.info.node.kind === "aggregate" ? options.duplicate : !options.unique);
    if (!twins || a.twin !== undefined) continue;
    const name = a.info.name;
    throw new TypeError(
      `${a.path}: ${name} is not unique, so which ${name} this is, is known only from the server: ` +
        `a child cannot be inserted below one inserted in the same transaction; ` +
        (keyed ? `mark ${name} unique if its key identifies it, or ` : "") +
        `insert the child after the transaction has committed`,
    );
  }
}

/** The chain of types and keys from the root: `db.ref(Customer, "C1").child(Order, "o-1")`. */
export class Address<T extends object = object> {
  /** @internal */
  readonly db: EntityDb;
  /** @internal */
  readonly info: Info;
  /** @internal */
  readonly values: readonly unknown[];
  /** @internal */
  readonly parent: Address | undefined;
  /** @internal which of the nodes with this key (a child that is not `unique`, or has no key), as the
   *  server's paths write it after `~`; `undefined` where the key alone names the node. */
  readonly twin: string | undefined;
  /** Canonical slash-separated path string for this node address. */
  readonly path: string;
  /** @internal */
  declare readonly __type?: T;

  /** @internal */
  constructor(db: EntityDb, info: Info, values: readonly unknown[], parent: Address | undefined, twin?: string) {
    this.db = db;
    this.info = info.root ?? info; // a case's address is the node's
    this.values = values;
    this.parent = parent;
    const texts = info.keys.map((f, i) => encodeKeyPart(text(f, values[i])));
    if (texts.includes("")) throw emptyKey(info.name);
    this.twin = twin;
    const level = texts.join(",") + (twin === undefined ? "" : `~${twin}`);
    // A node without a key that is not inserted yet has no level of its own.
    const own = level ? `${info.name}/${level}` : info.name;
    this.path = parent === undefined ? own : `${parent.path}/${own}`;
  }

  /** The keys alone, level by level, as a stored reference holds them. */
  keyText(): string {
    return this.path
      .split("/")
      .filter((_, i) => i % 2 === 1)
      .join("/");
  }

  /** Address of a child node of class `cls` with `key` under this parent. Throws `TypeError` on invalid child or key parts. */
  child<C extends object>(cls: Class<C>, key: unknown): Address<C> {
    const info = this.db.info(cls);
    if (info.place.parent?.node !== this.info.node)
      throw new TypeError(`${cls.name} is not a child of ${this.info.cls.name}`);
    return new Address<C>(this.db, info, keyParts(info, key), this);
  }

  /** Return `true` when `other` is an {@link Address} pointing to the same path. */
  equals(other: unknown): boolean {
    return other instanceof Address && other.path === this.path;
  }

  /** Return the canonical slash-separated path string. */
  toString(): string {
    return this.path;
  }
}

/** The text of a key or index part. */
function text(f: FieldInfo, value: unknown): string {
  const wire = f.encode(value);
  return typeof wire === "string" ? wire : String(wire);
}

function keyParts(info: Info, key: unknown): unknown[] {
  const parts = Array.isArray(key) ? key : [key];
  if (parts.length !== info.keys.length)
    throw new TypeError(`${info.cls.name}: its key has ${info.keys.length} part(s), not ${parts.length}`);
  return parts;
}

interface State {
  /** The class of the object: a case's, else the address's. */
  info?: Info;
  db: EntityDb;
  address: Address;
  version: Version | undefined;
  /** The wire values at the load, of the fields the read gave. */
  loaded: Map<string, unknown>;
  stale: boolean;
  /** The attempt that read it, until that attempt committed. */
  txn: Tx | undefined;
}

const STATES = new WeakMap<object, State>();

/** A text member of an answer. */
function str(value: unknown, or = ""): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "bigint" ? String(value) : or;
}

/** Two wire values are the same. */
function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** The own property of a field the read did not give: using it throws, assigning replaces it. */
function notGiven(obj: object, cls: Class, name: string): void {
  Object.defineProperty(obj, name, {
    configurable: true,
    enumerable: false,
    get: () => {
      throw new NotLoaded(`${cls.name}.${name}: the read did not give this field`);
    },
    set: (value: unknown) => {
      Object.defineProperty(obj, name, { configurable: true, enumerable: true, writable: true, value });
    },
  });
}

function put(obj: object, name: string, value: unknown): void {
  Object.defineProperty(obj, name, { configurable: true, enumerable: true, writable: true, value });
}

/** The value of a field of an application's object; `undefined` when it has none to give. */
function given(obj: object, name: string): { value: unknown } | undefined {
  const own = Object.getOwnPropertyDescriptor(obj, name);
  if (own?.get && own.set && !own.enumerable) return undefined; // not given by the read
  const value = (obj as Record<string, unknown>)[name];
  return value === undefined ? undefined : { value };
}

// ---- receipts (3.1) ----

/**
 * What a write answers. A receipt of a write in a transaction is filled when it commits.
 *
 * @example
 * ```ts
 * import type { Receipt } from "@olivia-db/client/model";
 *
 * function inspectReceipt<T extends object>(r: Receipt<T>): void {
 *   console.log(r.address.path, r.outcome, r.replayed, r.version?.toString(), r.value);
 * }
 * ```
 */
export class Receipt<T extends object = object> {
  /** Canonical address of the node created, updated, or deleted by this write. */
  readonly address: Address<T>;
  #done = false;
  #version: Version | undefined;
  #outcome: Outcome = "";
  #replayed = false;
  #value: T | undefined;
  #unreadable: { readonly error: unknown } | undefined; // the write is committed; `value` throws this

  /** @internal */
  constructor(address: Address<T>) {
    this.address = address;
  }
  /** @internal */
  fill(
    version: Version | undefined,
    outcome: Outcome,
    replayed: boolean,
    value?: T,
    unreadable?: { readonly error: unknown },
  ): void {
    this.#done = true;
    this.#version = version;
    this.#outcome = outcome;
    this.#replayed = replayed;
    this.#value = value;
    this.#unreadable = unreadable;
  }
  #filled(): void {
    if (!this.#done) throw new NotLoaded("the transaction of this write has not committed");
  }
  /** Commit version assigned to this write, or `undefined` if unreported. Throws {@link NotLoaded} before commit. */
  get version(): Version | undefined {
    this.#filled();
    return this.#version;
  }
  /** Server outcome for this write (`inserted`, `updated`, `deleted`, ...). Throws {@link NotLoaded} before commit. */
  get outcome(): Outcome {
    this.#filled();
    return this.#outcome;
  }
  /** `true` when the server replayed a previously committed idempotent write. Throws {@link NotLoaded} before commit. */
  get replayed(): boolean {
    this.#filled();
    return this.#replayed;
  }
  /** The node as the write left it, when the server returned it whole. A node that was returned and cannot
   *  be read throws here, not from the commit: the write is done. */
  get value(): T | undefined {
    this.#filled();
    if (this.#unreadable) throw committedUnreadable(this.#unreadable.error, this.#version);
    return this.#value;
  }
}

/** The stored result of a write made under an idempotency key (5.5): one receipt for each stored write,
 *  in order, each `replayed`. A transaction's `unchanged`, `check` and `read` have none. */
export interface TxnResult {
  readonly version: Version | undefined;
  readonly receipts: Receipt[];
}

/** One queued write or condition: its wire operation and what to do once it is committed. */
interface Write {
  wire: Json & { op: string };
  address: Address;
  receipt: Receipt;
  obj?: object; // the object to refresh
  old?: object; // `update`: the object that is stale after it
  byField?: boolean; // a check of `saveByField`: a refusal is a concurrent write
  last?: boolean; // `require` of an `after` condition: judged when every write is in
  raises?: ExceptionClass; // `check(.., { raises })`
}

// ---- listings (8) ----

/** One page of a listing. */
export class Page<T> {
  /** Decoded entities returned in this page. */
  readonly items: T[];
  /** Where the listing goes on (`after`); absent after the last page. */
  readonly cursor: Cursor | undefined;
  /** Whether everything this listing read up to and including this page came from one state. */
  readonly oneState: boolean;
  /** Store version at which this page was read. */
  readonly version: Version;
  /** @internal */
  constructor(items: T[], cursor: Cursor | undefined, oneState: boolean, version: Version) {
    this.items = items;
    this.cursor = cursor;
    this.oneState = oneState;
    this.version = version;
  }
  /** `true` when another page may follow (`cursor !== undefined`). */
  get hasMore(): boolean {
    return this.cursor !== undefined;
  }
}

interface Range {
  name: string;
  key: string;
  last: FieldInfo | undefined;
}

interface ListOptions {
  from?: string;
  to?: string;
  after?: Cursor;
  limit?: number;
  desc?: boolean;
  where?: Json;
  asOf?: string;
  required?: boolean;
}

/**
 * Entities of one type, read page by page as they are iterated. The options are those of an
 * `sdk-dsl.md` 3.2 listing; each returns a new listing.
 *
 * @example
 * ```ts
 * import type { EntityDb, Repository } from "@olivia-db/client/model";
 *
 * class Shelf {
 *   id = "";
 *   label = "";
 * }
 * async function pageShelves(db: EntityDb, repo: Repository<Shelf>): Promise<void> {
 *   const first = await repo.list().from("A").to("Z").descending().limit(25).page();
 *   console.log(first.items.length, first.hasMore, first.cursor?.text);
 *   if (first.cursor) {
 *     const second = await repo.list().after(first.cursor).limit(25).page();
 *     console.log(second.items.length);
 *   }
 *   for await (const shelf of repo.list().limit(50)) {
 *     console.log(shelf.id, db.ref(Shelf, shelf.id).path);
 *   }
 * }
 * ```
 */
export class Listing<T extends object> implements AsyncIterable<T> {
  readonly #db: EntityDb;
  readonly #info: Info;
  readonly #parent: Address | undefined;
  readonly #txn: Tx | undefined;
  readonly #index: Range | undefined;
  readonly #o: ListOptions;

  /** @internal */
  constructor(
    db: EntityDb,
    info: Info,
    parent: Address | undefined,
    txn: Tx | undefined,
    index?: Range,
    o: ListOptions = {},
  ) {
    this.#db = db;
    this.#info = info;
    this.#parent = parent;
    this.#txn = txn;
    this.#index = index;
    this.#o = o;
    if (info.root && info.members.length && !index && o.where === undefined) {
      const any = info.members.map((m) => ({ [info.disc!]: { eq: m } }));
      this.#o = { ...o, where: any.length === 1 ? any[0] : { or: any } };
    }
  }

  #with(o: ListOptions): Listing<T> {
    return new Listing<T>(this.#db, this.#info, this.#parent, this.#txn, this.#index, { ...this.#o, ...o });
  }

  #bound(key: unknown): string {
    const parts = Array.isArray(key) ? key : [key];
    let fields: FieldInfo[];
    if (this.#index) {
      if (!this.#index.last)
        throw new TypeError("from and to are of an index's last part: give the values of all but that one");
      fields = [this.#index.last];
    } else fields = this.#info.keys;
    if (fields.length === 0) throw new TypeError(`${this.#info.cls.name} has no key: its listing has no from or to`);
    if (parts.length < 1 || parts.length > fields.length)
      throw new TypeError(`a bound names 1 to ${fields.length} leading part(s) of the key, not ${parts.length}`);
    return parts.map((v, i) => encodeKeyPart(text(fields[i], v))).join(",");
  }

  /** Starts at this key, or these leading parts of it (inclusive): the lower end, in either order. */
  from(key: unknown): Listing<T> {
    return this.#with({ from: this.#bound(key) });
  }
  /** Ends at this key, or these leading parts of it (inclusive). */
  to(key: unknown): Listing<T> {
    return this.#with({ to: this.#bound(key) });
  }
  /** Goes on behind a page's `cursor`. */
  after(cursor: Cursor): Listing<T> {
    return this.#with({ after: cursor });
  }
  /** The most items of one page. */
  limit(n: number): Listing<T> {
    return this.#with({ limit: n });
  }
  /** Reverse key order. */
  descending(): Listing<T> {
    if (this.#index) throw new TypeError("a listing by an index has no descending order");
    return this.#with({ desc: true });
  }
  /** Only the entities the condition on fields holds for. */
  where(condition: (c: Fields<T>) => Cond): Listing<T> {
    const wire = asCond(condition(this.#db.proxy<T>(this.#info.root ?? this.#info))).wire;
    return this.#with({ where: this.#o.where ? { and: [this.#o.where, wire] } : wire });
  }
  /** The state at a version or a moment (the profile must say `as_of allowed`). */
  asOf(at: Version | Date | Instant): Listing<T> {
    this.#outsideARun("asOf");
    return this.#with({ asOf: at instanceof Date ? at.toISOString() : at.toString() });
  }
  /** `"required"`: all pages from one state, or the server's refusal. `"any"`, the default: a profile
   *  without `as_of allowed` is read over the data as they change. */
  snapshot(snapshot: "required" | "any"): Listing<T> {
    this.#outsideARun("snapshot");
    if (snapshot !== "required" && snapshot !== "any")
      throw new TypeError(`snapshot is "required" or "any", not ${String(snapshot)}`);
    return this.#with({ required: snapshot === "required" });
  }

  #outsideARun(option: string): void {
    if (this.#txn) throw new TypeError(`a transaction's listing has no ${option}`);
  }

  get #head(): string {
    return this.#parent ? `${this.#parent.path}/${this.#info.name}` : this.#info.name;
  }
  /** What a cursor is bound to: the parent, the node, the index and its values, the bounds, order, condition. */
  get #identity(): ListingIdentity {
    const o = this.#o;
    return [
      this.#head,
      this.#index?.name ?? null,
      this.#index?.key ?? null,
      o.from ?? null,
      o.to ?? null,
      o.desc ? "desc" : "asc",
      o.where ? JSON.stringify(o.where) : null,
    ];
  }

  /** @internal a listing that goes on behind `position` of the state `version`. */
  resume(version: string, position: string): Listing<T> {
    return this.after(new Cursor(writeCursor(this.#identity, version, position)));
  }

  /** One page. */
  async page(): Promise<Page<T>> {
    this.#txn?.mayRead();
    const o = this.#o;
    let after = "";
    let pinned = o.asOf;
    let oneState = true;
    if (o.after) {
      const found = readCursor(this.#identity, o.after.text);
      if (!found) throw new InvalidCursorError(NOT_A_CURSOR);
      const [version, position] = found;
      after = position;
      pinned ??= version || undefined;
      if (pinned === undefined) {
        if (o.required)
          throw new InvalidCursorError("the cursor carries no state: it is of a listing read without one");
        oneState = false;
      }
    }
    const q: Record<string, string | undefined> = {
      from: o.from,
      to: o.to,
      after: after || undefined,
      limit: o.limit === undefined ? undefined : String(o.limit),
      order: o.desc ? "desc" : undefined,
      where: o.where ? JSON.stringify(o.where) : undefined,
      key: this.#index?.key || undefined,
      as_of: pinned,
    };
    const path = this.#index ? `/v1/lookup/${encodeURIComponent(this.#index.name)}` : `/v1/aggregates/${this.#head}`;
    const read = (): Promise<Json> => {
      const query = Object.entries(q)
        .filter((e): e is [string, string] => e[1] !== undefined)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join("&");
      return this.#db.request("GET", query ? `${path}?${query}` : path);
    };
    let fellBack = false;
    let answer: Json;
    try {
      answer = await read();
    } catch (e) {
      if (pinned === undefined || o.asOf !== undefined || o.required || !refusesAsOf(e)) throw e;
      // The profile does not allow as_of: the pages are read as the data are then.
      delete q.as_of;
      fellBack = true;
      oneState = false;
      answer = await read();
    }
    const shown = str(answer.version);
    // The state the next page is read at: none after a fall back, or behind a cursor without one.
    const state = fellBack ? "" : (pinned ?? (o.after ? "" : shown));
    let items: T[];
    if (this.#index) {
      const [hits, ofState] = await this.#hits((answer.results as Json[] | undefined) ?? [], state, shown);
      items = hits;
      oneState &&= ofState;
    } else {
      this.#txn?.listed(this.#parent, shown);
      items = ((answer.nodes as Json[] | undefined) ?? []).map(
        (n) => this.#db.build(this.#info, this.#db.addressOf(this.#info, n, this.#parent), n, shown, this.#txn) as T,
      );
    }
    const asked = this.#info;
    if (asked.root) items = items.filter((i) => STATES.get(i)?.info === asked);
    const following = answer.next;
    const cursor = following ? new Cursor(writeCursor(this.#identity, state, str(following))) : undefined;
    return new Page(items, cursor, oneState, Version.parse(shown));
  }

  /** The entities of an index's hits, and whether they are of the listing's state. */
  async #hits(hits: Json[], state: string, shown: string): Promise<[T[], boolean]> {
    const db = this.#db;
    const info = this.#info;
    if (!info.place.parent) {
      return [
        hits.map((h) => {
          const root = h.root as Json;
          return db.build(info, db.addressOf(info, root, undefined), root, shown, this.#txn) as T;
        }),
        true,
      ];
    }
    const addresses = hits.map((h) => db.parse(String(h.path)));
    const items: T[] = [];
    let ofState = true;
    for (let start = 0; start < addresses.length; start += GET_ALL) {
      const chunk = addresses.slice(start, start + GET_ALL);
      const paths = chunk.map((a) => a.path);
      let got: { results: Json[]; version: string };
      try {
        got = await db.batch(paths, state || undefined);
      } catch (e) {
        if (!state || this.#o.asOf !== undefined || this.#o.required || !refusesAsOf(e)) throw e;
        got = await db.batch(paths);
        ofState = false;
      }
      for (const [i, r] of got.results.entries()) {
        if (r.status !== 404) items.push(db.build(info, chunk[i], r.node as Json, got.version, this.#txn) as T); // else deleted since
      }
    }
    return [items, ofState];
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (let page = await this.page(); ;) {
      yield* page.items;
      if (!page.cursor) return;
      page = await this.after(page.cursor).page();
    }
  }
}

function refusesAsOf(e: unknown): boolean {
  return e instanceof OliviaDbError && e.refusesAsOf;
}

// ---- repositories (3) ----

/** Options for {@link Repository.get} and {@link Tx.get}. */
export interface GetOptions<T> {
  /** The collections to read with the node, at one version: `(c) => [c.orders]`. */
  fetch?: (c: Fields<T>) => readonly unknown[];
}

/**
 * The reads of one class. The application's repository class holds or extends one.
 *
 * @example
 * ```ts
 * import type { EntityDb } from "@olivia-db/client/model";
 *
 * class Customer {
 *   id = "";
 *   email = "";
 * }
 * async function loadCustomer(db: EntityDb): Promise<void> {
 *   const repo = db.repository(Customer);
 *   const addr = db.ref(Customer, "C1");
 *   const maybe = await repo.find(addr);
 *   const one = await repo.get(addr);
 *   const many = await repo.getAll([addr]);
 *   console.log(maybe?.id, one.email, many.length);
 * }
 * ```
 */
export class Repository<T extends object> {
  readonly #db: EntityDb;
  readonly #info: Info;

  /** @internal */
  constructor(db: EntityDb, cls: Class<T>) {
    this.#db = db;
    this.#info = db.info(cls);
  }

  #own(at: Address<T> | Ref<T>): Address {
    const a = this.#db.resolve(at);
    if (a.info.cls !== (this.#info.root ?? this.#info).cls)
      throw new TypeError(`an address of ${a.info.cls.name}, not of ${this.#info.cls.name}`);
    return a;
  }

  /** `obj`, which a repository of a case gives only when it is of that case. */
  #ours<O extends object | undefined>(obj: O, a: Address): O {
    const info = this.#info;
    if (obj && info.root && STATES.get(obj)?.info !== info)
      throw new OtherCase(a.path, info.cls.name, String((obj as Record<string, unknown>)[info.disc!]));
    return obj;
  }

  /** Read the node at `at`, returning `undefined` when absent. */
  async find(at: Address<T> | Ref<T>): Promise<T | undefined> {
    const a = this.#own(at);
    return this.#ours(await this.#db.read(a, undefined, undefined), a) as T | undefined;
  }

  /** Read the node at `at` (optionally fetching child collections via `o.fetch`). Throws on 404. */
  async get(at: Address<T> | Ref<T>, o: GetOptions<T> = {}): Promise<T> {
    const a = this.#own(at);
    const v = this.#ours(await this.#db.read(a, this.#db.plan(a.info, o.fetch as never), undefined), a);
    return (v ?? this.#db.missing(a)) as T;
  }

  /** Batch-read all `ats` in order (100 paths per request). Throws on 404 if any node is absent. */
  async getAll(ats: readonly (Address<T> | Ref<T>)[]): Promise<T[]> {
    const own = ats.map((a) => this.#own(a));
    return (await this.#db.getAll(own, undefined)).map((v, i) => this.#ours(v, own[i])) as T[];
  }

  /** Start a {@link Listing} of nodes of this type (pass `parent` for a child type, omit for a root). */
  list(parent?: Address | object): Listing<T> {
    const p = parent === undefined ? undefined : this.#db.resolve(parent);
    if (this.#info.place.parent?.node !== p?.info.node)
      throw new TypeError(`list of ${this.#info.cls.name}: give the address of its parent, or none for a root`);
    return new Listing<T>(this.#db, this.#info, p, undefined);
  }

  /** By a unique index, named by its fields in order, and all its values. */
  async findBy(fields: Member<T> | readonly Member<T>[], values: unknown): Promise<T | undefined> {
    return (await this.#db.findBy(this.#info, fields as never, values, undefined)) as T | undefined;
  }

  /** By an index that is not unique: equal values for all its parts, or for all but the last. */
  listBy(fields: Member<T> | readonly Member<T>[], values: unknown = []): Listing<T> {
    return this.#db.listBy(this.#info, fields as never, values, undefined) as Listing<T>;
  }
}

// ---- the handle ----

/** What the model needs of a client: `OliviaDbClient`. */
export interface ModelClient {
  requestText(
    method: string,
    path: string,
    body?: object,
    headers?: Record<string, string>,
    resend?: boolean,
  ): Promise<string>;
}

/** Options for {@link EntityDb.transaction} and {@link EntityDb.runTxn}. */
export interface TxnOptions {
  /** A durable key of the application: the work of a key that has committed is not run again. */
  key?: string;
  maxAttempts?: number;
}

/**
 * Reads and writes the application's own classes bound to an OliviaDB {@link Schema}.
 *
 * @example
 * ```ts
 * import { OliviaDbClient } from "@olivia-db/client";
 * import { EntityDb } from "@olivia-db/client/model";
 * import { schema } from "@olivia-db/client/schema";
 * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
 * const s = schema("app", 1, { aggregates: [] });
 * const db = await EntityDb.open(client, s, []);
 * console.log(db);
 * ```
 */
export class EntityDb {
  readonly #client: ModelClient;
  readonly #schema: Schema;
  readonly #infos = new Map<Class, Info>();
  readonly #places = new Map<Node, Place>();
  #keyed = true; // until the server says the profile keeps no result for a key
  /** `aggregate/type` to the type as the data catalog shows it to this key (1.4); empty where the
   *  catalog says nothing about the profile. */
  #types = new Map<string, Json>();

  private constructor(client: ModelClient, schema: Schema, classes: readonly Class[]) {
    this.#client = client;
    this.#schema = schema;
    const walk = (node: Node, parent: Place | undefined): void => {
      const path = parent ? `${parent.path}/${node.name}` : node.name;
      const place = { node, parent, path };
      this.#places.set(node, place);
      for (const c of childNodes(node)) walk(c, place);
    };
    for (const a of schema.aggregates) walk(a, undefined);
    const isCase = (c: Class) => (c as unknown as Partial<Bound>)[CASE] !== undefined;
    for (const cls of [...classes].sort((a, b) => Number(isCase(a)) - Number(isCase(b)))) this.#bind(cls);
  }

  /** Checks the classes against the deployed schema, the server's capabilities and what the key's
   *  profile reads and writes: a class with a field that the profile neither reads nor writes, or
   *  one that cannot hold the mask the profile shows, is a `SchemaError`. */
  static async open(client: ModelClient, schema: Schema, classes: readonly Class[]): Promise<EntityDb> {
    const db = new EntityDb(client, schema, classes);
    const features = ((await db.request("GET", "/v1/capabilities")).features as string[] | undefined) ?? [];
    const missing = CAPABILITIES.filter((c) => !features.includes(c));
    if (missing.length) throw new OliviaDbError(0, { detail: `the server lacks ${missing.join(", ")}` });
    await db.#checkSchema(features.includes("catalog.fields"));
    return db;
  }

  #bind(cls: Class): Info {
    const bound = cls as unknown as Partial<Bound> & Class;
    const node = bound[NODE];
    if (!node) throw new TypeError(`${cls.name} is not a class of a node: extend entity(node)`);
    const place = this.#places.get(node);
    if (!place) throw new SchemaError(`${cls.name}: the node ${node.name} is not in the schema`);
    const only = bound[PROJECTION];
    const variantOf = bound[CASE];
    const root = variantOf && !only ? this.info(variantOf.base) : undefined;
    if (!only && !root) {
      const other = [...this.#infos.values()].find((i) => i.node === node && !i.projection && !i.root);
      if (other) throw new SchemaError(`${cls.name} and ${other.cls.name} are both classes of ${node.name}`);
    }
    const info = new Info(
      cls,
      place,
      only,
      (path) => {
        const found = [...this.#places.values()].find((p) => p.path === path);
        if (!found) throw new SchemaError(`${cls.name}: a ref to ${path}, which is not in the schema`);
        return found.node;
      },
      root && { root, members: variantOf!.members },
    );
    if (root) {
      for (const m of info.members) {
        const other = root.cases.get(m);
        if (other) throw new SchemaError(`${cls.name} and ${other.cls.name} are both classes of case ${m}`);
        root.cases.set(m, info);
      }
      if (!info.members.length) root.fallback = info;
    }
    this.#checkRights(info);
    this.#infos.set(cls, info);
    return info;
  }

  /** What the key's profile reads and writes of the class (1.4). */
  #checkRights(info: Info): void {
    const entry = this.#types.get(typeOf(info));
    if (!entry) return; // the profile does not have the type: the server answers each call
    info.rows = entry.rows === true;
    const shown = entry.fields as string[] | undefined;
    if (!shown) return; // the profile only writes the type: the server refuses what no grant names
    const known = new Set([...shown, ...((entry.writable as string[] | undefined) ?? [])]);
    const names = [...info.fields.values()];
    const hidden = names
      .filter((f) => !known.has(f.name))
      .map((f) => `${info.cls.name}.${f.name}: this key's profile does not show it, or the schema does not have it`);
    if (hidden.length) throw new SchemaError(hidden.join("; "));
    const masked = (entry.masked as string[] | undefined) ?? [];
    const narrow = names
      .filter((f) => masked.includes(f.name) && kind(f.type) !== "string")
      .map((f) => `${info.cls.name}.${f.name}: this key's profile shows it masked and ${f.type} cannot hold the mask`);
    if (narrow.length) throw new SchemaError(narrow.join("; "));
  }

  async #checkSchema(saysFields: boolean): Promise<void> {
    let catalog: Json;
    try {
      catalog = await this.request("GET", "/v1/data/catalog");
    } catch (e) {
      if (!(e instanceof OliviaDbError) || e.status !== 403) throw e;
      console.warn(`oliviadb: the classes are not checked: the key may not read the data catalog (${e.message})`);
      return;
    }
    if (saysFields) {
      this.#keyed = catalog.idempotency_keep !== undefined;
      for (const a of (catalog.aggregates as Json[] | undefined) ?? [])
        for (const t of (a.types as Json[] | undefined) ?? [])
          this.#types.set(`${String(a.name)}/${String(t.name)}`, t);
      for (const info of this.#infos.values()) this.#checkRights(info);
    } else
      console.warn(
        "oliviadb: the fields are not checked against the key's profile: the server has no capability catalog.fields",
      );
    const layouts = new Map<string, string>();
    for (const a of (catalog.aggregates as Json[] | undefined) ?? [])
      for (const t of (a.types as Json[] | undefined) ?? [])
        layouts.set(`${String(a.name)}/${String(t.name)}`, String(t.layout));
    const wrong: string[] = [];
    for (const info of this.#infos.values()) {
      const layout = layouts.get(typeOf(info));
      if (layout === undefined) continue; // the catalog lists what the profile reads
      const entry = this.#types.get(typeOf(info));
      if (entry && entry.fields === undefined) continue; // write only: its layout is not the key's to read
      let deployed: Json;
      try {
        deployed = await this.request("GET", `/v1/layouts/${encodeURIComponent(layout)}`);
      } catch (e) {
        if (e instanceof OliviaDbError && e.status === 404) continue; // the same, where the catalog does not say
        throw e;
      }
      const types = new Map(((deployed.fields as Json[] | undefined) ?? []).map((f) => [f.name, f.type]));
      for (const f of info.fields.values()) {
        if (f.key || (info.root && !info.root.fields.has(f.name))) continue;
        const there = types.get(f.name);
        // The server names no field that the profile does not show.
        if (there === undefined && types.has("")) continue;
        if (there === undefined) wrong.push(`${info.path}.${f.name} is not in the deployed schema`);
        else if (kind(typeof there === "string" ? there : JSON.stringify(there)) !== kind(f.type))
          wrong.push(`${info.path}.${f.name} is ${JSON.stringify(there)} on the server, ${f.type} in the class`);
      }
    }
    if (wrong.length) throw new SchemaError(wrong.join("; "));
  }

  // -- names --

  /** @internal */
  info(cls: Class): Info {
    const info = this.#infos.get(cls);
    if (info) return info;
    if ((cls as unknown as Partial<Bound>)[PROJECTION]) return this.#bind(cls);
    throw new TypeError(`${cls.name} is not a class of this EntityDb: give it to open`);
  }

  #infoOf(node: Node): Info {
    for (const i of this.#infos.values()) if (i.node === node && !i.projection && !i.root) return i;
    throw new TypeError(`no class of ${node.name} was given to open`);
  }

  /** Return a typed {@link Repository} for reading, writing, and listing instances of `cls`. */
  repository<T extends object>(cls: Class<T>): Repository<T> {
    return new Repository(this, cls);
  }

  /** Build a root {@link Address} for entity class `cls` and key value(s) `key`. Throws `TypeError` for child classes. */
  ref<T extends object>(cls: Class<T>, key: unknown): Address<T> {
    const info = this.info(cls);
    if (info.place.parent) throw new TypeError(`${cls.name} is a child: db.ref(Root, key).child(${cls.name}, key)`);
    return new Address<T>(this, info, keyParts(info, key), undefined);
  }

  /** @internal an address of an address, a stored reference or a tracked entity. */
  resolve(target: unknown): Address {
    if (target instanceof Address) return target as Address;
    if (target instanceof Ref) {
      const names = this.#places.get(target.target)!.path.split("/");
      const keys = target.keys.split("/");
      return this.parse(names.map((n, i) => `${n}/${keys[i]}`).join("/"));
    }
    const state = typeof target === "object" && target !== null ? STATES.get(target) : undefined;
    if (state?.db !== this) throw new StaleEntity("this EntityDb did not read or insert this object");
    return state.address;
  }

  /** @internal */
  parse(path: string): Address {
    const parts = path.split("/");
    let address: Address | undefined;
    let place: Place | undefined;
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const name = parts[i];
      const node: Node | undefined = (place ? childNodes(place.node) : this.#schema.aggregates).find(
        (n) => n.name === name,
      );
      if (!node) throw new TypeError(`${path}: no node ${name} in the schema`);
      place = this.#places.get(node)!;
      const info = this.#infoOf(node);
      const tilde = parts[i + 1].indexOf("~");
      const texts = (tilde < 0 ? parts[i + 1] : parts[i + 1].slice(0, tilde)).split(",");
      const values = info.keys.map((f, n) => f.decode(decodeKeyPart(texts[n])));
      address = new Address(this, info, values, address, tilde < 0 ? undefined : parts[i + 1].slice(tilde + 1));
    }
    if (!address) throw new TypeError(`${path}: not a path of a node`);
    return address;
  }

  /** @internal */
  addressOf(info: Info, node: Json, parent: Address | undefined): Address {
    const key = (node.key ?? {}) as Json;
    return new Address(
      this,
      info,
      info.keys.map((f) => f.decode(key[f.name])),
      parent,
      key["~"] === undefined ? undefined : str(key["~"]),
    );
  }

  /** @internal the class whose fields a write of `target` names: the object's case, else the node's type. */
  infoFor(target: unknown, address: Address): Info {
    return (target instanceof Address ? undefined : STATES.get(target as object)?.info) ?? address.info;
  }

  /** @internal what a field lambda gets. */
  proxy<T>(info: Info): Fields<T> {
    const out: Record<string, unknown> = {};
    for (const f of info.fields.values()) out[f.name] = new FieldHandle(f);
    for (const [attribute, node] of info.collections) out[attribute] = new ChildHandle(attribute, node);
    for (const [name, def] of Object.entries(info.conditions)) out[name] = new DeclaredHandle(name, def);
    return out as Fields<T>;
  }

  /** @internal */
  named<T>(info: Info, member: Member<T>): FieldInfo {
    const h = member(this.proxy<T>(info));
    if (!(h instanceof FieldHandle)) throw new TypeError("name one field: (c) => c.<field>");
    return h.field;
  }

  // -- requests --

  /** @internal */
  async request(
    method: string,
    path: string,
    body?: object,
    headers?: Record<string, string>,
    resend?: boolean,
  ): Promise<Json> {
    const answer = await this.#client.requestText(method, path, body, headers, resend);
    return answerOf(method, path, answer, parseJson) as Json;
  }

  // -- building --

  /** @internal an object of the class, with no constructor run, tracked at `version`. */
  build(of: Info, address: Address, node: Json, version: string, txn: Tx | undefined): object {
    const base = of.root ?? of;
    const info = base.cases.size || base.fallback ? this.concrete(base, (node.fields ?? {}) as Json, address) : of;
    const obj = Object.create(info.cls.prototype as object) as object;
    const state: State = { db: this, address, version: undefined, loaded: new Map(), stale: false, txn };
    this.#fill(info, obj, state, (node.fields ?? {}) as Json, version);
    const children = (node.children ?? {}) as Record<string, Json[]>;
    const cut = (node.next ?? {}) as Record<string, string>;
    for (const [attribute, childNode] of info.collections) {
      const collection = new Children<object>();
      const nodes = children[childNode.name];
      if (nodes !== undefined) this.#collect(collection, this.#infoOf(childNode), address, nodes, cut, version, txn);
      put(obj, attribute, collection);
    }
    STATES.set(obj, state);
    txn?.objects.push(obj);
    return obj;
  }

  /** @internal the info of the class a node of a type with cases is built as. */
  concrete(root: Info, fields: Json, address: Address): Info {
    const member = fields[root.disc!];
    if (member === undefined || member === null)
      throw new SchemaError(
        `${root.cls.name}.${root.disc}: this key's profile does not show it, so ${address.path} has no class`,
      );
    const info = root.cases.get(member as string) ?? root.fallback;
    if (!info)
      throw new SchemaError(
        `${address.path}: ${root.name}.${root.disc} is ${JSON.stringify(member)}, which has no case class and no unknownCase`,
      );
    return info;
  }

  #collect(
    collection: Children<object>,
    info: Info,
    parent: Address,
    nodes: Json[],
    cut: Record<string, string>,
    version: string,
    txn: Tx | undefined,
  ): void {
    const items = nodes.map((n) => this.build(info, this.addressOf(info, n, parent), n, version, txn));
    const rest = cut[`${parent.path}/${info.name}`];
    const listing = new Listing<object>(this, info, parent, undefined);
    collection.source = async function* () {
      yield* items;
      if (rest === undefined) return;
      const seen = new Set(rest ? [] : items.map((i) => STATES.get(i)!.address.path));
      for await (const item of rest ? listing.resume(version, rest) : listing)
        if (!seen.has(STATES.get(item)!.address.path)) yield item;
    };
  }

  #fill(info: Info, obj: object, state: State, fields: Json, version: string): void {
    state.loaded = new Map();
    state.info = info;
    for (const [i, f] of info.keys.entries()) put(obj, f.name, state.address.values[i]);
    for (const f of info.fields.values()) {
      if (f.key) continue;
      const raw = fields[f.name];
      if (raw === undefined || raw === null) {
        // No member at all: the profile does not show the field. `null`: the node has no value.
        // A field the answer does not have is never shown as null, empty or zero.
        if (raw === undefined) {
          notGiven(obj, info.cls, f.name);
          continue;
        }
        if (f.optional) put(obj, f.name, null);
        else notGiven(obj, info.cls, f.name);
        if (f.optional) state.loaded.set(f.name, null);
        continue;
      }
      let decoded: unknown;
      try {
        decoded = f.decode(raw);
        // The discriminator of the unknown case is a member its class does not list.
        state.loaded.set(f.name, f.name === info.disc ? raw : f.encode(decoded));
      } catch (e) {
        throw new SchemaError(
          `${info.cls.name}.${f.name} of ${state.address.path}: cannot read ${JSON.stringify(raw)}: ${(e as Error).message}`,
        );
      }
      put(obj, f.name, decoded);
    }
    state.version = version ? Version.parse(version) : undefined;
    state.stale = false;
    if (info.version) put(obj, info.version, state.version);
  }

  // -- reading --

  /** @internal */
  missing(address: Address, cause?: OliviaDbError): never {
    let why =
      cause ??
      OliviaDbError.of(404, {
        type: "https://olivia-db.com/problems/not-found",
        detail: `${address.path}: not found`,
      });
    if (address.info.rows) {
      const detail = `${why.detail}; the node may be hidden by the profile's row rules`;
      why = OliviaDbError.of(why.status, { ...why.problem, detail });
    }
    const declared = address.info.node.options.notFound;
    if (declared)
      throw new declared({ kind: "not_found", address, index: undefined, condition: undefined, cause: why });
    throw why;
  }

  /** @internal */
  plan(info: Info, fetch: ((c: Fields<object>) => readonly unknown[]) | undefined): string | undefined {
    if (!fetch) return undefined;
    return fetch(this.proxy(info))
      .map((h) => {
        if (!(h instanceof ChildHandle)) throw new TypeError("fetch names collections: (c) => [c.<name>]");
        return this.#infoOf(h.node).name;
      })
      .join(",");
  }

  /** @internal */
  async read(address: Address, plan: string | undefined, txn: Tx | undefined): Promise<object | undefined> {
    let node: Json;
    try {
      node = await this.request("GET", `/v1/aggregates/${address.path}${plan ? `?fetch=${plan}` : ""}`);
    } catch (e) {
      if (e instanceof NotFoundError) return undefined;
      throw e;
    }
    return this.build(address.info, address, node, str(node.version), txn);
  }

  /** @internal */
  async batch(paths: string[], asOf?: string): Promise<{ results: Json[]; version: string }> {
    const body = asOf === undefined ? { paths } : { paths, as_of: asOf };
    const answer = await this.request("POST", "/v1/aggregates:batchGet", body, undefined, true);
    const results = (answer.results as Json[] | undefined) ?? [];
    if (results.length !== paths.length)
      throw new OliviaDbError(0, { detail: `batchGet: ${results.length} results for ${paths.length} paths` });
    for (const r of results)
      if (r.status !== 200 && r.status !== 404) throw OliviaDbError.of(Number(r.status ?? 0), (r.error ?? {}) as Json);
    return { results, version: str(answer.version) };
  }

  /** @internal */
  async getAll(addresses: Address[], txn: Tx | undefined): Promise<object[]> {
    const out: object[] = [];
    for (let start = 0; start < addresses.length; start += GET_ALL) {
      const chunk = addresses.slice(start, start + GET_ALL);
      const { results, version } = await this.batch(chunk.map((a) => a.path));
      for (const [i, r] of results.entries()) {
        if (r.status === 404) this.missing(chunk[i]);
        out.push(this.build(chunk[i].info, chunk[i], r.node as Json, version, txn));
      }
    }
    return out;
  }

  #indexOn(info: Info, fields: Member<object> | readonly Member<object>[]): [Index, FieldInfo[]] {
    const members = Array.isArray(fields) ? (fields as Member<object>[]) : [fields as Member<object>];
    const named = members.map((m) => this.named(info, m));
    const names = named.map((f) => f.name);
    const index = this.#schema.indexes.find(
      (x) =>
        x.on === info.node &&
        same(
          x.fields.map((p) => p.trim().split(/\s+/)[0]),
          names,
        ),
    );
    if (!index) throw new TypeError(`${info.cls.name} has no index on (${names.join(", ")})`);
    return [index, named];
  }

  /** @internal */
  async findBy(
    info: Info,
    fields: Member<object> | readonly Member<object>[],
    values: unknown,
    txn: Tx | undefined,
  ): Promise<object | undefined> {
    const [index, parts] = this.#indexOn(info, fields);
    if (!index.unique) throw new TypeError(`findBy is by a unique index, and ${index.name} is not: use listBy`);
    const given = Array.isArray(values) ? values : [values];
    if (given.length !== parts.length)
      throw new TypeError(`${index.name} has ${parts.length} part(s), not ${given.length}`);
    const key = parts.map((f, i) => encodeKeyPart(text(f, given[i]))).join(",");
    for await (const item of new Listing<object>(this, info, undefined, txn, {
      name: index.name,
      key,
      last: undefined,
    }))
      return item;
    return undefined;
  }

  /** @internal */
  listBy(
    info: Info,
    fields: Member<object> | readonly Member<object>[],
    values: unknown,
    txn: Tx | undefined,
  ): Listing<object> {
    const [index, parts] = this.#indexOn(info, fields);
    if (index.unique) throw new TypeError(`${index.name} is unique: use findBy`);
    const given = Array.isArray(values) ? values : [values];
    if (given.length < parts.length - 1 || given.length > parts.length)
      throw new TypeError(`${index.name}: give equal values for all ${parts.length} part(s), or for all but the last`);
    const key = given.map((v, i) => encodeKeyPart(text(parts[i], v))).join(",");
    const last = given.length < parts.length ? parts[parts.length - 1] : undefined;
    return new Listing<object>(this, info, undefined, txn, { name: index.name, key, last });
  }

  // -- writing --

  /** @internal */
  tracked(obj: object, txn: Tx | undefined): State {
    const state = STATES.get(obj);
    if (state?.db !== this)
      throw new StaleEntity(`this EntityDb did not read or insert this ${obj.constructor.name}: read it first`);
    if (state.stale) throw new StaleEntity(`${state.address.path}: this object is stale, read it again`);
    if (state.txn && state.txn !== txn)
      throw new StaleEntity(`${state.address.path}: read by a transaction that has not committed`);
    return state;
  }

  /** @internal */
  writable(info: Info): Info {
    if (info.projection) throw new TypeError(`${info.cls.name} is a projection: it is read only`);
    return info;
  }

  #classOf(obj: object): Info {
    return this.info(obj.constructor as Class);
  }

  /** The wire values of a new node: every field the application gave. */
  #values(info: Info, obj: object): Json {
    const out: Json = {};
    for (const f of info.fields.values()) {
      if (f.key) continue;
      const v = given(obj, f.name);
      if (v === undefined) {
        if (!f.optional) throw new TypeError(`${info.cls.name}.${f.name} has no value`);
      } else if (v.value !== null) out[f.name] = f.encode(v.value);
    }
    return out;
  }

  #changes(info: Info, state: State, obj: object): Json {
    const out: Json = {};
    for (const f of info.fields.values()) {
      const v = given(obj, f.name);
      if (v === undefined) continue;
      const same_ = f.name === info.disc && v.value === state.loaded.get(f.name);
      const wire = v.value === null ? null : same_ ? v.value : f.encode(v.value);
      if (f.key) {
        if (!same(wire, f.encode(state.address.values[info.keys.indexOf(f)])))
          throw new TypeError(`${info.cls.name}.${f.name}: a key cannot be changed`);
      } else if (!state.loaded.has(f.name) || !same(wire, state.loaded.get(f.name))) out[f.name] = wire;
    }
    return out;
  }

  /** @internal */
  insertWrite(parent: Address | undefined, obj: object): Write {
    const info = this.writable(this.#classOf(obj));
    if (info.disc !== undefined && !info.members.length)
      throw new TypeError(`${info.cls.name}: a new node is of one of its case classes`);
    if (info.place.parent?.node !== parent?.info.node) {
      const how = info.place.parent ? "insertUnder(parent, entity)" : "insert(entity)";
      throw new TypeError(`${info.cls.name}: use ${how}`);
    }
    needOrdinals(parent);
    const address = new Address(
      this,
      info,
      info.keys.map((f) => (obj as Record<string, unknown>)[f.name]),
      parent,
    );
    const wire = { op: "insert", path: address.path, fields: this.#values(info, obj), returning: true };
    return { wire, address, receipt: new Receipt(address), obj };
  }

  /** @internal the checks and the update of the difference between two values (no update: nothing
   *  changed). */
  updateWrite(
    before: object,
    after: object,
    txn: Tx | undefined,
    byField: boolean,
  ): { state: State; checks: (Json & { op: string })[]; write: Write | undefined } {
    const state = this.tracked(before, txn);
    const info = this.writable(state.info ?? state.address.info);
    if (after.constructor !== info.cls)
      throw new TypeError(`update: ${after.constructor.name} is not ${info.cls.name}`);
    const changed = this.#changes(info, state, after);
    if (info.disc !== undefined && info.disc in changed)
      throw new TypeError(`${state.address.path}: a save never changes the case, use changeCase(loaded, next)`);
    if (Object.keys(changed).length === 0) return { state, checks: [], write: undefined };
    const path = state.address.path;
    const checks: (Json & { op: string })[] = [];
    if (byField) {
      const where: Json = {};
      for (const name of Object.keys(changed)) {
        if (!state.loaded.has(name)) throw new StaleEntity(`${path}: ${name} was not read, so it cannot be checked`);
        where[name] = { eq: state.loaded.get(name) };
      }
      checks.push({ op: "check", path, where });
    }
    const wire = { op: "update", path, fields: changed, returning: true };
    const old = after === before ? undefined : before;
    return {
      state,
      checks,
      write: { wire, address: state.address, receipt: new Receipt(state.address), obj: after, old },
    };
  }

  /** @internal one update that makes the node of `loaded` the case of `next` (1.5): the discriminator,
   *  every field of the new case and the common fields that differ. The server drops what the old had. */
  caseWrite(loaded: object, next: object, txn: Tx | undefined): { state: State; write: Write } {
    const state = this.tracked(loaded, txn);
    const root = state.address.info;
    const old = state.info ?? root;
    const info = this.writable(this.#classOf(next));
    if (info.root !== root || !info.members.length || !old.members.length)
      throw new TypeError(
        `changeCase is between case classes of one node type, not ${old.cls.name} to ${info.cls.name}`,
      );
    const address = new Address(
      this,
      info,
      info.keys.map((f) => (next as Record<string, unknown>)[f.name]),
      state.address.parent,
      state.address.twin,
    );
    if (address.path !== state.address.path)
      throw new TypeError(`changeCase: ${address.path} is not the node ${state.address.path}`);
    const fields: Json = {};
    for (const f of info.fields.values()) {
      if (f.key) continue;
      const v = given(next, f.name);
      const own = f.name === info.disc || !root.fields.has(f.name);
      if (v === undefined) {
        if (own) throw new TypeError(`${info.cls.name}.${f.name} has no value`);
        continue;
      }
      const wire = v.value === null ? null : f.encode(v.value);
      if (own || !same(wire, state.loaded.get(f.name))) fields[f.name] = wire;
    }
    const wire = { op: "update", path: state.address.path, fields, returning: true };
    const write = { wire, address: state.address, receipt: new Receipt(state.address), obj: next, old: loaded };
    return { state, write };
  }

  /** Changes the case of a stored node; `loaded` is stale afterwards, `next` is the node. */
  async changeCase<T extends object>(loaded: object, next: T): Promise<Receipt<T>> {
    const { state, write } = this.caseWrite(loaded, next, undefined);
    await this.commit([{ op: "unchanged", path: state.address.path, since: String(state.version) }], [write]);
    return write.receipt as unknown as Receipt<T>;
  }

  /** @internal The guard of an `ifVersion`: the node has not been written since the version. */
  since(path: string, o: IfVersion): (Json & { op: string })[] {
    if (o.ifVersion === undefined) return [];
    return [{ op: "unchanged", path, since: String(Version.parse(String(o.ifVersion))) }];
  }

  async #save<T extends object>(before: object, after: T, byField: boolean, o: IfVersion = {}): Promise<Receipt<T>> {
    const { state, checks, write } = this.updateWrite(before, after, undefined, byField);
    const given = this.since(state.address.path, o);
    if (!write) {
      if (given.length) await this.commit(given, []);
      const r = new Receipt(state.address);
      r.fill(state.version, "", false, after);
      return r as unknown as Receipt<T>;
    }
    if (byField) {
      const writes = checks.map((c): Write => ({
        wire: c,
        address: state.address,
        receipt: new Receipt(state.address),
        byField: true,
      }));
      await this.commit(given, [...writes, write]);
    } else {
      const loaded = { op: "unchanged", path: state.address.path, since: String(state.version) };
      await this.commit([loaded, ...given], [write]);
    }
    return write.receipt as unknown as Receipt<T>;
  }

  /** Insert a new root aggregate `obj` and begin tracking it. Throws on 409 duplicate key. */
  async insert<T extends object>(obj: T): Promise<Receipt<T>> {
    const w = this.insertWrite(undefined, obj);
    await this.commit([], [w]);
    return w.receipt as unknown as Receipt<T>;
  }

  /** Insert a new child `obj` under `parent` (an {@link Address}, {@link Ref}, or tracked entity). */
  async insertUnder<T extends object>(parent: Address | object, obj: T): Promise<Receipt<T>> {
    const w = this.insertWrite(this.resolve(parent), obj);
    await this.commit([], [w]);
    return w.receipt as unknown as Receipt<T>;
  }

  /**
   * Persist modified fields of tracked `obj`, guarded by its loaded version. `ifVersion` adds the
   * guard of a version the caller read earlier, such as the `ETag` of a former request: the node
   * must not have been written since it. Throws {@link ConcurrentUpdate} on conflict.
   */
  save<T extends object>(obj: T, o?: IfVersion): Promise<Receipt<T>> {
    return this.#save(obj, obj, false, o);
  }
  /** Persist the diff from tracked `before` to `after`, guarded by `before`'s version and, when
   *  given, by `ifVersion` (see {@link EntityDb.save}). */
  update<T extends object>(before: T, after: T, o?: IfVersion): Promise<Receipt<T>> {
    return this.#save(before, after, false, o);
  }
  /** Persist modified fields of tracked `obj`, guarding only the changed fields instead of the whole version. */
  saveByField<T extends object>(obj: T): Promise<Receipt<T>> {
    return this.#save(obj, obj, true);
  }
  /** Persist the diff from tracked `before` to `after`, guarding only the changed fields. */
  updateByField<T extends object>(before: T, after: T): Promise<Receipt<T>> {
    return this.#save(before, after, true);
  }

  /** Delete a node by {@link Address} (unconditional) or tracked entity (guarded by its loaded
   *  version); `ifVersion` as in {@link EntityDb.save}. */
  async delete<T extends object>(target: Address<T> | T, o: IfVersion = {}): Promise<Receipt<T>> {
    const checks: (Json & { op: string })[] = [];
    let address: Address;
    let obj: object | undefined;
    if (target instanceof Address) address = target;
    else {
      const state = this.tracked(target, undefined);
      this.writable(state.info ?? state.address.info);
      address = state.address;
      obj = target;
      checks.push({ op: "unchanged", path: address.path, since: String(state.version) });
    }
    checks.push(...this.since(address.path, o));
    const w: Write = { wire: { op: "delete", path: address.path }, address, receipt: new Receipt(address), obj };
    await this.commit(checks, [w]);
    return w.receipt as unknown as Receipt<T>;
  }

  // -- committing --

  /** A write of one node without a guard, over its own route. */
  async #single(write: Write, key: string | undefined): Promise<Json> {
    const headers = key === undefined ? undefined : { "idempotency-key": key };
    const route = `/v1/aggregates/${write.address.path}`;
    const resend = key === undefined ? undefined : true;
    const answer =
      write.wire.op === "insert"
        ? await this.request("POST", route, { fields: write.wire.fields, returning: true }, headers, resend)
        : await this.request("DELETE", route, undefined, headers, resend);
    return { ...answer, results: [{ op: write.wire.op, values: answer.values, path: answer.path }] };
  }

  /** Sends one request, again under the same key while its outcome is unknown (5.5). */
  async #submit(checks: (Json & { op: string })[], writes: Write[], key: string | undefined): Promise<Json> {
    const alone = !checks.length && writes.length === 1 && ["insert", "delete"].includes(writes[0].wire.op);
    const once = (): Promise<Json> => {
      if (alone) return this.#single(writes[0], key);
      const body: Json = { ops: [...checks, ...writes.map((w) => w.wire)] };
      if (key !== undefined) body.idempotency_key = key;
      return this.request("POST", "/v1/txn", body, undefined, key === undefined ? undefined : true);
    };
    let unknown: OutcomeUnknownError | undefined;
    let lastRefusal: OliviaDbError | undefined;
    const tries = key === undefined ? 1 : 1 + KEYED_RESENDS;
    for (let sent = 0; sent < tries; sent++) {
      try {
        return await once();
      } catch (e) {
        if (e instanceof OutcomeUnknownError) {
          unknown = e;
          lastRefusal = undefined;
        } else if (e instanceof UnavailableError) {
          if (!unknown) throw e;
          lastRefusal = e;
        } else if (e instanceof OliviaDbError) {
          // 0.7.1 names it by `reason`; 0.7.0 only in the detail.
          const notKept = e.reason === "idempotency-not-kept" || e.detail.startsWith("idempotency_key:");
          if (key !== undefined && e.status === 422 && notKept) {
            // The profile keeps no result for a key: nothing was done, send it without one.
            this.#keyed = false;
            return this.#submit(checks, writes, undefined);
          }
          if (!unknown) throw e;
          lastRefusal = e;
          break;
        } else throw e;
      }
      if (sent < KEYED_RESENDS && key !== undefined) await sleep(100 << sent);
    }
    if (lastRefusal !== undefined && unknown !== undefined) {
      const detail = `${String(unknown.problem.detail)}; then ${String(lastRefusal.problem.detail)}`;
      throw new OutcomeUnknown(504, { ...unknown.problem, type: "outcome-unknown", detail, retryable: false }, key);
    }
    throw new OutcomeUnknown(unknown!.status, unknown!.problem, key);
  }

  /** @internal */
  async commit(checks: (Json & { op: string })[], writes: Write[], key?: string): Promise<void> {
    if (key === undefined && this.#keyed) key = crypto.randomUUID().replaceAll("-", "");
    let answer: Json;
    try {
      answer = await this.#submit(checks, writes, key);
    } catch (e) {
      if (e instanceof OutcomeUnknown) this.#spoil(writes);
      else if (e instanceof OliviaDbError) this.#refused(e, checks, writes);
      throw e;
    }
    this.#committed(answer, checks.length, writes);
  }

  /** After an unknown outcome no object written is known to hold the server's values. */
  #spoil(writes: Write[]): void {
    for (const w of writes)
      for (const obj of [w.old, w.wire.op !== "insert" ? w.obj : undefined]) {
        const state = obj && STATES.get(obj);
        if (state) state.stale = true;
      }
  }

  /** Throws the exception a refusal becomes (6); returns when it stays the client's error. */
  #refused(e: OliviaDbError, checks: (Json & { op: string })[], writes: Write[]): void {
    const i = e.opIndex ?? (!checks.length && writes.length === 1 ? 0 : undefined);
    const changed = (e.status === 412 && e.reason === "changed") || e instanceof GoneError;
    if (i !== undefined && i < checks.length) {
      if (changed && checks[i].op === "unchanged") throw new ConcurrentUpdate(e.status, e.problem);
      return;
    }
    if (i === undefined || i - checks.length >= writes.length) return;
    const w = writes[i - checks.length];
    const info = w.address.info;
    const about = { address: w.address, index: undefined, condition: undefined, cause: e };
    if (w.raises && e.status === 412) throw new w.raises({ ...about, kind: "check" });
    if (w.byField && e.status === 412) throw new ConcurrentUpdate(e.status, e.problem);
    if (e.status === 404) this.missing(w.address, e);
    if (e.status === 409 && e.reason === "exists") {
      const declared = info.node.options.alreadyExists;
      if (declared) throw new declared({ ...about, kind: "already_exists" });
    } else if (e.status === 409 && e.reason === "unique-index") {
      const declared = this.#schema.indexes.find((x) => x.name === e.index)?.raises;
      if (declared) throw new declared({ ...about, kind: "unique_index", index: e.index });
    } else if (e.status === 412 && e instanceof ConditionFailedError && e.conditionName !== undefined) {
      const declared = info.conditions[e.conditionName]?.raises;
      if (declared) throw new declared({ ...about, kind: "condition", condition: e.conditionName });
    }
  }

  #committed(answer: Json, skip: number, writes: Write[]): void {
    const version = str(answer.version);
    const results = (answer.results as Json[] | undefined) ?? [];
    for (const [n, w] of writes.entries()) {
      const result = results[skip + n] ?? {};
      const op = str(result.op, w.wire.op);
      // An inserted node's path says which of the nodes with its key it is.
      const level = str(result.path).split("/").pop() ?? "";
      if (w.wire.op === "insert" && w.address.twin === undefined && level.includes("~")) {
        const { info, values, parent } = w.address;
        w.address = new Address(this, info, values, parent, level.slice(level.indexOf("~") + 1));
        (w.receipt as { address: Address }).address = w.address;
      }
      if (w.old) {
        const old = STATES.get(w.old);
        if (old) old.stale = true;
      }
      let value: object | undefined;
      let unreadable: { error: unknown } | undefined;
      if (w.wire.op !== "delete" && w.wire.op !== "check") {
        // The write is committed: nothing thrown here may look like its failure.
        try {
          value = this.#refresh(w, result.values as Json | undefined, version);
        } catch (error) {
          unreadable = { error };
          const state = w.obj && STATES.get(w.obj);
          if (state) {
            state.stale = true;
            state.txn = undefined;
          }
        }
      }
      w.receipt.fill(
        version ? Version.parse(version) : undefined,
        outcomeOf(op),
        Boolean(answer.replayed ?? false),
        value,
        unreadable,
      );
    }
  }

  #whole(info: Info, values: Json | undefined): boolean {
    // A field the answer does not have is one the profile does not show (1.2): not the whole node.
    const given = (f: FieldInfo) => f.name in values! && (f.optional || values![f.name] !== null);
    return values !== undefined && [...info.fields.values()].every((f) => f.key || given(f));
  }

  /** The written object with every field as the node now is, or stale (3.1). */
  #refresh(write: Write, values: Json | undefined, version: string): object | undefined {
    const obj = write.obj;
    let info = write.address.info;
    if (info.cases.size) {
      if (obj) info = this.#classOf(obj);
      else if (values && info.disc! in values) info = this.concrete(info, values, write.address);
    }
    let state = obj && STATES.get(obj);
    if (state?.db !== this)
      state = { db: this, address: write.address, version: undefined, loaded: new Map(), stale: false, txn: undefined };
    state.address = write.address;
    state.txn = undefined;
    const whole = this.#whole(info, values);
    if (!obj)
      // increment or set by address: there is no object to refresh
      return whole ? this.build(info, write.address, { fields: values! }, version, undefined) : undefined;
    STATES.set(obj, state);
    if (!whole) {
      state.stale = true;
      return undefined;
    }
    this.#fill(info, obj, state, values!, version);
    return obj;
  }

  // -- transactions (5) --

  /** Runs `work` once and commits it. */
  transaction<R>(work: (tx: Tx) => Promise<R> | R, o: { key?: string } = {}): Promise<R> {
    return this.runTxn(work, { ...o, maxAttempts: 1 });
  }

  /** Runs `work(tx)` and commits it, again when a node it read changed. `work` may run more than once:
   *  mail and payments that must happen once go after the commit. With a `key` of the application,
   *  `AlreadyCommitted` says the transaction of this key is done. */
  async runTxn<R>(work: (tx: Tx) => Promise<R> | R, o: TxnOptions = {}): Promise<R> {
    const { key, maxAttempts = 1 + TXN_RETRIES } = o;
    if (key !== undefined) {
      const stored = await this.txnResult(key);
      if (stored) throw new AlreadyCommitted(key, stored);
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const tx = new Tx(this);
      try {
        const result = await work(tx);
        await tx.commitRun(key);
        return result;
      } catch (e) {
        tx.abandon();
        if (!(e instanceof Again)) throw e;
        if (attempt === maxAttempts) throw e.error;
        await sleep(pause(attempt));
      }
    }
    throw new RangeError("maxAttempts is at least 1");
  }

  /** The stored result of the write under this idempotency key; `undefined` when the server keeps none
   *  (never committed, or older than the profile keeps). */
  async txnResult(key: string): Promise<TxnResult | undefined> {
    let answer: Json;
    try {
      answer = await this.request("POST", "/v1/txn", { lookup: true, idempotency_key: key }, undefined, true);
    } catch (e) {
      if (e instanceof NotFoundError) return undefined;
      throw e;
    }
    const shown = str(answer.version);
    const version = shown ? Version.parse(shown) : undefined;
    const receipts: Receipt[] = [];
    for (const result of (answer.results as Json[] | undefined) ?? []) {
      const op = str(result.op);
      // A `require` is stored as an `update` and stays: it advances the node's version.
      if (op === "unchanged" || op === "check" || op === "read") continue;
      const address = this.parse(String(result.path));
      const values = result.values as Json | undefined;
      let value: object | undefined;
      let unreadable: { error: unknown } | undefined;
      try {
        let info = address.info;
        if (info.cases.size && values && info.disc! in values) info = this.concrete(info, values, address);
        if (this.#whole(info, values)) value = this.build(address.info, address, { fields: values! }, shown, undefined);
      } catch (error) {
        unreadable = { error }; // committed: the receipt's `value` says so
      }
      const r = new Receipt(address);
      r.fill(version, outcomeOf(op), true, value, unreadable);
      receipts.push(r);
    }
    return { version, receipts };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
/** The pause before the next attempt (`sdk-dsl.md` 3): jittered, growing. */
const pause = (attempt: number): number => Math.random() * Math.min(1000, 20 * 2 ** (attempt - 1));

// ---- transactions ----

/** A dependency of the attempt changed: `work` may run again. */
class Again extends Error {
  readonly error: ConcurrentUpdate;
  constructor(error: ConcurrentUpdate) {
    super(error.message);
    this.error = error;
  }
}

interface Dependency {
  version: string;
  node: Json | undefined; // as read; undefined: it was not there
  subtree: boolean;
}

/**
 * One attempt of a transaction: first read, then write.
 *
 * @example
 * ```ts
 * import type { EntityDb } from "@olivia-db/client/model";
 *
 * class Account {
 *   id = "";
 *   balance = 0;
 * }
 * async function deposit(db: EntityDb, id: string, delta: number): Promise<void> {
 *   const addr = db.ref(Account, id);
 *   const res = await db.transaction(
 *     async (tx) => {
 *       const acc = await tx.get(addr);
 *       acc.balance += delta;
 *       return tx.save(acc);
 *     },
 *     { key: `deposit:${id}:${delta}` },
 *   );
 *   console.log(res.outcome, res.replayed, res.value?.balance);
 * }
 * ```
 */
export class Tx {
  readonly #db: EntityDb;
  readonly #deps = new Map<string, Dependency>();
  readonly #cache = new Map<string, object | undefined>();
  readonly #writes: Write[] = [];
  readonly #written = new Set<string>();
  /** The guards of the caller's `ifVersion`. */
  readonly #given: (Json & { op: string })[] = [];
  #reading: Promise<unknown> = Promise.resolve();
  #done = false;
  /** @internal every object this run built */
  readonly objects: object[] = [];

  /** @internal */
  constructor(db: EntityDb) {
    this.#db = db;
  }

  /** Build the {@link Address} of a root aggregate `cls` with `key`. */
  ref<T extends object>(cls: Class<T>, key: unknown): Address<T> {
    return this.#db.ref(cls, key);
  }

  // -- reads --

  #open(): void {
    if (this.#done) throw new TxnClosedError("this transaction has ended");
  }

  /** @internal */
  mayRead(): void {
    this.#open();
    if (this.#writes.length) throw new ReadAfterWrite("read first, then write: this run has queued a write");
  }

  /** @internal `list(parent)`: the parent and everything under it. */
  listed(parent: Address | undefined, version: string): void {
    if (!parent) return;
    const dep = this.#deps.get(parent.path);
    if (dep) dep.subtree = true;
    else this.#deps.set(parent.path, { version, node: {}, subtree: true });
  }

  /** One read of a run at a time, so that a second read of an address gives the first's answer. */
  #read<R>(read: () => Promise<R>): Promise<R> {
    this.mayRead();
    const next = this.#reading.then(() => {
      this.mayRead();
      return read();
    });
    this.#reading = next.catch(() => {});
    return next;
  }

  /** Point reads by `batchGet`, with the ancestors that are not known to be there. */
  async #points(addresses: Address[]): Promise<(object | undefined)[]> {
    const wanted = new Map<string, Address>();
    for (const address of addresses) {
      if (this.#cache.has(address.path)) continue;
      const chain = [address];
      for (let a = address.parent; a; a = a.parent) if (!this.#cache.get(a.path)) chain.push(a);
      for (const a of chain.reverse()) if (!wanted.has(a.path)) wanted.set(a.path, a);
    }
    const asked = [...wanted.values()];
    const nodes = new Map<string, { node: Json | undefined; version: string }>();
    for (let start = 0; start < asked.length; start += GET_ALL) {
      const chunk = asked.slice(start, start + GET_ALL);
      const { results, version } = await this.#db.batch(chunk.map((a) => a.path));
      for (const [i, r] of results.entries())
        nodes.set(chunk[i].path, { node: r.status === 404 ? undefined : (r.node as Json), version });
    }
    for (const address of addresses) {
      if (this.#cache.has(address.path)) continue;
      const { node, version } = nodes.get(address.path)!;
      if (node === undefined) {
        // The highest absent node is the guard: nothing under it can appear without it.
        let top = address;
        while (top.parent && nodes.has(top.parent.path) && !nodes.get(top.parent.path)!.node) top = top.parent;
        if (!this.#deps.has(top.path))
          this.#deps.set(top.path, { version: nodes.get(top.path)!.version, node: undefined, subtree: false });
        this.#cache.set(address.path, undefined);
      } else {
        this.#cache.set(address.path, this.#db.build(address.info, address, node, version, this));
        if (!this.#deps.has(address.path)) this.#deps.set(address.path, { version, node, subtree: false });
      }
    }
    return addresses.map((a) => this.#cache.get(a.path));
  }

  /** Read `at` inside the transaction and record a dependency (including absence); returns `undefined` if absent. */
  find<T extends object>(at: Address<T> | Ref<T>): Promise<T | undefined> {
    return this.#read(async () => (await this.#points([this.#db.resolve(at)]))[0] as T | undefined);
  }

  /** Read `at` inside the transaction (optionally with `o.fetch`) and record a dependency; throws on 404. */
  get<T extends object>(at: Address<T> | Ref<T>, o: GetOptions<T> = {}): Promise<T> {
    return this.#read(async () => {
      const a = this.#db.resolve(at);
      if (!o.fetch) return ((await this.#points([a]))[0] ?? this.#db.missing(a)) as T;
      const v = await this.#db.read(a, this.#db.plan(a.info, o.fetch as never), this);
      if (!v) {
        await this.#points([a]); // the absence is guarded as that of any point read
        return this.#db.missing(a);
      }
      const dep = this.#deps.get(a.path);
      if (dep) dep.subtree = true;
      else this.#deps.set(a.path, { version: String(STATES.get(v)!.version), node: {}, subtree: true });
      if (!this.#cache.has(a.path)) this.#cache.set(a.path, v);
      return v as T;
    });
  }

  /** Batch-read all `ats` inside the transaction and record dependencies; throws on 404 if any is absent. */
  getAll<T extends object>(ats: readonly (Address<T> | Ref<T>)[]): Promise<T[]> {
    return this.#read(async () => {
      const resolved = ats.map((a) => this.#db.resolve(a));
      const found = await this.#points(resolved);
      return found.map((v, i) => (v ?? this.#db.missing(resolved[i])) as T);
    });
  }

  /** Reads at once, like `get`, and adds no dependency. */
  peek<T extends object>(at: Address<T> | Ref<T>): Promise<T> {
    return this.#read(async () => {
      const a = this.#db.resolve(at);
      return ((await this.#db.read(a, undefined, this)) ?? this.#db.missing(a)) as T;
    });
  }

  /** Start a guarded {@link Listing} of child type `cls` under `parent`, adding a subtree dependency. */
  list<T extends object>(cls: Class<T>, parent: Address | object): Listing<T> {
    this.mayRead();
    const info = this.#db.info(cls);
    const p = this.#db.resolve(parent);
    if (info.place.parent?.node !== p.info.node)
      throw new TypeError(`${cls.name} is not a child of ${p.info.cls.name}`);
    return new Listing<T>(this.#db, info, p, this);
  }

  /** Start an unguarded {@link Listing} of root aggregate `cls`. */
  listUnguarded<T extends object>(cls: Class<T>): Listing<T> {
    this.mayRead();
    return new Listing<T>(this.#db, this.#db.info(cls), undefined, undefined);
  }

  /** Look up one node by a unique index without adding an index-level dependency. */
  findByUnguarded<T extends object>(
    cls: Class<T>,
    fields: Member<T> | readonly Member<T>[],
    values: unknown,
  ): Promise<T | undefined> {
    return this.#read(
      async () => (await this.#db.findBy(this.#db.info(cls), fields as never, values, this)) as T | undefined,
    );
  }

  /** Start an unguarded {@link Listing} over a non-unique secondary index. */
  listByUnguarded<T extends object>(
    cls: Class<T>,
    fields: Member<T> | readonly Member<T>[],
    values: unknown = [],
  ): Listing<T> {
    this.mayRead();
    return this.#db.listBy(this.#db.info(cls), fields as never, values, this) as Listing<T>;
  }

  // -- writes --

  #queue<T extends object>(write: Write): Receipt<T> {
    this.#writes.push(write);
    return write.receipt as unknown as Receipt<T>;
  }

  /** Queue an insert of root aggregate `obj` for commit. */
  insert<T extends object>(obj: T): Receipt<T> {
    this.#open();
    return this.#queue(this.#db.insertWrite(undefined, obj));
  }

  /** Queue an insert of child `obj` under `parent` for commit. */
  insertUnder<T extends object>(parent: Address | object, obj: T): Receipt<T> {
    this.#open();
    return this.#queue(this.#db.insertWrite(this.#db.resolve(parent), obj));
  }

  #mine(obj: object): State {
    const state = this.#db.tracked(obj, this);
    if (state.txn !== this)
      throw new StaleEntity(`${state.address.path}: a transaction writes only objects its own run read`);
    return state;
  }

  #once(path: string): void {
    if (this.#written.has(path)) throw new DuplicateWrite(`${path}: written twice in one run`);
    this.#written.add(path);
  }

  /** An object from `peek` or an unguarded read gets a guard. */
  #guard(state: State): void {
    if (!this.#deps.has(state.address.path))
      this.#deps.set(state.address.path, { version: String(state.version), node: {}, subtree: false });
  }

  /** Queue a variant case change from tracked `loaded` to `next`. */
  changeCase<T extends object>(loaded: object, next: T): Receipt<T> {
    this.#open();
    const state = this.#mine(loaded);
    const { write } = this.#db.caseWrite(loaded, next, this);
    this.#once(state.address.path);
    this.#guard(state);
    return this.#queue(write);
  }

  #save<T extends object>(before: object, after: T, byField: boolean, o: IfVersion = {}): Receipt<T> {
    this.#open();
    const state = this.#mine(before);
    const { checks, write } = this.#db.updateWrite(before, after, this, byField);
    this.#given.push(...this.#db.since(state.address.path, o));
    if (!write) {
      const r = new Receipt(state.address);
      r.fill(state.version, "", false, after);
      return r as unknown as Receipt<T>;
    }
    this.#once(state.address.path);
    if (byField) {
      for (const c of checks)
        this.#queue({ wire: c, address: state.address, receipt: new Receipt(state.address), byField: true });
    } else this.#guard(state);
    return this.#queue(write);
  }

  /** Queue modified fields of `obj` read by this attempt. `ifVersion` is the version the caller
   *  read earlier (see {@link EntityDb.save}); a run it refuses is not repeated. */
  save<T extends object>(obj: T, o?: IfVersion): Receipt<T> {
    return this.#save(obj, obj, false, o);
  }
  /** Queue the diff from `before` (read by this attempt) to `after`; `ifVersion` as in `save`. */
  update<T extends object>(before: T, after: T, o?: IfVersion): Receipt<T> {
    return this.#save(before, after, false, o);
  }
  /** Queue modified fields of `obj` guarded only on the changed fields. */
  saveByField<T extends object>(obj: T): Receipt<T> {
    return this.#save(obj, obj, true);
  }
  /** Queue the diff from `before` to `after` guarded only on the changed fields. */
  updateByField<T extends object>(before: T, after: T): Receipt<T> {
    return this.#save(before, after, true);
  }

  /** Queue a delete of `target` (an {@link Address} or an entity read by this attempt);
   *  `ifVersion` as in `save`. */
  delete<T extends object>(target: Address<T> | T, o: IfVersion = {}): Receipt<T> {
    this.#open();
    let address: Address;
    let obj: object | undefined;
    if (target instanceof Address) address = target;
    else {
      const state = this.#mine(target);
      this.#db.writable(state.info ?? state.address.info);
      address = state.address;
      obj = target;
      this.#guard(state);
    }
    this.#given.push(...this.#db.since(address.path, o));
    return this.#queue({ wire: { op: "delete", path: address.path }, address, receipt: new Receipt(address), obj });
  }

  #target(target: Address | object): Address {
    this.#open();
    return this.#db.resolve(target);
  }

  /** Queue an atomic server-side addition of `amount` to numeric `field` on `target`. */
  increment<T extends object>(target: Address<T> | T, field: (c: Fields<T>) => unknown, amount: unknown): Receipt<T> {
    const a = this.#target(target);
    const f = this.#db.named<T>(this.#db.infoFor(target, a), field);
    const obj = target instanceof Address ? undefined : target;
    const wire = { op: "update", path: a.path, add: { [f.name]: f.encode(amount) }, returning: true };
    return this.#queue({ wire, address: a, receipt: new Receipt(a), obj });
  }

  /** Queue an atomic server-side assignment of `field` to `value` (`null` clears an optional field). */
  set<T extends object>(target: Address<T> | T, field: (c: Fields<T>) => unknown, value: unknown): Receipt<T> {
    const a = this.#target(target);
    const f = this.#db.named<T>(this.#db.infoFor(target, a), field);
    const obj = target instanceof Address ? undefined : target;
    const fields = { [f.name]: value === null ? null : f.encode(value) };
    const wire = { op: "update", path: a.path, fields, returning: true };
    return this.#queue({ wire, address: a, receipt: new Receipt(a), obj });
  }

  /** Queue a server-side field condition check on `target`; throws `o.raises` or 412 on refusal. */
  check<T extends object>(
    target: Address<T> | T,
    condition: (c: Fields<T>) => Cond,
    o: { raises?: ExceptionClass } = {},
  ): void {
    const a = this.#target(target);
    const where = asCond(condition(this.#db.proxy<T>(a.info))).wire;
    this.#queue({
      wire: { op: "check", path: a.path, where },
      address: a,
      receipt: new Receipt(a),
      raises: o.raises,
    });
  }

  /** Queue a named schema condition declared with `condition()` on `target`. */
  require<T extends object>(target: Address<T> | T, condition: (c: Fields<T>) => DeclaredHandle): void {
    const a = this.#target(target);
    const h = condition(this.#db.proxy<T>(a.info));
    if (!(h instanceof DeclaredHandle)) throw new TypeError("require names a declared condition: (c) => c.<condition>");
    this.#queue({
      wire: { op: "update", path: a.path, fields: {}, require: [h.conditionName] },
      address: a,
      receipt: new Receipt(a),
      last: h.def.expression.trim().split(/\s+/)[0] === "after",
    });
  }

  // -- the end --

  /** @internal the objects of a refused or abandoned attempt are stale. */
  abandon(): void {
    this.#done = true;
    for (const obj of this.objects) {
      const state = STATES.get(obj);
      if (state) {
        state.stale = true;
        state.txn = undefined;
      }
    }
  }

  /** After the commit. An object of a node the run wrote, other than the one the write refreshed, still
   *  has the values from before: it is stale. */
  #release(): void {
    this.#done = true;
    const written = new Set(this.#writes.filter((w) => w.wire.op !== "check").map((w) => w.address.path));
    const refreshed = new Set(this.#writes.filter((w) => w.wire.op !== "delete").map((w) => w.obj));
    for (const obj of this.objects) {
      const state = STATES.get(obj);
      if (state) {
        state.txn = undefined;
        if (written.has(state.address.path) && !refreshed.has(obj)) state.stale = true;
      }
    }
  }

  #dependencyOps(): (Json & { op: string })[] {
    return [...this.#deps].map(([path, d]) => ({
      op: "unchanged",
      path,
      since: d.version,
      ...(d.subtree ? { scope: "aggregate" } : {}),
    }));
  }

  /** A run that only read nodes is confirmed by one snapshot that shows them as read. */
  async #confirm(): Promise<void> {
    const paths = [...this.#deps.keys()];
    const { results } = await this.#db.batch(paths);
    for (const [i, [path, d]] of [...this.#deps].entries()) {
      const r = results[i];
      const node = (r.node ?? {}) as Json;
      const unchanged =
        r.status === 404
          ? d.node === undefined
          : d.node !== undefined && ["layout", "fields"].every((m) => same(node[m], d.node![m]));
      if (!unchanged)
        throw new Again(
          new ConcurrentUpdate(412, {
            type: "https://olivia-db.com/problems/precondition-failed",
            reason: "changed",
            path,
            detail: `${path}: changed after it was read`,
          }),
        );
    }
  }

  /** @internal */
  async commitRun(key: string | undefined): Promise<void> {
    this.#done = true;
    const dependencies = this.#dependencyOps();
    const checks = [...dependencies, ...this.#given];
    // Sent in this order, so a refusal's `op_index` names the write at the same place in the list.
    this.#writes.sort((a, b) => Number(a.last ?? false) - Number(b.last ?? false));
    if (!this.#writes.length) {
      if (!checks.length) return;
      if (!this.#given.length && checks.length <= GET_ALL && ![...this.#deps.values()].some((d) => d.subtree)) {
        await this.#confirm();
        this.#release();
        return;
      }
    }
    try {
      await this.#db.commit(checks, this.#writes, key);
    } catch (e) {
      if (e instanceof ConcurrentUpdate) {
        const i = e.opIndex;
        // What the caller's version refuses stays refused: only a read of this run is repeated.
        if (i !== undefined && i < dependencies.length) throw new Again(e);
      }
      throw e;
    }
    this.#release();
  }
}

brandErrors({
  NotLoaded,
  StaleEntity,
  ReadAfterWrite,
  DuplicateWrite,
  ConcurrentUpdate,
  OutcomeUnknown,
  AlreadyCommitted,
});
