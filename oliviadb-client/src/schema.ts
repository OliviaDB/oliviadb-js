// SPDX-License-Identifier: Apache-2.0
import { brandErrors } from "./brand.ts";
import type { PlainDate, Instant } from "./dsl.ts";
import type { Ref } from "./model.ts";
import type { Decimal } from "./v2.ts";

/** The text of a schema type, carrying the TypeScript type of its values (used by `./model`). */
export type TypeText<T = unknown> = string & { readonly __oliviadbValue?: T };

/**
 * Code-first schemas: a builder whose result is the `.olv` schema text (docs/schema-language.md).
 * The `.olv` is the source of truth; this module writes it in the layout of `oliviadb schema fmt`
 * and checks nothing the schema language checks (`oliviadb schema check` does).
 *
 * ```ts
 * import { aggregate, child, f, k, schema, t } from "@olivia-db/client/schema";
 *
 * const Account = child("Account", {
 *   key: [k("number", t.string(20))], unique: true,
 *   fields: { currency: f(t.string(3)), balance: f(t.decimal(18, 2)) },
 * });
 * const Customer = aggregate("Customer", {
 *   key: [k("id", t.string(12))],
 *   fields: { name: f(t.string(80), { pii: "name", label: "Full name" }) },
 *   children: [Account],
 * });
 * export default schema("bank", 1, { aggregates: [Customer] });
 * ```
 *
 * Every size is written by the author. Field numbers are kept in the schema's lock file.
 * Tools: `oliviadb-schema` (schema-tools.ts) emits the text, plans it against the deployed
 * schema and, switched on explicitly and for development only, deploys compatible changes.
 */

/** Types of the schema language, as the text writes them. */
export const t = {
  string: (n: number, collation?: string): TypeText<string> =>
    collation ? `string(${n}, ${collation})` : `string(${n})`,
  text: "text" as TypeText<string>,
  int8: "int8" as TypeText<number>,
  int16: "int16" as TypeText<number>,
  int32: "int32" as TypeText<number>,
  int64: "int64" as TypeText<bigint>,
  uint8: "uint8" as TypeText<number>,
  uint16: "uint16" as TypeText<number>,
  uint32: "uint32" as TypeText<number>,
  uint64: "uint64" as TypeText<bigint>,
  decimal: (precision: number, scale?: number): TypeText<Decimal> =>
    scale === undefined ? `decimal(${precision})` : `decimal(${precision},${scale})`,
  date: "date" as TypeText<PlainDate>,
  timestamp: "timestamp" as TypeText<Instant>,
  bool: "bool" as TypeText<boolean>,
  float64: "float64" as TypeText<number>,
  bytes: (n: number): TypeText<Uint8Array> => `bytes(${n})`,
  /** `enum { name = "stored", ... }`: the members' names and the values stored. A value is a name. */
  enum: <const M extends Record<string, string>>(members: M): TypeText<keyof M & string> =>
    `enum { ${Object.entries(members)
      .map(([n, v]) => `${n} = ${quote(v)}`)
      .join(", ")} }`,
  ref: <T = unknown>(path: string, onDelete?: "restrict" | "cascade" | "keep"): TypeText<Ref<T>> =>
    `ref ${path}${onDelete ? ` on delete ${onDelete}` : ""}`,
} as const;

/** A value of the application's own type, stored as `type` (`f(value(t.string(12), from, to))`). */
export interface ValueType<T, W = unknown> {
  type: TypeText<W>;
  from(stored: W): T;
  to(value: T): W;
}

/** Wrap a schema scalar type `type` with custom `from`/`to` conversions for an application value type. */
export function value<W, T>(type: TypeText<W>, from: (stored: W) => T, to: (value: T) => W): ValueType<T, W> {
  return { type, from, to };
}

/** A condition a node type declares (`condition NAME: [after] EXPRESSION`, `schema.md` 4.13). */
export interface ConditionDef {
  expression: string;
  /** The exception a refusal of `tx.require` becomes (`./model`), built from a `Refusal`. */
  raises?: ExceptionClass;
}

