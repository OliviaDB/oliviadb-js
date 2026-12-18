// SPDX-License-Identifier: Apache-2.0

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
 *   fields: { currency: f(1, t.string(3)), balance: f(2, t.decimal(18, 2)) },
 * });
 * const Customer = aggregate("Customer", {
 *   key: [k("id", t.string(12))],
 *   fields: { name: f(1, t.string(80), { pii: "name", label: "Full name" }) },
 *   children: [Account],
 * });
 * export default schema("bank", 1, { aggregates: [Customer] });
 * ```
 *
 * Every field number and every size is written by the author: nothing is inferred.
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
}

export interface Field extends FieldOptions {
  number: number;
  type: string;
}

export interface KeyPart {
  name: string;
  type: string;
  desc: boolean;
}

/** A field with its number (its identity, never reused for another type). */
export function f(number: number, type: string, options: FieldOptions = {}): Field {
  return { number, type, ...options };
}

/** A key part; `desc` sorts it newest first. */
export function k(name: string, type: string, options: { desc?: boolean } = {}): KeyPart {
  return { name, type, desc: options.desc ?? false };
}

export interface NodeOptions {
  key?: KeyPart[];
  fields?: Record<string, Field>;
  children?: Node[];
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
  return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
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
  throw new Error(`index on ${n.name}: not a type of this schema`);
}

function emit(n: Node, ind: string, out: string[]): void {
  const o = n.options;
  const keys = (o.key ?? []).map((p) => `${ident(p.name)}: ${p.type}${p.desc ? " desc" : ""}`);
  if (n.kind === "aggregate") {
    out.push(`aggregate ${ident(n.name)}${o.root ? ` root ${ident(o.root)}` : ""} {`);
    if (keys.length) out.push(`${ind}  key ${keys.join(", ")}${o.duplicate ? " duplicate" : ""}`);
    else if (o.ordered) out.push(`${ind}  ordered`);
    if (o.subject) out.push(`${ind}  subject ${o.subject}`);
    if (o.history) out.push(`${ind}  history ${o.history}`);
  } else if (keys.length) {
    out.push(`${ind}child ${ident(n.name)} [${keys.join(", ")}] ${o.unique ? "unique" : "duplicate"} {`);
  } else {
    out.push(`${ind}child ${ident(n.name)}${o.ordered ? " ordered" : ""} {`);
  }
  for (const [name, fl] of Object.entries(o.fields ?? {})) {
    let line = `${ind}  ${fl.number} ${ident(name)}: ${fl.type}${fl.optional ? " optional" : ""}`;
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
        for (const s of [...(p.settings ?? []), ...p.grants]) out.push(`  ${s}`);
        out.push("}");
      }
      return `${out.join("\n")}\n`;
    },
  };
}
