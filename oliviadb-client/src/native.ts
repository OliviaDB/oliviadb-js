// SPDX-License-Identifier: Apache-2.0
/**
 * Client of OliviaDB's native protocol (`native-protocol.md` of the specification repository),
 * for Node.js: one long-lived connection (TCP, TLS or a Unix socket) carrying many requests at
 * once. Reads are answered as rows: each node's stored key component and value bytes,
 * described by type descriptors the connection receives once; a field is decoded only when it
 * is read (`node.str(f)`, `node.int(f)`, `node.decimal(f)`, ...). Writes are acknowledged with
 * the HTTP API's JSON answer; agent memory and state stay on HTTP (`OliviaDbClient`).
 *
 *   const db = await NativeClient.connectTls("localhost", 7655, "token", apiKey, { caFile: "oliviadb-ca.pem" });
 *   const rows = await db.get("Customer/C1", { tree: "true" });
 *   for (const n of rows.nodes()) {
 *     const f = n.desc.field("amount");
 *     if (f) console.log(n.desc.typeName, n.decimal(f));
 *   }
 *   db.close();
 *
 * `Rows.toJson` gives a result as the HTTP API's JSON answer (for debugging and the contract
 * tests, which compare the two). Failures reject with OliviaDbError (an error frame: the HTTP
 * status and problem document) or NativeProtocolError.
 *
 * Concurrency and lifecycle: one `NativeClient` is one connection that carries many requests at
 * once. Start any number of requests without awaiting the previous one (`Promise.all`): each
 * travels on its own stream and resolves with its own answer. Create one per process (per
 * server) and share it; do not open one per request and do not pool it. It belongs to the
 * thread that created it: each worker thread (`node:worker_threads`) connects its own. A quiet
 * connection sends PING every 60 s (`keepalive`). `close()` when the application stops: an open
 * connection keeps the Node.js process running. A connection that ended (server restart,
 * failover, network) is not reconnected by this class: requests reject and `closed` is true;
 * `ReconnectingNativeClient` connects again by itself.
 */
import * as net from "node:net";
import * as tls from "node:tls";
import { OliviaDbError, OutcomeUnknownError, UnavailableError, type Json } from "./index.ts";
import { trimEndChar } from "./text.ts";
import { readCaFile } from "./pem.ts";

const HEADER = 10;
const MORE = 0x02;
const OP = {
  HELLO: 0x01,
  READY: 0x02,
  AUTH: 0x03,
  AUTH_OK: 0x04,
  REQUEST: 0x10,
  DESCRIBE: 0x11,
  ROWS: 0x12,
  JSON: 0x13,
  ERROR: 0x14,
  CHANGE: 0x15,
  END: 0x16,
  UNDESCRIBE: 0x17,
  CANCEL: 0x20,
  PING: 0x21,
} as const;

/** How often a quiet connection is kept open with a PING by default, in milliseconds: the server
 *  closes a connection with no frame in either direction for `idle_timeout` (300 s by default;
 *  spec native-protocol.md section 3, "Clients send PING to keep a quiet connection open"). */
export const KEEPALIVE_MS = 60_000;

/** A frame the server sent that this client cannot read (a protocol error). */
export class NativeProtocolError extends Error {}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();

function text(b: Uint8Array): string {
  try {
    return utf8.decode(b);
  } catch {
    throw new NativeProtocolError("a string that is not UTF-8");
  }
}

// ---- body fields (spec section 2: big-endian integers, LEB128 varints) ----

class Rd {
  p: number;
  readonly b: Uint8Array;
  constructor(b: Uint8Array, p = 0) {
    this.b = b;
    this.p = p;
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.p + n > this.b.length) throw new NativeProtocolError("a frame shorter than its fields");
    const s = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return s;
  }
  u8(): number {
    return this.take(1)[0];
  }
  u16(): number {
    const s = this.take(2);
    return (s[0] << 8) | s[1];
  }
  u32(): number {
    const s = this.take(4);
    return new DataView(s.buffer, s.byteOffset, 4).getUint32(0);
  }
  u64(): bigint {
    const s = this.take(8);
    return new DataView(s.buffer, s.byteOffset, 8).getBigUint64(0);
  }
  varint(): number {
    let v = 0n;
    for (let i = 0; i < 10; i++) {
      const x = this.u8();
      v |= BigInt(x & 0x7f) << BigInt(7 * i);
      if ((x & 0x80) === 0) return Number(v);
    }
    throw new NativeProtocolError("a varint longer than 10 bytes");
  }
  lp(): Uint8Array {
    return this.take(this.varint());
  }
  str(): string {
    return text(this.lp());
  }
  done(): boolean {
    return this.p === this.b.length;
  }
}

function putVarint(out: number[], v: number): void {
  let x = BigInt(v);
  while (x >= 0x80n) {
    out.push(Number(x & 0x7fn) | 0x80);
    x >>= 7n;
  }
  out.push(Number(x));
}

function putLp(out: number[], b: Uint8Array): void {
  putVarint(out, b.length);
  for (const x of b) out.push(x);
}

function frame(op: number, stream: number, body: Uint8Array | number[]): Uint8Array {
  const f = new Uint8Array(HEADER + body.length);
  const d = new DataView(f.buffer);
  d.setUint32(0, HEADER - 4 + body.length);
  f[4] = op;
  f[5] = 0;
  d.setUint32(6, stream);
  f.set(body, HEADER);
  return f;
}

function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

// ---- types ----

/** A logical type of a field or key part (`schema.md` 4.1). */
export type Type =
  | { kind: "string" | "date" | "timestamp" | "bool" | "float64" | "text" | "ref" }
  | { kind: "bytes"; length: number }
  | { kind: "int"; signed: boolean }
  | { kind: "decimal"; scale: number }
  | { kind: "enum"; members: Array<[string, string]> };

export function parseType(t: string): Type {
  const bad = () => new NativeProtocolError(`type ${t}`);
  if (t.startsWith("string(")) return { kind: "string" };
  if (t.startsWith("bytes(") && t.endsWith(")")) {
    const n = Number(t.slice(6, -1));
    if (!Number.isInteger(n)) throw bad();
    return { kind: "bytes", length: n };
  }
  if (t.startsWith("decimal(") && t.endsWith(")")) {
    const s = Number((t.slice(8, -1).split(",")[1] ?? "0").trim());
    if (!Number.isInteger(s)) throw bad();
    return { kind: "decimal", scale: s };
  }
  if (t.startsWith("int")) return { kind: "int", signed: true };
  if (t.startsWith("uint")) return { kind: "int", signed: false };
  switch (t) {
    case "date":
    case "timestamp":
    case "bool":
    case "float64":
    case "text":
      return { kind: t };
  }
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    throw bad();
  }
  if (v && typeof v === "object") {
    const o = v as Json;
    if (Array.isArray(o.enum)) {
      return {
        kind: "enum",
        members: (o.enum as Json[]).map(
          (m) =>
            [typeof m.name === "string" ? m.name : "", typeof m.value === "string" ? m.value : ""] as [string, string],
        ),
      };
    }
    if ("ref" in o) return { kind: "ref" };
  }
  throw bad();
}

/** A field of a descriptor: where it lies in a node's data and whether the caller sees it. */
export interface Field {
  number: number;
  name: string;
  type: Type;
  /** In the tail (`offset` is then the index among the tail fields). */
  tail: boolean;
  offset: number;
  length: number;
  scale: number;
  /** 0 hidden, 1 shown, 2 masked (spec section 5). */
  shown: number;
  /** A variant case's discriminator and values, when the field belongs to one. */
  caseOf?: { disc: number; values: string[] };
  /** The type as the descriptor writes it (`string(80)`, `decimal(18,2)`, the canonical JSON
   *  of an enum or a reference). */
  typeText?: string;
}