/** Constructor for a domain exception built from a server {@link Refusal}. */
export type ExceptionClass = new (refusal: import("./model.ts").Refusal) => Error;

/** Declare a named node condition (`condition NAME: [after] EXPRESSION`) with optional custom error class. */
export function condition(expression: string, options: { raises?: ExceptionClass } = {}): ConditionDef {
  return { expression, ...options };
}

/** Metadata and evolution options for a declared schema field. */
export interface FieldOptions {
  /** Personal data: `true` for class `personal`, or the class's name. */
  pii?: boolean | string;
  label?: string;
  description?: string;
  /** The field may have no value (`optional` in the schema language). A key part cannot be optional. */
  optional?: boolean;
  /** `renamed from`: the field's former names (needed when its number is not written). */
  renamedFrom?: string | string[];
}

/** A declared field definition produced by {@link f}. */
export interface Field<T = unknown> extends FieldOptions {
  /** Left out, `oliviadb` keeps it in the schema's lock file. */
  number?: number;
  type: string;
  /** The conversion of a `value(..)` type. */
  codec?: ValueType<unknown>;
  readonly __oliviadbValue?: T;
}

/** A declared key part definition produced by {@link k}. */
export interface KeyPart<N extends string = string, T = unknown> {
  name: N;
  type: string;
  desc: boolean;
  codec?: ValueType<unknown>;
  readonly __oliviadbValue?: T;
}

/** A schema definition is invalid (duplicate field number, unknown type, stray index target, etc.). */
export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

const SCALAR_TYPES = new Set([
  "text",
  "int8",
  "int16",
  "int32",
  "int64",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "date",
  "timestamp",
  "bool",
  "float64",
]);

function validateType(where: string, ty: string): void {
  const s = ty.trim();
  if (SCALAR_TYPES.has(s)) return;
  if (/^string\(\s*[1-9]\d*(\s*,\s*[A-Za-z0-9_.-]+)?\s*\)$/.test(s)) return;
  if (/^bytes\(\s*[1-9]\d*\s*\)$/.test(s)) return;
  if (/^decimal\(\s*[1-9]\d*(\s*,\s*\d+)?\s*\)$/.test(s)) return;
  if (/^enum\s*\{[\s\S]+\}$/.test(s)) return;
  if (/^ref\s+\S+/.test(s)) return;
  throw new SchemaError(`${where}: unknown or malformed schema type "${ty}"`);
}

type Declared<T> = TypeText<T> | ValueType<T, unknown>;

function declared(type: Declared<unknown>): { type: string; codec?: ValueType<unknown> } {
  return typeof type === "string" ? { type } : { type: type.type, codec: type };
}

/** A field: `f(type)`, its number kept in the schema's lock file, or `f(number, type)` with the
 *  number written (its identity, never reused for another type). */
export function f<T>(type: Declared<T>, options: FieldOptions & { optional: true }): Field<T | null>;
export function f<T>(type: Declared<T>, options?: FieldOptions): Field<T>;
export function f<T>(number: number, type: Declared<T>, options: FieldOptions & { optional: true }): Field<T | null>;
export function f<T>(number: number, type: Declared<T>, options?: FieldOptions): Field<T>;
export function f(a: unknown, b?: unknown, c: FieldOptions = {}): Field {
  if (typeof a === "number") {
    if (!Number.isInteger(a) || a < 1) {
      throw new SchemaError(`field number must be a positive integer, got ${a}`);
    }
    return { number: a, ...declared(b as Declared<unknown>), ...c };
  }
  return { ...declared(a as Declared<unknown>), ...(b as FieldOptions | undefined) };
}

/** A key part; `desc` sorts it newest first. */
export function k<const N extends string, T>(
  name: N,
  type: Declared<T>,
  options: { desc?: boolean } = {},
): KeyPart<N, T> {
  return { name, ...declared(type), desc: options.desc ?? false };
}

