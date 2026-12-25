// SPDX-License-Identifier: Apache-2.0
import { brandErrors } from "./brand.ts";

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
  string: (n: number, collation?: string): string => (collation ? `string(${n}, ${collation})` : `string(${n})`),
  text: "text",
  int8: "int8",
  int16: "int16",
  int32: "int32",
  int64: "int64",
  uint8: "uint8",
  uint16: "uint16",
  uint32: "uint32",
  uint64: "uint64",
  decimal: (precision: number, scale?: number): string =>
    scale === undefined ? `decimal(${precision})` : `decimal(${precision},${scale})`,
  date: "date",
  timestamp: "timestamp",
  bool: "bool",
  float64: "float64",
  bytes: (n: number): string => `bytes(${n})`,
  /** `enum { name = "stored", ... }`: the members' names and the values stored. */
  enum: (members: Record<string, string>): string =>
    `enum { ${Object.entries(members)
      .map(([n, v]) => `${n} = ${quote(v)}`)
      .join(", ")} }`,
  ref: (path: string, onDelete?: "restrict" | "cascade" | "keep"): string =>
    `ref ${path}${onDelete ? ` on delete ${onDelete}` : ""}`,
} as const;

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

export interface Field extends FieldOptions {
  /** Left out, `oliviadb` keeps it in the schema's lock file. */
  number?: number;
  type: string;
}

export interface KeyPart {
  name: string;
  type: string;
  desc: boolean;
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

/** A field: `f(type)`, its number kept in the schema's lock file, or `f(number, type)` with the
 *  number written (its identity, never reused for another type). */
export function f(type: string, options?: FieldOptions): Field;
export function f(number: number, type: string, options?: FieldOptions): Field;
export function f(a: number | string, b?: string | FieldOptions, c: FieldOptions = {}): Field {
  if (typeof a === "number") {
    if (!Number.isInteger(a) || a < 1) {
      throw new SchemaError(`field number must be a positive integer, got ${a}`);
    }
    return { number: a, type: b as string, ...c };
  }
  return { type: a, ...(b as FieldOptions | undefined) };
}

/** A key part; `desc` sorts it newest first. */
export function k(name: string, type: string, options: { desc?: boolean } = {}): KeyPart {
  return { name, type, desc: options.desc ?? false };
}

export interface NodeOptions {
  key?: KeyPart[];
  fields?: Record<string, Field>;
  children?: Node[];
  /** `removed NAME`: fields gone on purpose (needed when the same change adds a field). */
  removed?: string[];
}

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

export interface ChildOptions extends NodeOptions {
  unique?: boolean;
  /** Twins: several children of one parent with the same key (the default of a keyed child). */
  duplicate?: boolean;
  ordered?: boolean;
}

export interface Node {
  kind: "aggregate" | "child";
  name: string;
  options: AggregateOptions & ChildOptions;
}

export function aggregate(name: string, options: AggregateOptions): Node {
  return { kind: "aggregate", name, options };
}

export function child(name: string, options: ChildOptions): Node {
  return { kind: "child", name, options };
}

export interface Index {
  name: string;
  on: Node;
  fields: string[];
  unique?: boolean;
  async?: boolean;
}

export interface Profile {
  name: string;
  service?: string;
  agent?: string;
  settings?: string[];
  grants: string[];
}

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
    for (const c of cur.options.children ?? []) {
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

function emit(n: Node, ind: string, out: string[]): void {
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
    out.push(`${ind}child ${ident(n.name)} [${keys.join(", ")}] ${o.unique ? "unique" : "duplicate"} {`);
  } else {
    out.push(`${ind}child ${ident(n.name)}${o.ordered ? " ordered" : ""} {`);
  }
  for (const name of o.removed ?? []) out.push(`${ind}  removed ${ident(name)}`);
  const numbers = new Set<number>();
  for (const [name, fl] of Object.entries(o.fields ?? {})) {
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
    let line = `${ind}  ${number}${ident(name)}: ${fl.type}`;
    for (const old of [fl.renamedFrom ?? []].flat()) line += ` renamed from ${ident(old)}`;
    if (fl.optional) line += " optional";
    if (fl.pii) line += fl.pii === true ? " pii" : ` pii(${fl.pii})`;
    if (fl.label) line += ` ${quote(fl.label)}`;
    if (fl.description) line += ` description ${quote(fl.description)}`;
    out.push(line);
  }
  for (const c of o.children ?? []) emit(c, `${ind}  `, out);
  out.push(`${ind}}`);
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