export interface KeyPart {
  name: string;
  type: Type;
  descending: boolean;
}

/** A type descriptor (spec section 5). */
export class Desc {
  readonly strs: Array<[number, number]>;
  readonly layout: string;
  readonly typePath: string;
  readonly bucket: number;
  readonly ordinal: boolean;
  readonly key: KeyPart[];
  readonly fixed: number;
  readonly fields: Field[];
  readonly defaults: Array<[Field, Uint8Array]>;
  readonly children: Map<number, string>;
  constructor(
    layout: string,
    typePath: string,
    bucket: number,
    ordinal: boolean,
    key: KeyPart[],
    fixed: number,
    fields: Field[],
    defaults: Array<[Field, Uint8Array]>,
    children: Map<number, string>,
  ) {
    this.layout = layout;
    this.typePath = typePath;
    this.bucket = bucket;
    this.ordinal = ordinal;
    this.key = key;
    this.fixed = fixed;
    this.fields = fields;
    this.defaults = defaults;
    this.children = children;
    // Fixed string(n) fields outside variant cases, by offset (spec section 6.3).
    this.strs = fields
      .filter((f) => !f.caseOf && !f.tail && f.type.kind === "string")
      .map((f) => [f.offset, f.length] as [number, number])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }
  /** The node type's name (the last segment of its type path). */
  get typeName(): string {
    return this.typePath.slice(this.typePath.lastIndexOf("/") + 1);
  }
  /** The aggregate's name. */
  get aggregate(): string {
    return this.typePath.split("/")[0];
  }
  /** A field by name, to read it from nodes of this descriptor. */
  field(name: string): Field | undefined {
    return this.fields.find((f) => f.name === name);
  }
}

function readField(r: Rd): Field {
  const number = r.varint();
  const name = r.str();
  const typeText = r.str();
  return {
    number,
    name,
    typeText,
    type: parseType(typeText),
    tail: r.u8() === 1,
    offset: r.varint(),
    length: r.varint(),
    scale: r.u8(),
    shown: r.u8(),
  };
}

function describe(body: Uint8Array): [number, Desc] {
  const r = new Rd(body);
  const id = r.varint();
  const layout = `sha256:${hex(r.take(32))}`;
  r.str();
  const typePath = r.str();
  r.u16();
  const bucket = r.u8();
  const ordinal = r.u8() === 1;
  const key: KeyPart[] = [];
  for (let i = r.varint(); i > 0; i--) {
    const name = r.str();
    const type = parseType(r.str());
    const descending = r.u8() === 1;
    const coll = r.str();
    if (coll !== "" && coll !== "binary") {
      throw new NativeProtocolError(`key collation ${coll}: this client reads binary collations only`);
    }
    key.push({ name, type, descending });
  }
  const fixed = r.varint();
  const fields: Field[] = [];
  for (let i = r.varint(); i > 0; i--) fields.push(readField(r));
  for (let i = r.varint(); i > 0; i--) {
    const disc = r.varint();
    const values: string[] = [];
    for (let j = r.varint(); j > 0; j--) values.push(r.str());
    for (let j = r.varint(); j > 0; j--) fields.push({ ...readField(r), caseOf: { disc, values } });
  }
  const defaults: Array<[Field, Uint8Array]> = [];
  for (let i = r.varint(); i > 0; i--) {
    const f = readField(r);
    defaults.push([f, r.lp().slice()]);
  }
  const children = new Map<number, string>();
  for (let i = r.varint(); i > 0; i--) {
    const c = r.u16();
    children.set(c, r.str());
  }
  return [id, new Desc(layout, typePath, bucket, ordinal, key, fixed, fields, defaults, children)];
}

type Descs = ReadonlyMap<number, Desc>;

// ---- values ----

function beInt(b: Uint8Array, signed: boolean): bigint {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  if (signed && b.length > 0 && b[0] & 0x80) v -= 1n << BigInt(8 * b.length);
  return v;
}

/** A packed decimal's unscaled value; undefined when the bytes are not packed decimal. */
function packed(b: Uint8Array): bigint | undefined {
  let v = 0n;
  for (let i = 0; i < b.length; i++) {
    const hi = b[i] >> 4;
    const lo = b[i] & 15;
    if (hi > 9) return undefined;
    v = v * 10n + BigInt(hi);
    if (i + 1 < b.length) {
      if (lo > 9) return undefined;
      v = v * 10n + BigInt(lo);
    } else {
      if (lo === 0xc || lo === 0xf || lo === 0xa || lo === 0xe) return v;
      if (lo === 0xd || lo === 0xb) return -v;
      return undefined;
    }
  }
  return undefined;
}

/** A decimal's text with `scale` digits after the point. */
export function decimalText(unscaled: bigint, scale: number): string {
  const digits = (unscaled < 0n ? -unscaled : unscaled).toString();
  let body = digits;
  if (scale > 0) {
    const d = digits.padStart(scale + 1, "0");
    body = `${d.slice(0, d.length - scale)}.${d.slice(d.length - scale)}`;
  }
  return unscaled < 0n ? `-${body}` : body;
}