/** Common declaration options shared by root aggregates and child node types. */
export interface NodeOptions {
  key?: readonly KeyPart[];
  fields?: Record<string, Field>;
  /** The child node types. As a record, its names are the collections of the parent's class
   *  (`./model`: `customer.orders`). */
  children?: readonly Node[] | Record<string, Node>;
  /** `removed NAME`: fields gone on purpose (needed when the same change adds a field). */
  removed?: string[];
  /** Conditions of the node, by name (`./model`: `tx.require(x, (c) => c.funds)`). */
  conditions?: Record<string, ConditionDef>;
  /** `./model`: the attribute that shows the version the node was read at. */
  version?: string;
  /** The field of a `variant on`; its members and their fields are `cases`. */
  discriminator?: string;
  /** The discriminator's field number, when the schema states numbers. */
  discriminatorNumber?: number;
  /** The cases by enum member, in the order of the enum. Members that share one `fields` object
   *  share one block of the `variant on`. */
  cases?: Record<string, { code: string; fields: Record<string, Field> }>;
  /** `./model`: what a 404 of a node and a 409 `exists` become. */
  notFound?: ExceptionClass;
  alreadyExists?: ExceptionClass;
}

/** The child node types of a node, whichever way they were written. */
export function childNodes(n: Node): readonly Node[] {
  const c = n.options.children ?? [];
  return Array.isArray(c) ? (c as readonly Node[]) : Object.values(c as Record<string, Node>);
}

/** Options for a root aggregate declared with {@link aggregate}. */
export interface AggregateOptions extends NodeOptions {
  /** The root type's name when it is not the aggregate's. */
  root?: string;
  ordered?: boolean;
  /** Duplicate root keys allowed. */
  duplicate?: boolean;
  /** `subject KEY`: personal data sealed per data subject. */
  subject?: string;
  /** `history DURATION`, such as `"7y"`. */
  history?: string;
}

/** Options for a child node type declared with {@link child}. */
export interface ChildOptions extends NodeOptions {
  unique?: boolean;
  /** Twins: several children of one parent with the same key (the default of a keyed child). */
  duplicate?: boolean;
  ordered?: boolean;
}

/** A declared aggregate or child node in a code-first {@link Schema}. */
export interface Node<O extends NodeOptions = AggregateOptions & ChildOptions> {
  kind: "aggregate" | "child";
  name: string;
  options: AggregateOptions & ChildOptions;
  readonly __oliviadbOptions?: O;
}

/**
 * Declare a root aggregate node type for a code-first {@link Schema}.
 *
 * @example
 * ```ts
 * import { aggregate, f, k, schema, t } from "@olivia-db/client/schema";
 * const Shelf = aggregate("Shelf", {
 *   key: [k("id", t.string(16))],
 *   fields: { label: f(1, t.string(40)) },
 * });
 * const text: string = schema("demo", 1, { aggregates: [Shelf] }).olv();
 * console.log(text);
 * ```
 */
export function aggregate<const O extends AggregateOptions>(name: string, options: O): Node<O> {
  return { kind: "aggregate", name, options };
}

/** Declare a child node type nested under a parent aggregate or child. */
export function child<const O extends ChildOptions>(name: string, options: O): Node<O> {
  return { kind: "child", name, options };
}

/** A secondary index declaration included in a code-first {@link Schema}. */
export interface Index {
  name: string;
  on: Node;
  fields: string[];
  unique?: boolean;
  async?: boolean;
  /** `./model`: what a 409 of this unique index becomes. */
  raises?: ExceptionClass;
}

/** An access profile declaration granting operations to a service or agent principal. */
export interface Profile {
  name: string;
  service?: string;
  agent?: string;
  settings?: string[];
  grants: string[];
}

/**
 * A complete code-first schema definition that renders canonical `.olv` text via {@link Schema.olv}.
 *
 * @example
 * ```ts
 * import { aggregate, child, f, k, schema, t } from "@olivia-db/client/schema";
 *
 * const Order = child("Order", { key: [k("seq", t.int64)], unique: true, fields: { total: f(t.decimal(18, 2)) } });
 * const Customer = aggregate("Customer", {
 *   key: [k("id", t.string(12))],
 *   history: "7y",
 *   fields: { name: f(t.string(80)) },
 *   children: [Order],
 * });
 * const s = schema("shop", 1, { aggregates: [Customer] });
 * console.log(s.olv());
 * ```
 */