function civil(z0: number): [number, number, number] {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

const p2 = (n: number | bigint, w = 2) => n.toString().padStart(w, "0");

/** `YYYY-MM-DD` of days since 1970-01-01. */
export function dateText(days: number): string {
  const [y, m, d] = civil(days);
  return `${p2(y, 4)}-${p2(m)}-${p2(d)}`;
}

/** `YYYY-MM-DDTHH:MM:SS.ffffffZ` of microseconds since the epoch. */
export function timestampText(us: bigint): string {
  const day = 86_400_000_000n;
  let days = us / day;
  let rem = us % day;
  if (rem < 0n) {
    rem += day;
    days -= 1n;
  }
  return `${dateText(Number(days))}T${p2(rem / 3_600_000_000n)}:${p2((rem / 60_000_000n) % 60n)}:${p2((rem / 1_000_000n) % 60n)}.${p2(rem % 1_000_000n, 6)}Z`;
}

function intJson(v: bigint): number | string {
  const a = v < 0n ? -v : v;
  return a < 1n << 53n ? Number(v) : v.toString();
}

/** A key part's value. */
export type KeyValue = bigint | number | boolean | Uint8Array | string;

function stripPad(s: string): string {
  return trimEndChar(s, " ");
}

// ---- nodes ----

/** One node of a result: its bytes are views into the frame it came in. */
export class Node {
  readonly desc: Desc;
  readonly depth: number;
  /** The node's own key component, as stored (`path-keys.md`). */
  readonly key: Uint8Array;
  /** The value as received: layout bytes, with the fixed strings trimmed (`trim`). */
  private readonly data: Uint8Array;
  /** Per fixed string: layout offset, n, offset in data, trimmed length. */
  private readonly trim: Array<[number, number, number, number]>;
  private readonly masks: Array<[number, string]>;
  /** The granted child listings (a tree read), by type name. */
  readonly lists: string[] | undefined;
  /** LOOKUP: the indexed node's path. */
  readonly hit: string | undefined;
  /** SEARCH: the parent path and the score. */
  readonly parent: string | undefined;
  readonly score: number | undefined;
  constructor(
    desc: Desc,
    depth: number,
    key: Uint8Array,
    data: Uint8Array,
    trim: Array<[number, number, number, number]>,
    masks: Array<[number, string]>,
    lists: string[] | undefined,
    hit: string | undefined,
    parent: string | undefined,
    score: number | undefined,
  ) {
    this.desc = desc;
    this.depth = depth;
    this.key = key;
    this.data = data;
    this.trim = trim;
    this.masks = masks;
    this.lists = lists;
    this.hit = hit;
    this.parent = parent;
    this.score = score;
  }

  private span(off: number, len: number): Uint8Array | undefined {
    if (this.trim.length === 0) return off + len <= this.data.length ? this.data.subarray(off, off + len) : undefined;
    const t = this.trim.find((x) => x[0] === off && x[1] === len);
    if (t) return this.data.subarray(t[2], t[2] + t[3]);
    const at = this.wireAt(off);
    return at !== undefined && at + len <= this.data.length ? this.data.subarray(at, at + len) : undefined;
  }

  private wireAt(off: number): number | undefined {
    let at = off;
    for (const [lo, n, wo, k] of this.trim) {
      if (lo + n <= off) at = off - (lo + n) + wo + k;
      else if (lo < off) return undefined;
    }
    return at;
  }

  private tails(): Uint8Array[] {
    const out: Uint8Array[] = [];
    let p = this.wireAt(this.desc.fixed);
    if (p === undefined) return out;
    const d = this.data;
    while (p < d.length) {
      let n = 0;
      for (let i = 0; i < 10 && p < d.length; i++) {
        const x = d[p++];
        n += (x & 0x7f) * 2 ** (7 * i);
        if ((x & 0x80) === 0) break;
      }
      out.push(d.subarray(p, Math.min(p + n, d.length)));
      p += n;
    }
    return out;
  }

  private present(f: Field): boolean {
    if (!f.caseOf) return true;
    const c = f.caseOf;
    const x = this.desc.fields.find((y) => y.number === c.disc);
    if (!x) return false;
    const b = this.span(x.offset, x.length);
    if (!b) return false;
    try {
      return c.values.includes(stripPad(utf8.decode(b)));
    } catch {
      return false;
    }
  }

  private bytesOf(f: Field): Uint8Array | undefined {
    if (f.shown !== 1 || !this.present(f)) return undefined;
    if (f.tail) return this.tails()[f.offset];
    return this.span(f.offset, f.length);
  }

  /** A string, text, enum member or reference field (fixed strings without their padding);
   *  a masked field's masked text. Undefined: hidden, or not in this node's variant case. */
  str(f: Field): string | undefined {
    if (f.shown === 2) return this.masks.find(([n]) => n === f.number)?.[1];
    const b = this.bytesOf(f);
    if (!b) return undefined;
    let s: string;
    try {
      s = utf8.decode(b);
    } catch {
      return undefined;
    }
    return f.tail ? s : stripPad(s);
  }

  /** An integer field. */
  int(f: Field): bigint | undefined {
    if (f.type.kind !== "int") return undefined;
    const b = this.bytesOf(f);
    return b && beInt(b, f.type.signed);
  }

  /** A decimal field: the unscaled value and the scale. */
  decimal(f: Field): { unscaled: bigint; scale: number } | undefined {
    if (f.type.kind !== "decimal") return undefined;
    const b = this.bytesOf(f);
    const v = b && packed(b);
    return v === undefined ? undefined : { unscaled: v, scale: f.type.scale };
  }

  /** A timestamp field: microseconds since 1970-01-01T00:00:00Z. */
  timestamp(f: Field): bigint | undefined {
    if (f.type.kind !== "timestamp") return undefined;
    const b = this.bytesOf(f);
    return b && beInt(b, true);
  }

  /** A date field: days since 1970-01-01. */
  date(f: Field): number | undefined {
    if (f.type.kind !== "date") return undefined;
    const b = this.bytesOf(f);
    return b && Number(beInt(b, true));
  }

  /** A field's value as the HTTP API's JSON shows it. */
  json(f: Field): unknown {
    if (f.shown === 2) return this.str(f);
    const b = this.bytesOf(f);
    if (!b) return undefined;
    const t = f.type;
    switch (t.kind) {
      case "string":
      case "text":
      case "ref":
        return this.str(f);
      case "bytes":
        return hex(b);
      case "int":
        return intJson(beInt(b, t.signed));
      case "decimal": {
        const v = packed(b);
        return v === undefined ? undefined : decimalText(v, t.scale);
      }
      case "date":
        return dateText(Number(beInt(b, true)));
      case "timestamp":
        return timestampText(beInt(b, true));
      case "bool":
        return b[0] === 1;
      case "float64": {
        if (b.length !== 8) return undefined;
        const x = new DataView(b.buffer, b.byteOffset, 8).getFloat64(0);
        return Number.isFinite(x) ? x : null;
      }
      case "enum": {
        let s: string;
        try {
          s = stripPad(utf8.decode(b));
        } catch {
          return undefined;
        }
        return t.members.find(([, v]) => v === s)?.[0] ?? s;
      }
    }
  }

  /** The node's key parts, decoded from its component (`path-keys.md`, format 2). */
  keyParts(): KeyValue[] {
    const p = { at: 2 + this.desc.bucket };
    return this.desc.key.map((k) => keyPart(this.key, p, k.type, k.descending));
  }

  /** The ordinal of a twin, as hexadecimal (`~` in paths). */
  ordinal(): string | undefined {
    if (!this.desc.ordinal) return undefined;
    const p = { at: 2 + this.desc.bucket };
    for (const k of this.desc.key) keyPart(this.key, p, k.type, k.descending);
    return hex(this.key.subarray(p.at, Math.max(p.at, this.key.length - 1)));
  }

  /** The node's level as a path segment (`key,key~ordinal`, percent-encoded). */
  segment(): string {
    const parts = this.keyParts();
    let s = this.desc.key.map((k, i) => pct(keyText(k.type, parts[i]))).join(",");
    const o = this.ordinal();
    if (o !== undefined) s += `~${o}`;
    return s;
  }

  private keyJson(): Json {
    const parts = this.keyParts();
    const m: Json = {};
    this.desc.key.forEach((k, i) => (m[k.name] = keyValueJson(k.type, parts[i])));
    const o = this.ordinal();
    if (o !== undefined) m["~"] = o;
    return m;
  }

  /** The node as the HTTP API's JSON shows it, under `parent` (a path, "" for a root). */
  toJson(parent: string, defaults: boolean): Json {
    const fields: Json = {};
    for (const f of this.desc.fields) {
      const v = this.json(f);
      if (v !== undefined) fields[f.name] = v;
    }
    if (defaults) {
      for (const [f, b] of this.desc.defaults) {
        if (f.shown === 1) {
          if (f.tail) fields[f.name] = "";
          else {
            const n = new Node(this.desc, 0, new Uint8Array(), b, [], [], undefined, undefined, undefined, undefined);
            fields[f.name] = n.json({ ...f, offset: 0 }) ?? null;
          }
        } else if (f.shown === 2) {
          fields[f.name] = new TextDecoder().decode(b);
        }
      }
    }
    const seg = this.segment();
    const path = parent === "" ? `${this.desc.aggregate}/${seg}` : `${parent}/${this.desc.typeName}/${seg}`;
    return { fields, key: this.keyJson(), layout: this.desc.layout, path, type: this.desc.typeName };
  }
}

function pct(s: string): string {
  let o = "";
  for (const c of enc.encode(s)) {
    const ch = String.fromCharCode(c);
    if (/[A-Za-z0-9]/.test(ch) || "-._:".includes(ch)) o += ch;
    else o += `%${c.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return o;
}

function keyValueJson(t: Type, v: KeyValue): unknown {
  if (t.kind === "enum" && typeof v === "string") return t.members.find(([, x]) => x === v)?.[0] ?? v;
  if (typeof v === "bigint") {
    if (t.kind === "decimal") return decimalText(v, t.scale);
    if (t.kind === "date") return dateText(Number(v));
    if (t.kind === "timestamp") return timestampText(v);
    return intJson(v);
  }
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v instanceof Uint8Array) return hex(v);
  return v;
}

function keyText(t: Type, v: KeyValue): string {
  const j = keyValueJson(t, v);
  return typeof j === "string" ? j : JSON.stringify(j);
}

/** One key part from a component (`path-keys.md`, format 2, "Part encodings"). */
function keyPart(b: Uint8Array, p: { at: number }, t: Type, desc: boolean): KeyValue {
  const by = (i: number) => {
    if (i >= b.length) throw new NativeProtocolError("a key part shorter than its encoding");
    return desc ? ~b[i] & 0xff : b[i];
  };
  switch (t.kind) {
    case "int":
    case "decimal":
    case "date":
    case "timestamp": {
      const h = by(p.at);
      const n = h >= 0x80 ? h - 0x80 : 0x80 - h;
      let m = 0n;
      for (let i = 0; i < n; i++) {
        const x = by(p.at + 1 + i);
        m = (m << 8n) | BigInt(h >= 0x80 ? x : ~x & 0xff);
      }
      p.at += 1 + n;
      return h >= 0x80 ? m : -m;
    }
    case "float64": {
      let k = 0n;
      for (let i = 0; i < 8; i++) k = (k << 8n) | BigInt(by(p.at + i));
      p.at += 8;
      const bits = k >> 63n === 1n ? k & ~(1n << 63n) : ~k & ((1n << 64n) - 1n);
      const dv = new DataView(new ArrayBuffer(8));
      dv.setBigUint64(0, bits);
      return dv.getFloat64(0);
    }
    case "bool":
      return by(p.at++) !== 0;
    case "bytes": {
      const v = new Uint8Array(t.length);
      for (let i = 0; i < t.length; i++) v[i] = by(p.at + i);
      p.at += t.length;
      return v;
    }
    case "string":
    case "text":
    case "enum": {
      // Escaped (0x00 as 0x00 0xFF), ended by 0x00 0x01.
      const v: number[] = [];
      for (;;) {
        const x = by(p.at);
        if (x === 0) {
          const y = by(p.at + 1);
          p.at += 2;
          if (y === 0x01) break;
          v.push(0);
        } else {
          v.push(x);
          p.at += 1;
        }
      }
      return text(Uint8Array.from(v));
    }
    default:
      throw new NativeProtocolError("a reference as a key part");
  }
}

/** An entry of a LOOKUP answer: a node, or a record whose root the profile does not show. */
export type Entry = { node: Node } | { path: string; hitPath: string };

function entry(r: Rd, descs: Descs): Entry {
  const id = r.varint();
  if (id === 0) return { path: r.str(), hitPath: r.str() };
  const desc = descs.get(id);
  if (!desc) throw new NativeProtocolError(`descriptor ${id} not held (protocol error P10)`);
  const depth = r.varint();
  const key = r.lp();
  const data = r.lp();
  const trim = trimmed(desc, data);
  const nf = r.u8();
  let lists: string[] | undefined;
  if (nf & 1) {
    lists = [];
    for (let n = r.varint(); n > 0; n--) lists.push(desc.children.get(r.u16()) ?? "");
  }
  const masks: Array<[number, string]> = [];
  if (nf & 2) for (let n = r.varint(); n > 0; n--) masks.push([r.varint(), r.str()]);
  const parent = nf & 4 ? r.str() : undefined;
  let score: number | undefined;
  if (nf & 8) {
    const dv = new DataView(new ArrayBuffer(4));
    dv.setUint32(0, r.u32());
    score = dv.getFloat32(0);
  }
  const hit = nf & 16 ? r.str() : undefined;
  return { node: new Node(desc, depth, key, data, trim, masks, lists, hit, parent, score) };
}

/** Where a value's trimmed fixed strings are (spec section 6.3). */
export function trimmed(desc: Desc, data: Uint8Array): Array<[number, number, number, number]> {
  const bad = (m: string) => new NativeProtocolError(`${m} (protocol error P13)`);
  const out: Array<[number, number, number, number]> = [];
  let p = 0;
  let end = 0;
  for (const [off, n] of desc.strs) {
    // The descriptor's fixed strings are in offset order and do not overlap (spec section 6.3);
    // one that starts before the previous one ends cannot be restored.
    if (off < end) throw bad("fixed strings that overlap");
    p += off - end;
    let k = 0;
    for (let i = 0; ; i++) {
      if (i === 10) throw bad("a varint longer than 10 bytes");
      if (p >= data.length) throw bad("a value that ends before a fixed string");
      const x = data[p++];
      k += (x & 0x7f) * 2 ** (7 * i);
      if ((x & 0x80) === 0) break;
    }
    if (k > n) throw bad("a trimmed length above the field's");
    if (p + k > data.length) throw bad("a value that ends inside a fixed string");
    out.push([off, n, p, k]);
    p += k;
    end = off + n;
  }
  if (data.length < p + Math.max(0, desc.fixed - end)) throw bad("a value that ends inside the fixed area");
  return out;
}

// ---- results ----

function head(b: Uint8Array) {
  const r = new Rd(b);
  const f = r.u8();
  const version = f & 1 ? r.u64() : undefined;
  const next = f & 2 ? r.str() : undefined;
  const base = f & 4 ? r.str() : undefined;
  const applied = f & 8 ? { through: r.u64(), caughtUp: r.u8() === 1 } : undefined;
  const tokens = f & 16 ? r.u64() : undefined;
  return { at: r.p, version, next, base, applied, tokens };
}

/** A read's answer: its frames as received, nodes read from them on demand. */
export class Rows {
  frames: Array<[Uint8Array, Descs]> = [];
  version: bigint | undefined;
  /** A listing page's `after` for the next page. */
  next: string | undefined;
  /** The path of the depth-0 nodes' parent. */
  base = "";
  appliedThrough: { through: bigint; caughtUp: boolean } | undefined;
  tokens: bigint | undefined;

  /** Every entry (node, or LOOKUP's path-only entry) in order. */
  *entries(): Generator<Entry> {
    for (const [b, descs] of this.frames) {
      const r = new Rd(b, head(b).at);
      while (!r.done()) yield entry(r, descs);
    }
  }

  /** The nodes, in order (pre-order for a tree). */
  nodes(): Node[] {
    const out: Node[] = [];
    for (const e of this.entries()) if ("node" in e) out.push(e.node);
    return out;
  }

  /** The answer as the HTTP API's JSON for a GET of a node (`listing` false) or a listing. */
  toJson(listing: boolean): Json {
    const paths: string[] = [];
    const stack: Array<[Json, string]> = [];
    const tops: Json[] = [];
    const attach = () => {
      const [done, tn] = stack.pop()!;
      const p = stack[stack.length - 1];
      if (!p) {
        tops.push(done);
        return;
      }
      const ch = (p[0].children ??= {}) as Record<string, Json[]>;
      (ch[tn] ??= []).push(done);
    };
    for (const n of this.nodes()) {
      // A node's parent is the nearest earlier node with depth one less (spec
      // native-protocol.md section 6): a deeper jump has no parent, a malformed body.
      if (n.depth > paths.length)
        throw new NativeProtocolError(
          `a node at depth ${n.depth} without a parent at depth ${n.depth - 1} (protocol error P01)`,
        );
      const parent = n.depth === 0 ? (n.parent ?? this.base) : paths[n.depth - 1];
      const v = n.toJson(parent, true);
      paths.length = n.depth;
      paths.push(String(v.path));
      while (stack.length > n.depth) attach();
      if (n.lists && n.lists.length > 0) v.children = Object.fromEntries(n.lists.map((t) => [t, []]));
      stack.push([v, n.desc.typeName]);
    }
    while (stack.length > 0) attach();
    const version = this.version === undefined ? null : intJson(this.version);
    if (listing) return { next: this.next ?? null, nodes: tops, version };
    const v = tops.pop();
    if (!v) throw new NativeProtocolError("a node read without its node");
    v.version = version;
    return v;
  }
}

// ---- the connection ----

type Received =
  | { op: number; flags: number; body: Uint8Array; descs: Descs }
  /** The connection ended; `sent`: the request had left (else it never did: nothing was applied). */
  | { closed: string; sent: boolean };

/** What a request fails with when its connection ended: a request that never left, or a read, is
 *  {@link UnavailableError} (sending it again is safe); a write that was sent may have been
 *  applied: {@link OutcomeUnknownError}. */
function lost(r: { closed: string; sent: boolean }, mutating: boolean): OliviaDbError {
  if (!r.sent)
    return new UnavailableError(503, {
      type: "unavailable",
      detail: `the connection is closed: ${r.closed}`,
      retryable: true,
    });
  const detail = `the connection ended: ${r.closed}`;
  return mutating
    ? new OutcomeUnknownError(504, {
        type: "outcome-unknown",
        detail: `${detail}; the request may have been applied: read before you write again`,
        retryable: false,
      })
    : new UnavailableError(503, { type: "unavailable", detail, retryable: true });
}

/** Whether a request on this route can change data (and so may have been applied when no answer came). */
function mutatingRoute(route: number, params: Record<string, string>): boolean {
  switch (route) {
    case 0x01:
    case 0x02:
    case 0x03:
    case 0x06:
    case 0x0a:
    case 0x0b:
    case 0x0d:
    case 0x0e:
      return false;
    case 0x08:
      return params.method !== "GET";
    default:
      return true;
  }
}

/**
 * One fuzz input for the decoders of what a server sends (the property test
 * test/fuzz.test.ts drives it with fast-check): a sequence of `[kind][length: u16 big-endian][body]`.
 * An even kind is a DESCRIBE body (its layout is kept, as a connection keeps it); an odd kind
 * is a ROWS body, decoded with the layouts described so far: every entry, every node's fields,
 * key parts and JSON. A malformed body raises {@link NativeProtocolError}, which this
 * swallows; any other exception (a TypeError, a RangeError) is a decoder bug and propagates.
 * Returns how many nodes decoded.
 * @internal
 */
export function fuzzFrames(data: Uint8Array): number {
  const descs = new Map<number, Desc>();
  let at = 0;
  let nodes = 0;
  const expected = (e: unknown) => {
    if (!(e instanceof NativeProtocolError)) throw e;
  };
  while (data.length - at >= 3) {
    const kind = data[at];
    const n = Math.min((data[at + 1] << 8) | data[at + 2], data.length - at - 3);
    const body = data.subarray(at + 3, at + 3 + n);
    at += 3 + n;
    if (kind % 2 === 0) {
      try {
        const [id, d] = describe(body);
        if (descs.size < 64) descs.set(id, d);
      } catch (e) {
        expected(e);
      }
      continue;
    }
    const rows = new Rows();
    rows.frames.push([body, new Map(descs)]);
    try {
      for (const e of rows.entries()) {
        if (!("node" in e)) continue;
        const node = e.node;
        nodes++;
        node.toJson("", true);
        node.keyParts();
        node.segment();
        node.ordinal();
        for (const f of node.desc.fields) {
          node.str(f);
          node.int(f);
          node.decimal(f);
          node.timestamp(f);
          node.date(f);
          node.json(f);
        }
      }
    } catch (e) {
      expected(e);
    }
    for (const listing of [false, true]) {
      try {
        rows.toJson(listing);
      } catch (e) {
        expected(e);
      }
    }
  }
  return nodes;
}

/** The DESCRIBE body decoder, for the decoder tests. @internal */
export { describe as decodeDescribe };

class Queue<T> {
  private items: T[] = [];
  private waiting: Array<(v: T) => void> = [];
  push(v: T): void {
    const w = this.waiting.shift();
    if (w) w(v);
    else this.items.push(v);
  }
  take(): Promise<T> {
    const v = this.items.shift();
    if (v !== undefined) return Promise.resolve(v);
    return new Promise((r) => this.waiting.push(r));
  }
  /** The next item, or undefined when none came within `ms` (0: wait for ever). */
  takeWithin(ms: number): Promise<T | undefined> {
    if (ms <= 0) return this.take();
    const v = this.items.shift();
    if (v !== undefined) return Promise.resolve(v);
    return new Promise((resolve) => {
      const w = (x: T) => {
        clearTimeout(timer);
        resolve(x);
      };
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(w);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve(undefined);
      }, ms);
      this.waiting.push(w);
    });
  }
}

function problem(body: Uint8Array): OliviaDbError {
  const r = new Rd(body);
  const st = r.u16();
  let p: Json;
  try {
    p = JSON.parse(text(r.lp())) as Json;
  } catch (e) {
    throw new NativeProtocolError(String(e));
  }
  const s = typeof p.status === "number" && p.status !== 0 ? p.status : st;
  return OliviaDbError.of(s, p);
}

const ALPN = "oliviadb/1";

/** The default time a request waits for its answer, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** TLS settings of `NativeClient.connectTls`, besides the options of `node:tls`. */
export interface TlsOptions extends tls.ConnectionOptions {
  /** Trust the certificates of this PEM file instead of the platform's roots. */
  caFile?: string;
  /** The name to verify in the server's certificate, when it is not the host connected to. */
  serverName?: string;
}

/** A native-protocol connection. Concurrent requests share it, each on its own stream. */
export class NativeClient {
  private streams = new Map<number, Queue<Received>>();
  private nextStream = 3;
  private descs: Descs = new Map();
  /** The fields of every writer layout a descriptor of this connection described, by layout
   *  id: [number, name, type text] each (typed code reads a node of an older layout by them;
   *  never dropped, a few hundred bytes per layout). */
  private layouts = new Map<string, Array<[number, string, string]>>();
  private buf = new Uint8Array(0);
  private closedWhy: string | undefined;
  private handshake: Queue<[number, Uint8Array]> | undefined = new Queue();
  private pinger: ReturnType<typeof setInterval> | undefined;

  private readonly sock: net.Socket;
  private timeoutMs = REQUEST_TIMEOUT_MS;

  /** How long a request waits for its answer ({@link REQUEST_TIMEOUT_MS}, 30 s, by default; `null`
   *  or 0: without a limit). When it passes the request is cancelled on the server as far as that
   *  is possible and rejects with {@link OutcomeUnknownError} for a request that can change data
   *  (it may have been applied: read before you write again) and {@link UnavailableError} for a
   *  read. A change stream waits for its records without limit. */
  timeout(ms: number | null): this {
    this.timeoutMs = ms ?? 0;
    return this;
  }

  /** The next frame of a request's stream, within the timeout. */
  private async await(q: Queue<Received>, s: number, mutating: boolean): Promise<Received> {
    const r = await q.takeWithin(this.timeoutMs);
    if (r === undefined) {
      const c = new Uint8Array(4);
      new DataView(c.buffer).setUint32(0, s);
      if (this.closedWhy === undefined) this.sock.write(frame(OP.CANCEL, 0, c));
      const detail = `no answer within ${this.timeoutMs} ms`;
      throw mutating
        ? new OutcomeUnknownError(504, {
            type: "outcome-unknown",
            detail: `${detail}; the request may have been applied: read before you write again`,
            retryable: false,
          })
        : new UnavailableError(503, { type: "unavailable", detail, retryable: true });
    }
    if ("closed" in r) throw lost(r, mutating);
    return r;
  }

  private constructor(sock: net.Socket) {
    this.sock = sock;
    sock.setNoDelay?.(true);
    sock.on("data", (d: Buffer) => this.onData(d));
    sock.on("error", (e) => this.onClose(e.message));
    sock.on("close", () => this.onClose("the server closed the connection"));
  }

  /** Whether the connection has ended: no request on it can succeed any more. */
  get closed(): boolean {
    return this.closedWhy !== undefined;
  }

  /** The keep-alive interval in milliseconds: a PING every `ms` (`null` or 0: never). The default,
   *  `KEEPALIVE_MS`, suits the server's default `idle_timeout` of 300 s; set a shorter one for a
   *  server whose `idle_timeout_ms` is below 60 s. The timer does not keep the process running. */
  keepalive(ms: number | null): this {
    if (this.pinger !== undefined) clearInterval(this.pinger);
    this.pinger = undefined;
    if (ms && this.closedWhy === undefined) {
      const ping: number[] = [];
      putLp(ping, new Uint8Array());
      this.pinger = setInterval(() => {
        if (this.closedWhy === undefined) this.sock.write(frame(OP.PING, 0, ping));
      }, ms);
      this.pinger.unref?.();
    }
    return this;
  }

  /** Connects over plain TCP (the server serves plain text on loopback only, unless configured
   *  otherwise) and authenticates with `scheme` (`token` or `bearer`) and the credential the
   *  HTTP Authorization header would carry. */
  static connectTcp(host: string, port: number, scheme: string, credential: string): Promise<NativeClient> {
    return NativeClient.start(net.connect({ host, port }), "connect", scheme, credential);
  }

  /** Connects over TLS (spec `native-protocol.md` section 1): TLS from the first byte, ALPN
   *  `oliviadb/1` offered and required, the certificate chain verified against the platform's
   *  roots (`tls.getCACertificates("system")`, Node 22.15 and later; earlier Node versions use
   *  Node's own roots) or `options.caFile` / `options.ca`, and the server name
   *  (`options.serverName`, else `host`) verified against the certificate. Other `options` are
   *  passed to `node:tls`. */
  static async connectTls(
    host: string,
    port: number,
    scheme: string,
    credential: string,
    options: TlsOptions = {},
  ): Promise<NativeClient> {
    const { caFile, serverName, ...rest } = options;
    let ca = rest.ca;
    if (ca === undefined && caFile !== undefined) ca = readCaFile(caFile);
    if (ca === undefined) {
      const sys = (tls as { getCACertificates?: (kind: string) => string[] }).getCACertificates;
      if (sys) ca = sys("system");
    }
    const name = serverName ?? rest.servername ?? host;
    const sock = tls.connect({
      ...rest,
      host,
      port,
      ca,
      servername: name,
      ALPNProtocols: [ALPN],
      rejectUnauthorized: true,
      checkServerIdentity: (_h, cert) => tls.checkServerIdentity(name, cert),
    });
    try {
      await new Promise<void>((res, rej) => {
        sock.once("secureConnect", () => res());
        sock.once("error", (e: Error) => rej(new Error(`${host}:${port}: TLS handshake: ${e.message}`)));
      });
    } catch (e) {
      sock.destroy();
      throw e;
    }
    if (sock.alpnProtocol !== ALPN) {
      sock.destroy();
      throw new Error(`${host}:${port}: the server selected ALPN ${sock.alpnProtocol || "none"}, not ${ALPN}`);
    }
    return NativeClient.start(sock, null, scheme, credential);
  }

  /** Connects over a Unix socket. */
  static connectUnix(path: string, scheme: string, credential: string): Promise<NativeClient> {
    return NativeClient.start(net.connect({ path }), "connect", scheme, credential);
  }

  private static async start(
    sock: net.Socket,
    ready: string | null,
    scheme: string,
    credential: string,
  ): Promise<NativeClient> {
    if (ready !== null) {
      await new Promise<void>((res, rej) => {
        sock.once(ready, () => res());
        sock.once("error", rej);
      });
    }
    const c = new NativeClient(sock);
    // HELLO and AUTH together (spec section 3), then READY and AUTH_OK.
    const hello: number[] = [0, 1, 0, 1];
    putVarint(hello, 1);
    putLp(hello, enc.encode("client"));
    putLp(hello, enc.encode("oliviadb-js 0.4.0"));
    const auth: number[] = [];
    putLp(auth, enc.encode(scheme));
    putLp(auth, enc.encode(credential));
    sock.write(frame(OP.HELLO, 1, hello));
    sock.write(frame(OP.AUTH, 1, auth));
    for (const want of [OP.READY, OP.AUTH_OK]) {
      const [o, body] = await c.handshake!.take();
      if (o === -1) {
        sock.destroy();
        throw new Error(`closed during the handshake: ${text(body)}`);
      }
      if (o === OP.ERROR) {
        sock.destroy();
        throw problem(body);
      }
      if (o !== want) {
        sock.destroy();
        throw new NativeProtocolError(`opcode 0x${o.toString(16).padStart(2, "0")} in the handshake`);
      }
    }
    c.handshake = undefined;
    c.keepalive(KEEPALIVE_MS);
    return c;
  }

  private onData(d: Buffer): void {
    const b = new Uint8Array(this.buf.length + d.length);
    b.set(this.buf);
    b.set(d, this.buf.length);
    let p = 0;
    try {
      while (b.length - p >= 4) {
        const len = new DataView(b.buffer, b.byteOffset + p, 4).getUint32(0);
        if (len < 6) throw new NativeProtocolError("a frame shorter than its header");
        if (b.length - p < 4 + len) break;
        const op = b[p + 4];
        const flags = b[p + 5];
        const stream = new DataView(b.buffer, b.byteOffset + p + 6, 4).getUint32(0);
        const body = b.slice(p + HEADER, p + 4 + len);
        p += 4 + len;
        this.dispatch(op, flags, stream, body);
      }
    } catch (e) {
      this.sock.destroy();
      this.onClose(String(e instanceof Error ? e.message : e));
      return;
    }
    this.buf = b.slice(p);
  }

  /** Frames to their streams, descriptors kept in arrival order. */
  private dispatch(op: number, flags: number, stream: number, body: Uint8Array): void {
    if (this.handshake) {
      this.handshake.push([op, body]);
      return;
    }
    if (op === OP.DESCRIBE) {
      const [id, d] = describe(body);
      if (!this.layouts.has(d.layout))
        this.layouts.set(
          d.layout,
          d.fields.map((f): [number, string, string] => [f.number, f.name, f.typeText ?? ""]),
        );
      const m = new Map(this.descs);
      m.set(id, d);
      this.descs = m;
    } else if (op === OP.UNDESCRIBE) {
      const m = new Map(this.descs);
      m.delete(new Rd(body).varint());
      this.descs = m;
    } else {
      this.streams.get(stream)?.push({ op, flags, body, descs: this.descs });
    }
  }

  private onClose(why: string): void {
    if (this.closedWhy !== undefined) return;
    this.closedWhy = why;
    if (this.pinger !== undefined) clearInterval(this.pinger);
    this.pinger = undefined;
    this.handshake?.push([-1, enc.encode(why)]);
    for (const q of this.streams.values()) q.push({ closed: why, sent: true });
  }

  private send(
    route: number,
    path: string,
    params: Record<string, string>,
    body: Uint8Array,
  ): [number, Queue<Received>] {
    const s = this.nextStream;
    this.nextStream += 2;
    const q = new Queue<Received>();
    this.streams.set(s, q);
    if (this.closedWhy !== undefined) {
      q.push({ closed: this.closedWhy, sent: false });
      return [s, q];
    }
    const b: number[] = [route];
    putLp(b, enc.encode(path));
    const keys = Object.keys(params).sort();
    putVarint(b, keys.length);
    for (const k of keys) {
      putLp(b, enc.encode(k));
      putLp(b, enc.encode(params[k]));
    }
    putLp(b, body);
    this.sock.write(frame(OP.REQUEST, s, b));
    return [s, q];
  }

  private async rows(route: number, path: string, params: Record<string, string>, body: Uint8Array): Promise<Rows> {
    const [s, q] = this.send(route, path, params, body);
    try {
      const rows = new Rows();
      for (;;) {
        const r = await this.await(q, s, false);
        if ("closed" in r) throw lost(r, false);
        if (r.op === OP.ROWS) {
          const h = head(r.body);
          if (h.base !== undefined) rows.base = h.base;
          rows.frames.push([r.body, r.descs]);
          if ((r.flags & MORE) === 0) {
            rows.version = h.version;
            rows.next = h.next;
            rows.appliedThrough = h.applied;
            rows.tokens = h.tokens;
            return rows;
          }
        } else if (r.op === OP.ERROR) {
          throw problem(r.body);
        } else {
          throw new NativeProtocolError(`opcode 0x${r.op.toString(16)} in a result`);
        }
      }
    } finally {
      this.streams.delete(s);
    }
  }

  /** `GET /v1/aggregates/{path}` (a node, `tree=true` with `each`, or a listing page). */
  get(path: string, params: Record<string, string> = {}): Promise<Rows> {
    return this.rows(0x01, path, params, new Uint8Array());
  }

  /** `GET /v1/lookup/{index}`. */
  lookup(index: string, params: Record<string, string> = {}): Promise<Rows> {
    return this.rows(0x02, index, params, new Uint8Array());
  }

  /** `POST /v1/search/{aggregate}` with the HTTP body. */
  search(aggregate: string, body: Json): Promise<Rows> {
    return this.rows(0x03, aggregate, {}, enc.encode(JSON.stringify(body)));
  }

  private async json(
    route: number,
    path: string,
    params: Record<string, string>,
    body?: Json,
  ): Promise<[number, Json]> {
    const [s, q] = this.send(route, path, params, enc.encode(body === undefined ? "" : JSON.stringify(body)));
    try {
      const r = await this.await(q, s, mutatingRoute(route, params));
      if ("closed" in r) throw lost(r, mutatingRoute(route, params));
      if (r.op === OP.JSON) {
        const d = new Rd(r.body);
        const st = d.u16();
        const v = JSON.parse(text(d.lp())) as Json;
        // A JSON frame with an error status is a refusal like an ERROR frame: one error path.
        if (st < 200 || st >= 300) throw OliviaDbError.of(st, v);
        return [st, v];
      }
      if (r.op === OP.ERROR) throw problem(r.body);
      throw new NativeProtocolError(`opcode 0x${r.op.toString(16)} for a JSON response`);
    } finally {
      this.streams.delete(s);
    }
  }

  /** `POST /v1/txn`: the HTTP route's status and answer. */
  txn(body: Json): Promise<[number, Json]> {
    return this.json(0x04, "", {}, body);
  }

  /**
   * A proposals route (`0x08`, core `docs/proposals.md`): `path` is what follows `/v1/proposals`
   * (empty, `{id}` or `{id}/approve|reject|withdraw`), `method` GET or POST, `params` the
   * listing's `status`, `limit`, `after`; the status and the JSON answer.
   */
  proposal(
    method: "GET" | "POST",
    path = "",
    params: Record<string, string> = {},
    body: Json = {},
  ): Promise<[number, Json]> {
    return this.json(0x08, path, { method, ...params }, body);
  }

  /** Propose a change set (`POST /v1/proposals`); returns the pending proposal. */
  async proposalSubmit(reason: string, ops: Json[], expiresIn?: string | number): Promise<Json> {
    const body: Json = { reason, ops };
    if (expiresIn !== undefined) body.expires_in = expiresIn;
    return (await this.proposal("POST", "", {}, body))[1];
  }

  /** `GET /v1/proposals`: `{proposals, next}`, oldest first; `next` is the next `after`. */
  async proposals(opts: { status?: string; limit?: number; after?: string } = {}): Promise<Json> {
    const q: Record<string, string> = {};
    if (opts.status !== undefined) q.status = opts.status;
    if (opts.limit !== undefined) q.limit = String(opts.limit);
    if (opts.after !== undefined) q.after = opts.after;
    return (await this.proposal("GET", "", q))[1];
  }

  /** `GET /v1/proposals/{id}`: the operations as differences under the caller's profile. */
  async getProposal(id: string): Promise<Json> {
    return (await this.proposal("GET", id))[1];
  }

  /** Apply a pending proposal as one transaction; a changed record is 409 `proposal-stale`. */
  async approveProposal(id: string, reason = ""): Promise<Json> {
    return (await this.proposal("POST", `${id}/approve`, {}, { reason }))[1];
  }

  /** Reject a pending proposal; the reason is required. */
  async rejectProposal(id: string, reason: string): Promise<Json> {
    return (await this.proposal("POST", `${id}/reject`, {}, { reason }))[1];
  }

  /** The author takes a pending proposal back. */
  async withdrawProposal(id: string, reason = ""): Promise<Json> {
    return (await this.proposal("POST", `${id}/withdraw`, {}, { reason }))[1];
  }

  /** `POST`, `PATCH` or `DELETE /v1/aggregates/{path}`: the status and the JSON answer. */
  write(method: string, path: string, body: Json): Promise<[number, Json]> {
    return this.json(0x05, path, { method }, body);
  }

  /** The numbered fields of a registered writer layout (read scope). */
  layoutGet(id: string): Promise<[number, Json]> {
    return this.json(0x0a, id, {});
  }

  /** List registered layouts, or retrieve one and its sources by id (admin). */
  adminLayouts(id = ""): Promise<[number, Json]> {
    return this.json(0x0b, id, {});
  }

  /** Irreversibly erase an aggregate subject (admin). It needs the confirmation of another
   *  principal with the admin profile: the first call answers `[202, {input_required,
   *  request_state}]`; after the other principal confirmed at the URL in it, call again with that
   *  `requestState` to erase. */
  aggEraseSubject(aggregate: string, subject: string, requestState?: string): Promise<[number, Json]> {
    return this.json(
      0x0c,
      "",
      {},
      requestState === undefined ? { aggregate, subject } : { aggregate, subject, request_state: requestState },
    );
  }

  /** The operator report (stats or check; admin). */
  async adminReport(which: "stats" | "check"): Promise<[number, Json]> {
    if (which !== "stats" && which !== "check") throw new RangeError("the reports are stats and check");
    return this.json(which === "stats" ? 0x0d : 0x0e, "", {});
  }

  /** Compact deleted recall-index entries out of the live files (admin). */
  memoryIndexPurge(): Promise<[number, Json]> {
    return this.json(0x0f, "", {}, {});
  }

  /** The change stream of native aggregates under `paths`, from a position (`start`, `now` or
   *  a record's): its records as they come, until the iteration stops (the stream is then
   *  cancelled). */
  async *changes(paths: string[], from: string): AsyncGenerator<Change> {
    const [s, q] = this.send(0x06, "", { path: paths.join(" "), from }, new Uint8Array());
    try {
      for (;;) {
        const r = await q.take();
        if ("closed" in r) throw lost(r, false);
        if (r.op === OP.CHANGE) yield new Change(r.body, r.descs);
        else if (r.op === OP.END) return;
        else if (r.op === OP.ERROR) throw problem(r.body);
        else throw new NativeProtocolError(`opcode 0x${r.op.toString(16)} in a change stream`);
      }
    } finally {
      const c = new Uint8Array(4);
      new DataView(c.buffer).setUint32(0, s);
      if (this.closedWhy === undefined) this.sock.write(frame(OP.CANCEL, 0, c));
      this.streams.delete(s);
    }
  }

  /** The fields of a writer layout a descriptor of this connection described: [number, name,
   *  type text] each, the fixed, variant-case and tail fields (spec native-protocol.md 5). */
  layoutFields(id: string): ReadonlyArray<readonly [number, string, string]> | undefined {
    return this.layouts.get(id);
  }

  /** Closes the connection: requests in flight and later ones reject ("closed by the client"). */
  close(): void {
    this.onClose("closed by the client");
    this.sock.destroy();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

/** One change record. */
export class Change {
  private readonly body: Uint8Array;
  private readonly descs: Descs;
  constructor(body: Uint8Array, descs: Descs) {
    this.body = body;
    this.descs = descs;
  }

  /** The record as the HTTP change stream's JSON object. */
  toJson(): Json {
    const r = new Rd(this.body);
    const cflags = r.u8();
    const position = r.str();
    const version = r.u64();
    const op = ({ 1: "insert", 2: "replace", 3: "delete" } as Record<number, string>)[r.u8()];
    if (!op) throw new NativeProtocolError("change op");
    const id = hex(r.take(16));
    const parent = r.str();
    const sides: Array<[number, Json, Desc]> = [];
    for (const bit of [1, 2]) {
      if (cflags & bit) {
        const e = entry(r, this.descs);
        if (!("node" in e)) throw new NativeProtocolError("an entry in a change");
        sides.push([bit, e.node.toJson(parent, false), e.node.desc]);
      }
    }
    const last = sides[sides.length - 1];
    if (!last) throw new NativeProtocolError("a change without a node");
    const [, lv, ld] = last;
    const rec: Json = {
      key: id,
      position,
      collection: ld.aggregate,
      path: lv.path,
      type: ld.typeName,
      node_key: lv.key,
      op,
      version: intJson(version),
      layout: lv.layout,
    };
    for (const [bit, v] of sides) rec[bit === 1 ? "before" : "after"] = v.fields;
    return rec;
  }
}

/**
 * A native connection that connects again by itself (server restart, failover, network): the
 * typed database (`new Db(client)`) lives across restarts. It makes a connection when the first
 * request needs one and again whenever the connection has ended, until {@link close}.
 *
 * What is sent again after a connection ended is decided by what could have happened to the
 * request: one that never left (the connection had ended before) is sent on a new connection, and
 * so is a read that got no answer; a write that was sent and got no answer is never sent again and
 * rejects with {@link OutcomeUnknownError}: read before you write again. A refusal by the server
 * (conflict, not found, ...) is not sent again.
 */
export class ReconnectingNativeClient {
  private cur: NativeClient | undefined;
  private connecting: Promise<NativeClient> | undefined;
  private closedByClient = false;

  /** @param connector makes a connection: `() => NativeClient.connectTcp(host, port, "token", key)`,
   *  or one that tries the nodes of an HA pair in order. */
  private readonly connector: () => Promise<NativeClient>;
  constructor(connector: () => Promise<NativeClient>) {
    this.connector = connector;
  }

  /** Plain TCP to `nodes` (`host:port` each), tried in order, the one that answered last first. */
  static tcp(nodes: string[], scheme: string, credential: string): ReconnectingNativeClient {
    if (nodes.length === 0) throw new RangeError("no nodes");
    let good = 0;
    return new ReconnectingNativeClient(async () => {
      let last: unknown;
      for (let k = 0; k < nodes.length; k++) {
        const i = (good + k) % nodes.length;
        const at = nodes[i].lastIndexOf(":");
        try {
          const c = await NativeClient.connectTcp(
            nodes[i].slice(0, at),
            Number(nodes[i].slice(at + 1)),
            scheme,
            credential,
          );
          good = i;
          return c;
        } catch (e) {
          last = e;
        }
      }
      throw last;
    });
  }

  /** Whether {@link close} was called: a reconnecting client is otherwise never closed. */
  get closed(): boolean {
    return this.closedByClient;
  }

  /** The connection requests go through now, made when there is none or it has ended. */
  async connection(): Promise<NativeClient> {
    if (this.closedByClient)
      throw new UnavailableError(503, { type: "unavailable", detail: "the client is closed", retryable: true });
    if (this.cur !== undefined && !this.cur.closed) return this.cur;
    this.connecting ??= this.connector()
      .then((c) => {
        this.cur = c;
        return c;
      })
      .catch((e: unknown) => {
        if (e instanceof OliviaDbError) throw e;
        throw new UnavailableError(
          503,
          {
            type: "unavailable",
            detail: `no connection: ${e instanceof Error ? e.message : String(e)}`,
            retryable: true,
          },
          { cause: e },
        );
      })
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  private async call<T>(f: (c: NativeClient) => Promise<T>): Promise<T> {
    const c = await this.connection();
    try {
      return await f(c);
    } catch (e) {
      // Unavailable on a connection that ended: a request that never left, or a read that got no
      // answer (the client's own errors, marked retryable), or a refusal the server marked
      // retryable. A refusal without that mark (503, retryable false) was answered: it is
      // thrown even when the server then closed the connection. A write that was sent is
      // OutcomeUnknownError and is not sent again.
      if (e instanceof UnavailableError && e.retryable && c.closed && !this.closedByClient)
        return f(await this.connection());
      throw e;
    }
  }

  get(path: string, params: Record<string, string> = {}): Promise<Rows> {
    return this.call((c) => c.get(path, params));
  }
  lookup(index: string, params: Record<string, string> = {}): Promise<Rows> {
    return this.call((c) => c.lookup(index, params));
  }
  search(aggregate: string, body: Json): Promise<Rows> {
    return this.call((c) => c.search(aggregate, body));
  }
  txn(body: Json): Promise<[number, Json]> {
    return this.call((c) => c.txn(body));
  }
  write(method: string, path: string, body: Json): Promise<[number, Json]> {
    return this.call((c) => c.write(method, path, body));
  }
  /** The change stream on one connection: it does not resume on another after a restart. */
  async *changes(paths: string[], from: string): AsyncGenerator<Change> {
    yield* (await this.connection()).changes(paths, from);
  }
  layoutFields(id: string): ReadonlyArray<readonly [number, string, string]> | undefined {
    return this.cur?.layoutFields(id);
  }

  /** Closes the connection; later requests reject with {@link UnavailableError}. */
  close(): void {
    this.closedByClient = true;
    this.cur?.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