export interface Schema {
  name: string;
  version: number;
  aggregates: Node[];
  indexes: Index[];
  profiles: Profile[];
  /** The `.olv` text in the canonical layout. */
  olv(): string;
}

function quote(s: string): string {
  const escaped = s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${escaped.replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
}

function ident(s: string): string {
  return /^[A-Za-z_#@$][A-Za-z0-9_#@$]*(-[A-Za-z0-9_#@$]+)*$/.test(s) ? s : `\`${s}\``;
}

function path(n: Node, roots: Node[]): string {
  const walk = (cur: Node, prefix: string): string | undefined => {
    const here = prefix ? `${prefix}/${cur.name}` : cur.name;
    if (cur === n) return here;
    for (const c of childNodes(cur)) {
      const p = walk(c, here);
      if (p) return p;
    }
    return undefined;
  };
  for (const r of roots) {
    const p = walk(r, "");
    if (p) return p;
  }
  throw new SchemaError(`index on ${n.name}: not a type of this schema`);
}

/** The enum type of a discriminator: its members and their stored codes. */
export function discriminatorType(cases: Record<string, { code: string }>): string {
  return `enum { ${Object.entries(cases)
    .map(([member, c]) => `${member} = ${quote(c.code)}`)
    .join(", ")} }`;
}

function emit(n: Node, ind: string, out: string[], parent = ""): void {
  const o = n.options;
  const keyNames = new Set<string>();
  const keys = (o.key ?? []).map((p) => {
    if (keyNames.has(p.name)) {
      throw new SchemaError(`${n.name}: duplicate key part ${p.name}`);
    }
    keyNames.add(p.name);
    validateType(`${n.name}.${p.name}`, p.type);
    return `${ident(p.name)}: ${p.type}${p.desc ? " desc" : ""}`;
  });
  if (n.kind === "aggregate") {
    out.push(`aggregate ${ident(n.name)}${o.root ? ` root ${ident(o.root)}` : ""} {`);
    if (keys.length) out.push(`${ind}  key ${keys.join(", ")}${o.duplicate ? " duplicate" : ""}`);
    else if (o.ordered) out.push(`${ind}  ordered`);
    if (o.history) out.push(`${ind}  history ${o.history}`);
    if (o.subject) out.push(`${ind}  subject ${ident(o.subject)}`);
  } else if (keys.length) {
    if (!o.unique && !o.duplicate) {
      console.warn(
        `${parent}/${n.name}: says neither unique nor duplicate; 0.7 emits duplicate, 0.8 will emit unique; write the one you mean`,
      );
    }
    out.push(`${ind}child ${ident(n.name)} [${keys.join(", ")}] ${o.unique ? "unique" : "duplicate"} {`);
  } else {
    out.push(`${ind}child ${ident(n.name)}${o.ordered ? " ordered" : ""} {`);
  }
  for (const name of o.removed ?? []) out.push(`${ind}  removed ${ident(name)}`);
  const numbers = new Set<number>();
  const line = (name: string, fl: Field): string => {
    if (fl.number !== undefined) {
      if (!Number.isInteger(fl.number) || fl.number < 1) {
        throw new SchemaError(`${n.name}.${name}: field number must be a positive integer, got ${fl.number}`);
      }
      if (numbers.has(fl.number)) {
        throw new SchemaError(`${n.name}: field number ${fl.number} used twice`);
      }
      numbers.add(fl.number);
    }
    validateType(`${n.name}.${name}`, fl.type);
    const number = fl.number === undefined ? "" : `${fl.number} `;
    let text = `${number}${ident(name)}: ${fl.type}`;
    for (const old of [fl.renamedFrom ?? []].flat()) text += ` renamed from ${ident(old)}`;
    if (fl.optional) text += " optional";
    if (fl.pii) text += fl.pii === true ? " pii" : ` pii(${fl.pii})`;
    if (fl.label) text += ` ${quote(fl.label)}`;
    if (fl.description) text += ` description ${quote(fl.description)}`;
    return text;
  };
  for (const [name, fl] of Object.entries(o.fields ?? {})) out.push(`${ind}  ${line(name, fl)}`);
  if (o.discriminator !== undefined) {
    const cases = Object.entries(o.cases ?? {});
    if (!cases.length) throw new SchemaError(`${n.name}: discriminator ${o.discriminator} and no cases`);
    const number = o.discriminatorNumber === undefined ? "" : `${o.discriminatorNumber} `;
    out.push(`${ind}  ${number}${ident(o.discriminator)}: ${discriminatorType(o.cases!)}`);
    out.push(`${ind}  variant on ${ident(o.discriminator)} {`);
    const blocks = new Map<Record<string, Field>, string[]>();
    for (const [member, c] of cases) blocks.set(c.fields, [...(blocks.get(c.fields) ?? []), member]);
    for (const [fields, members] of blocks) {
      out.push(`${ind}    ${members.map(ident).join(", ")} {`);
      for (const [name, fl] of Object.entries(fields)) {
        if (fl.optional) throw new SchemaError(`${n.name}.${name}: a field of a case cannot be optional`);
        out.push(`${ind}      ${line(name, fl)}`);
      }
      out.push(`${ind}    }`);
    }
    out.push(`${ind}  }`);
  }
  for (const [name, c] of Object.entries(o.conditions ?? {})) {
    out.push(`${ind}  condition ${ident(name)}: ${c.expression}`);
  }
  if (o.children && !Array.isArray(o.children)) {
    for (const name of Object.keys(o.children)) {
      if (Object.hasOwn(o.fields ?? {}, name)) {
        throw new SchemaError(`${n.name}: the collection ${name} has the name of a field`);
      }
    }
  }
  for (const c of childNodes(n)) emit(c, `${ind}  `, out, n.name);
  out.push(`${ind}}`);
}

// The profile statements of the schema language, checked when the schema is written so that a
// typing slip is reported by the program that declares it and not by the server at its start.
const SETTINGS: Record<string, [RegExp, string]> = {
  identity: [
    /^identity\s+(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*)\s+(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*)\s+"(?:[^"\\]|\\.)*"$/,
    'identity KIND ATTRIBUTE "VALUE"',
  ],
  mode: [/^mode\s+(?:enforce|observe)$/, "mode enforce|observe"],
  consistency: [
    /^consistency\s+(?:strong|follower(?:\s+max_lag\s+[0-9]+(?:ms|s|min|m|h|d|w|y))?)(?:\s*,\s*as_of\s+allowed)?$/,
    "consistency strong|follower [max_lag DURATION][, as_of allowed]",
  ],
  txn: [
    /^txn\s+scope\s+(?:aggregate|cross(?:\s+max\s+(?:[2-9]|[1-9][0-9]+)\s+records)?(?:\s+on\s*\(\s*(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*)(?:\s*,\s*(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*))*\s*\))?)$/,
    "txn scope aggregate | txn scope cross [max N records] [on (A, B)], N at least 2",
  ],
  purpose: [/^purpose\s+"(?:[^"\\]|\\.)*"$/, 'purpose "TEXT"'],
  idempotency: [/^idempotency\s+keep\s+[0-9]+(?:ms|s|min|m|h|d|w|y)$/, "idempotency keep DURATION (1h, 7d)"],
  rows: [
    /^rows\s+\S+\s+(?:all|via\s+(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*)|where\s+(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*)\s*(?:=|!=|\bin\b)\s*\S.*)$/,
    "rows TYPE all | rows TYPE via FIELD | rows TYPE where FIELD =|!=|in VALUES",
  ],
  mask: [
    /^mask\s+\S+\s+(?:redact|token|partial\s*\(\s*[0-9]+\s*(?:,\s*fixed\s*)?\))$/,
    "mask TYPE.FIELD redact|token|partial(N)|partial(N, fixed)",
  ],
  pii: [
    /^pii\s+masked(?:\s+on\s+(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*)(?:\s*,\s*(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*))*)?$/,
    "pii masked [on AGGREGATE, ...]",
  ],
  approve: [
    /^approve\s+proposals\s+of\s+(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*)(?:\s*,\s*(?:`[^`]*`|[A-Za-z_#@$][A-Za-z0-9_#@$-]*))*$/,
    "approve proposals of PROFILE, ...",
  ],
  quota: [/^quota\s+[0-9]+\s+calls\s*\/\s*(?:s|min|h)$/, "quota N calls/s|min|h"],
  ims: [/^ims\s*\{[\s\S]*\}$/, "ims { ... }"],
};
const GRANT_VERBS = new Set("get list range update insert delete lookup search watch propose".split(" "));

/** Refuses a grant whose path ends wrong for its verb, in the server's words. */
function checkGrant(profile: string, text: string): void {
  const words = text
    .replace(/\/\/[^\n]*/g, "")
    .trim()
    .split(/\s+/);
  if (words[0] === "propose") words.shift();
  const [verb, path] = words;
  if (verb === undefined || path === undefined) return;
  const last = path.slice(path.lastIndexOf("/") + 1);
  const key = last === "*" || /^\{.+\}$/.test(last);
  let why: string;
  if (["get", "update", "delete"].includes(verb) && !key && last !== "**")
    why = "names one node: end the path with a key ({name} or *)";
  else if (["list", "range", "insert"].includes(verb) && (key || last === "**"))
    why = "names a type of nodes: end the path with a type";
  else return;
  throw new SchemaError(`profile ${profile}: ${verb} ${path}: ${verb} ${why}`);
}

function checkSetting(profile: string, text: string): void {
  const bare = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (_, quoted?: string) => quoted ?? "").trim();
  const word = /^[a-z_]*/.exec(bare)![0];
  if (GRANT_VERBS.has(word)) return;
  const where = `profile "${profile}": setting "${text}"`;
  const known = Object.hasOwn(SETTINGS, word) ? SETTINGS[word] : undefined;
  if (known === undefined)
    throw new SchemaError(
      `${where}: a setting starts with identity, mode, consistency, txn scope, purpose, idempotency, rows, mask, pii masked, approve proposals, quota or ims`,
    );
  if (!known[0].test(bare)) throw new SchemaError(`${where}: write it as ${known[1]}`);
}

/** A schema file's contents: `aggregates`, `indexes` and `profiles` in the order written. */
export function schema(
  name: string,
  version: number,
  parts: { aggregates: Node[]; indexes?: Index[]; profiles?: Profile[] },
): Schema {
  const indexes = parts.indexes ?? [];
  const profiles = parts.profiles ?? [];
  return {
    name,
    version,
    aggregates: parts.aggregates,
    indexes,
    profiles,
    olv(): string {
      const out = [`schema ${ident(name)} version ${version}`];
      for (const a of parts.aggregates) {
        out.push("");
        emit(a, "", out);
      }
      for (const [i, x] of indexes.entries()) {
        if (i === 0) out.push("");
        const flags = `${x.unique ? " unique" : ""}${x.async ? " async" : ""}`;
        out.push(`index ${ident(x.name)} on ${path(x.on, parts.aggregates)}(${x.fields.join(", ")})${flags}`);
      }
      for (const p of profiles) {
        const who = p.service ? ` for service ${quote(p.service)}` : p.agent ? ` for agent ${quote(p.agent)}` : "";
        out.push("", `profile ${ident(p.name)}${who} {`);
        const settings = p.settings ?? [];
        for (const setting of settings) checkSetting(p.name, setting);
        for (const line of [...settings, ...p.grants]) checkGrant(p.name, line);
        const hasConsistency = settings.some((s) => s.trimStart().startsWith("consistency "));
        const hasTxn = settings.some((s) => s.trimStart().startsWith("txn scope "));
        if (!hasConsistency) out.push("  consistency strong");
        if (!hasTxn) out.push("  txn scope aggregate");
        for (const s of [...settings, ...p.grants]) out.push(`  ${s}`);
        out.push("}");
      }
      return `${out.join("\n")}\n`;
    },
  };
}

brandErrors({ SchemaError });
