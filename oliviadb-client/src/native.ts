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
import { brandErrors } from "./brand.ts";
import { newTxnId, opPaths, TXN_ID_CAPABILITY } from "./txnid.ts";
import { noTxnIds, type Outcome } from "./index.ts";
import * as net from "node:net";
import * as tls from "node:tls";
import {
  emit,
  reported,
  OliviaDbError,
  OutcomeUnknownError,
  traceparentOf,
  tell,
  type ReconnectHook,
  UnavailableError,
  ConnectionClosedError,
  AuthenticationError,
  type Json,
  type RequestHook,
  type RequestOptions,
  type TraceparentSource,
  isTlsFailure,
  isFinalFailure,
  failureText,
  RETRY_FOR_MS,
} from "./index.ts";
import { trimEndChar } from "./text.ts";
import { warnClearText } from "./warn.ts";
import { readCaFile } from "./pem.ts";
import { TokenSource, type TokenFunction } from "./token.ts";

const HEADER = 10;
/** `max_frame` where READY has not said another (spec section 2). */
const DEFAULT_MAX_FRAME = 1 << 20;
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
  STARTED: 0x18,
  CREDIT: 0x23,
  CANCEL: 0x20,
  PING: 0x21,
} as const;

/** How often a quiet connection is kept open with a PING by default, in milliseconds: the server
 *  closes a connection with no frame in either direction for `idle_timeout` (300 s by default;
 *  spec native-protocol.md section 3, "Clients send PING to keep a quiet connection open"). */
export const KEEPALIVE_MS = 60_000;

/** A frame the server sent that this client cannot read (a protocol error). */
export class NativeProtocolError extends OliviaDbError {
  /** Standard error name (`"NativeProtocolError"`). */
  override readonly name: string = "NativeProtocolError";
  constructor(message: string) {
    super(0, { type: "native-protocol-error", detail: message });
    this.message = message;
  }
}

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

/** The largest offset or length a descriptor gives (spec section 5, "What a client refuses"). */
const MAX_SIZE = 2 ** 31 - 1;

/** A type's whole number from 0 to `max`, in digits only; undefined otherwise. */
function typeNumber(s: string, max: number): number | undefined {
  if (!/^[0-9]+$/.test(s)) return undefined;
  const n = Number(s);
  return n <= max ? n : undefined;
}

class Rd {
  p: number;
  readonly b: Uint8Array;
  constructor(b: Uint8Array, p = 0) {
    this.b = b;
    this.p = p;
  }
  get atEnd(): boolean {
    return this.p >= this.b.length;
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
  /** A varint that is an offset or a length in a descriptor. */
  size(): number {
    const v = this.varint();
    if (v > MAX_SIZE) throw new NativeProtocolError(`an offset or a length of ${v} (at most ${MAX_SIZE})`);
    return v;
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

/**
 * Parse a native protocol descriptor type string (such as `string(40)`, `decimal(9,2)`, `int32`,
 * or canonical enum/ref JSON) into a {@link Type}. Throws {@link NativeProtocolError} if invalid.
 *
 * @example
 * ```ts
 * import { parseType } from "@olivia-db/client/native";
 * const t = parseType("decimal(9,2)");
 * console.log(t.kind);
 * ```
 */
export function parseType(t: string): Type {
  const bad = () => new NativeProtocolError(`type ${t}`);
  if (t.startsWith("string(")) return { kind: "string" };
  if (t.startsWith("bytes(") && t.endsWith(")")) {
    const n = typeNumber(t.slice(6, -1), MAX_SIZE);
    if (n === undefined) throw bad();
    return { kind: "bytes", length: n };
  }
  if (t.startsWith("decimal(") && t.endsWith(")")) {
    const s = typeNumber((t.slice(8, -1).split(",")[1] ?? "0").trim(), 255);
    if (s === undefined) throw bad();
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
  /** An optional field: the byte of the presence bytes in the fixed area and the bit in it
   *  (spec section 5, `presence`); a set bit means the field has a value. */
  presence?: { byte: number; bit: number };
  /** A variant case's discriminator and values, when the field belongs to one. */
  caseOf?: { disc: number; values: string[] };
  /** The type as the descriptor writes it (`string(80)`, `decimal(18,2)`, the canonical JSON
   *  of an enum or a reference). */
  typeText?: string;
}

/** One key part in a native protocol type descriptor. */
export interface KeyPart {
  name: string;
  type: Type;
  descending: boolean;
}

/** A type descriptor (spec section 5). */
export class Desc {
  /** Fixed `string(n)` field spans outside variant cases as `[offset, length]` pairs sorted by offset. */
  readonly strs: Array<[number, number]>;
  /** Layout fingerprint (`sha256:...`) identifying this wire record layout. */
  readonly layout: string;
  /** Slash-separated schema type path (for example `Customer/Account`). */
  readonly typePath: string;
  /** Internal storage bucket identifier assigned to this node type. */
  readonly bucket: number;
  /** `true` when nodes of this type allow twins addressed by ordinal. */
  readonly ordinal: boolean;
  /** Ordered key part definitions for this node type. */
  readonly key: KeyPart[];
  /** Byte length of the fixed-size section of the binary record layout. */
  readonly fixed: number;
  /** Field descriptors in wire layout order. */
  readonly fields: Field[];
  /** Default wire values for fields added in newer schema versions. */
  readonly defaults: Array<[Field, Uint8Array]>;
  /** Map from child bucket identifier to child node type name. */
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
    offset: r.size(),
    length: r.size(),
    scale: r.u8(),
    shown: r.u8(),
  };
}

/** Decode a native-protocol `DESCRIBE` frame body into `[descriptorId, Desc]`. */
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
  const fixed = r.size();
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
  // The optional trailing `presence` section: a descriptor of a layout without optional fields
  // ends after `children`.
  if (!r.atEnd) {
    for (let i = r.varint(); i > 0; i--) {
      const number = r.varint();
      const byte = r.size();
      const bit = r.u8();
      if (bit > 7) throw new NativeProtocolError(`presence bit ${bit} outside 0..8`);
      const f = fields.find((x) => x.number === number);
      if (f) f.presence = { byte, bit };
    }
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

const I128_END = 1n << 127n;

/** A packed decimal's unscaled value; undefined when the bytes are not packed decimal. */
function packed(b: Uint8Array): bigint | undefined {
  let v = 0n;
  for (let i = 0; i < b.length; i++) {
    const hi = b[i] >> 4;
    const lo = b[i] & 15;
    // More than a 128-bit integer holds: not a decimal.
    if (hi > 9 || v >= I128_END) return undefined;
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
  /** Type descriptor describing this node's binary layout and fields. */
  readonly desc: Desc;
  /** Depth of this node in a tree result (`0` for the requested root or listing item). */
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
  /** SEARCH: the parent path of the matched node. */
  readonly parent: string | undefined;
  /** SEARCH: relevance score of the matched node, or `undefined` outside search results. */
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

  /** An optional field without a value in this node. */
  private absent(f: Field): boolean {
    if (!f.presence) return false;
    const b = this.span(f.presence.byte, 1);
    return !b || ((b[0] >> f.presence.bit) & 1) === 0;
  }

  private bytesOf(f: Field): Uint8Array | undefined {
    if (f.shown !== 1 || !this.present(f) || this.absent(f)) return undefined;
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
    if (f.shown === 1 && this.present(f) && this.absent(f)) return null;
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
          // An empty default of a shown field: it is optional, and absent.
          if (b.length === 0) fields[f.name] = null;
          else if (f.tail) fields[f.name] = "";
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
      if (n > 16) throw new NativeProtocolError(`an integer key part of ${n} bytes (at most 16)`);
      let m = 0n;
      for (let i = 0; i < n; i++) {
        const x = by(p.at + 1 + i);
        m = (m << 8n) | BigInt(h >= 0x80 ? x : ~x & 0xff);
      }
      p.at += 1 + n;
      const v = h >= 0x80 ? m : -m;
      const end = t.kind === "date" || t.kind === "timestamp" ? 1n << 63n : I128_END;
      if (v >= end || v < -end) throw new NativeProtocolError(`a ${t.kind} key part out of range`);
      return v;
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
      if (t.length > b.length - p.at) throw new NativeProtocolError("a key part shorter than its encoding");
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
  // Bit 5: the listings a tree read's `each` cut, each with the `next` that continues it
  // (spec native-protocol.md section 6, "cuts").
  const cuts: Record<string, string> = {};
  if (f & 32) for (let n = r.varint(); n > 0; n--) cuts[r.str()] = r.str();
  return { at: r.p, version, next, base, applied, tokens, cuts };
}

/** `toJson(false)` of an answer that is not one node: the caller's mistake. */
class ListingAnswerError extends TypeError {}

/** A read's answer: its frames as received, nodes read from them on demand. */
export class Rows {
  /** Raw native-protocol result frames paired with the descriptor table active when each frame arrived. */
  frames: Array<[Uint8Array, Descs]> = [];
  /** Store version at which this result was read, if reported by the server. */
  version: bigint | undefined;
  /** A listing page's `after` for the next page. */
  next: string | undefined;
  /** The path of the depth-0 nodes' parent. */
  base = "";
  /** Standby replication progress `{ through, caughtUp }` when reading from a replica, or `undefined`. */
  appliedThrough: { through: bigint; caughtUp: boolean } | undefined;
  /** Estimated token count of the returned result when requested, or `undefined`. */
  tokens: bigint | undefined;
  /** The listings a tree read's `each` cut, by canonical path, with the `next` that continues
   *  each; empty: nothing was cut. */
  cuts: Record<string, string> = {};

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

  /** The answer as the HTTP API's JSON for a GET of a node (`listing` false) or a listing.
   *  `toJson(false)` of a listing's answer is a `TypeError`. */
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
    // A node read answers with one node and no next page (OliviaDB/oliviadb#952).
    if (!v || tops.length > 0 || this.next !== undefined)
      throw new ListingAnswerError("this answer is a listing, not one node: pass true to toJson");
    v.version = version;
    // The HTTP form: "next": {"<listing path>": "<next>"}, one member per cut listing.
    if (Object.keys(this.cuts).length) v.next = { ...this.cuts };
    return v;
  }
}

// ---- the connection ----

type Received =
  | { op: number; flags: number; body: Uint8Array; descs: Descs }
  /** The connection ended; `sent`: the request had left (else it never did: nothing was applied). */
  | { closed: string; sent: boolean };

function connectionClosed(detail: string): ConnectionClosedError {
  return new ConnectionClosedError(503, { type: "unavailable", detail, retryable: false });
}

/** What a request fails with when its connection ended: one that never left is
 *  {@link ConnectionClosedError} (this connection cannot send it); a read that was sent is a
 *  retryable {@link UnavailableError} (spec transport-errors.md 3); a write that was sent may have
 *  been applied: {@link OutcomeUnknownError}. */
function lost(r: { closed: string; sent: boolean }, mutating: boolean): OliviaDbError {
  const again = "connect again (or use ReconnectingNativeClient)";
  if (!r.sent) return connectionClosed(`the connection is closed: ${r.closed}; ${again}`);
  const detail = `the connection ended: ${r.closed}`;
  return mutating
    ? new OutcomeUnknownError(504, {
        type: "outcome-unknown",
        detail: `${detail}; the request may have been applied: read before you write again`,
        retryable: false,
      })
    : new UnavailableError(503, { type: "unavailable", detail: `${detail}; ${again}`, retryable: true });
}

/** An unknown outcome of the request carries its handle. */
function carrying<T>(handle: string | undefined, p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    if (handle !== undefined && e instanceof OutcomeUnknownError) e.problem.txn_id ??= handle;
    throw e;
  });
}

function checkedOutcome([st, v]: [number, Json]): Outcome {
  if (st < 200 || st >= 300) throw OliviaDbError.of(st, v);
  return v as unknown as Outcome;
}

/** Whether a request on this route can change data (and so may have been applied when no answer came). */
function mutatingRoute(route: number, params: Record<string, string>): boolean {
  switch (route) {
    case 0x01:
    case 0x02:
    case 0x03:
    case 0x06:
    case 0x09:
    case 0x0a:
    case 0x0b:
    case 0x0d:
    case 0x0e:
    case 0x12:
    case 0x15:
    case 0x16:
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
        // Arbitrary rows are no node read's answer: that refusal is expected too.
        if (!(e instanceof ListingAnswerError)) expected(e);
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
  /** The most items kept for a reader that is not waiting (undefined: no bound). */
  limit: number | undefined;
  /** Set when the bound was reached: what came later was dropped. */
  overflowed = false;
  get length(): number {
    return this.items.length;
  }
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

/** How many change frames a change stream keeps for a reader that is not waiting for one
 *  (`highWaterMark` of {@link NativeClient.changes}). The native protocol has no per-stream credit
 *  yet, so a reader that stays behind would grow the client's memory without limit; at the bound
 *  the stream is cancelled and its iteration throws a 503 `change buffer full`, after the frames
 *  already kept (OliviaDB/oliviadb#310). */
export const CHANGE_BUFFER = 4096;

/** The credit a change stream is opened with: the most records the server sends that the reader
 *  has not taken (spec sdk-dsl.md 8, "The consumer's pace is the only flow control"). */
export const DEFAULT_CHANGE_CREDIT = 256;

/** A READY feature of the servers that do credit (0.6.0 and later). */
const CREDIT_FEATURE = "watch.start-ack";

/** The ERROR frame body of a stream that outran its bound: status, then the problem document. */
function overflowBody(limit: number): Uint8Array {
  const b: number[] = [503 >> 8, 503 & 255];
  putLp(
    b,
    enc.encode(
      JSON.stringify({
        type: "https://olivia-db.com/problems/change-buffer-full",
        title: "change buffer full",
        status: 503,
        detail: `change buffer full (${limit} frames not yet read): the stream was cancelled; open it again from the position of the last change read`,
      }),
    ),
  );
  return Uint8Array.from(b);
}

/** The default time a request waits for its answer, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** How long a request that the server answered 503 `busy` (no worker free; `retryable`, and the
 *  request was not carried out, so a write is safe to send again) is sent again, with a growing
 *  pause of 50 ms up to 1 s (spec `server-limits.md` section 8; as the Python and Java clients do,
 *  OliviaDB/oliviadb#262). See {@link NativeClient.busyRetry}. */
export const BUSY_RETRY_MS = 10_000;

function isBusy(e: unknown): boolean {
  if (!(e instanceof OliviaDbError) || e.status !== 503 || !e.retryable) return false;
  return e.type === "busy" || e.type.endsWith("/busy");
}

/** The default time the connection and the handshake of a native connection may take, in
 *  milliseconds: a node that accepts and never answers rejects after this instead of hanging, and
 *  `ReconnectingNativeClient.tcp` goes on to the next node. */
export const CONNECT_TIMEOUT_MS = 30_000;

/** `work` (a connection being made on `sock`), rejected and the socket destroyed after `ms` or when
 *  `signal` aborts (with the signal's reason). A connection that cannot be made, or does not
 *  answer, is an {@link UnavailableError} (the request never left: sending it again is safe), as
 *  for a connection that ended later; a refusal the server answered keeps its own error. */
async function within<T>(
  ms: number | null,
  sock: () => net.Socket | undefined,
  what: string,
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const late = new Promise<never>((_, rej) => {
    if (ms) {
      timer = setTimeout(() => {
        sock()?.destroy();
        rej(
          new UnavailableError(503, {
            type: "unavailable",
            detail: `${what}: timed out: no answer to the connection or the handshake within ${ms} ms`,
            retryable: true,
          }),
        );
      }, ms);
    }
    if (signal) {
      onAbort = () => {
        sock()?.destroy();
        rej(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([work, late]);
  } catch (e) {
    if (e instanceof OliviaDbError || signal?.aborted) throw e;
    if (e instanceof UnavailableError) throw e;
    // A certificate the client does not trust, or a port that speaks another protocol, will be
    // the same the next time.
    const untrusted = isTlsFailure(e);
    const detail = `${what}: ${failureText(e)}`;
    throw new UnavailableError(
      503,
      {
        type: "unavailable",
        detail: untrusted ? `${detail} (the server's certificate is not trusted: pass caFile)` : detail,
        retryable: !isFinalFailure(e),
      },
      { cause: e },
    );
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    // The work that lost the race ends with the destroyed socket; its rejection is not unhandled.
    work.catch(() => {});
  }
}

/** TLS settings of `NativeClient.connectTls`, besides the options of `node:tls`. */
export interface TlsOptions extends tls.ConnectionOptions {
  /** Trust the certificates of this PEM file instead of the platform's roots. */
  caFile?: string;
  /** The name to verify in the server's certificate, when it is not the host connected to. */
  serverName?: string;
}

/** A native-protocol connection. Concurrent requests share it, each on its own stream. */
/** The route bytes' names (spec `native-protocol.md` section 4), for `RequestEvent.method`. */
const ROUTE_NAMES: Record<number, string> = {
  0x01: "GET",
  0x02: "LOOKUP",
  0x03: "SEARCH",
  0x04: "TXN",
  0x05: "WRITE",
  0x08: "PROPOSAL",
  0x09: "VECTOR_SEARCH",
  0x0a: "LAYOUT_GET",
  0x12: "BATCH_GET",
  0x16: "CATALOG",
};

/** The credential each connection authenticated with; kept out of the object, which may be printed. */
const CREDENTIALS = new WeakMap<object, string>();

/**
 * What {@link NativeClient.connect} and {@link ReconnectingNativeClient.connect} take besides the
 * address.
 *
 * @example
 * ```ts
 * import { NativeClient } from "@olivia-db/client/native";
 *
 * const client = await NativeClient.connect({
 *   host: "localhost",
 *   port: 7655,
 *   apiKey: "dev-key",
 *   tls: { caFile: "oliviadb-ca.pem" },
 *   timeoutMs: 5_000,
 * });
 * console.log(client.features());
 * client.close();
 * ```
 */
export interface ConnectOptions {
  /** OAuth access token, or the function that gives it. Give this or `apiKey`. */
  token?: string | TokenFunction;
  apiKey?: string;
  /** TLS options (the default, verified against the system's roots); `false` for plain TCP, which a
   *  server serves on loopback only unless configured otherwise. */
  tls?: TlsOptions | false;
  /** As `connectTls`; `null`: without a limit. */
  timeoutMs?: number | null;
  signal?: AbortSignal;
  /** Of the reconnecting client. */
  retry?: NativeRetry;
}

function credentialOf(o: ConnectOptions): [string, string | TokenFunction] {
  if ((o.token === undefined) === (o.apiKey === undefined)) throw new Error("give either token or apiKey");
  return o.token !== undefined ? ["bearer", o.token] : ["token", o.apiKey!];
}

/**
 * Single-connection client for OliviaDB's multiplexed binary native protocol over TLS or TCP.
 *
 * @example
 * ```ts
 * import { NativeClient } from "@olivia-db/client/native";
 * const client = await NativeClient.connect({ host: "localhost", port: 7655, apiKey: "dev-key" });
 * const catalog = await client.catalog();
 * console.log(catalog);
 * client.close();
 * ```
 */
export class NativeClient {
  private streams = new Map<number, Queue<Received>>();
  private nextStream = 3;
  private descs: Descs = new Map();
  /** The fields of every writer layout a descriptor of this connection described, by layout
   *  id: [number, name, type text] each (typed code reads a node of an older layout by them;
   *  never dropped, a few hundred bytes per layout). */
  private layouts = new Map<string, Array<[number, string, string]>>();
  private chunks: Uint8Array[] = [];
  private have = 0;
  /** The bytes to have before there is a frame to look at. */
  private need = 5;
  private closedWhy: string | undefined;
  private handshake: Queue<[number, Uint8Array]> | undefined = new Queue();
  private pinger: ReturnType<typeof setInterval> | undefined;

  private readonly sock: net.Socket;
  private timeoutMs = REQUEST_TIMEOUT_MS;
  /** `[Symbol.asyncDispose]` is draining the connection: no new request is sent. */
  private draining = false;
  /** The change streams open now, by stream id (ended by `[Symbol.asyncDispose]`). */
  private watching = new Map<number, Queue<Received>>();
  /** From READY: the largest frame the server accepts, and the requests in flight it accepts on
   *  a connection (the defaults are those of spec `native-protocol.md` section 3). */
  private maxFrame = DEFAULT_MAX_FRAME;
  private maxStreams = 1024;
  /** From READY: the server sends STARTED first on a change stream (it repeats `change_started=1`). */
  private changeStarted = false;
  /** READY's `features`: the server's capabilities. */
  private capabilities: readonly string[] = [];
  /** From READY `features`: the server has transaction handles (`txn.id`). */
  private txnIds = false;
  /** From READY `features`: the server has the route `CATALOG` (`catalog.native`). */
  private catalogRoute = false;
  /** From READY `features`: the server holds a change stream to the credit it was given. */
  private credit = false;
  /** Requests waiting for a free slot among `maxStreams`. */
  private slotWaiters: Array<() => void> = [];

  /** How long a request waits for its answer ({@link REQUEST_TIMEOUT_MS}, 30 s, by default; `null`
   *  or 0: without a limit). When it passes the request is cancelled on the server as far as that
   *  is possible and rejects with {@link OutcomeUnknownError} for a request that can change data
   *  (it may have been applied: read before you write again) and {@link UnavailableError} for a
   *  read. A change stream waits for its records without limit. */
  timeout(ms: number | null): this {
    this.timeoutMs = ms ?? 0;
    return this;
  }

  private busyMs = BUSY_RETRY_MS;

  /** How long a request is sent again while the server answers 503 `busy` ({@link BUSY_RETRY_MS}, 10 s,
   *  by default; 0: not at all, the error is thrown at once). The server did not run such a request, so a
   *  write is sent again as well. Returns the client. */
  busyRetry(ms: number): this {
    this.busyMs = Math.max(0, ms);
    return this;
  }

  private async retryBusy<T>(f: () => Promise<T>): Promise<T> {
    const deadline = performance.now() + this.busyMs;
    let pause = 50;
    for (;;) {
      try {
        return await f();
      } catch (e) {
        if (!isBusy(e) || performance.now() + pause > deadline) throw e;
      }
      // From the upper half of the pause: callers refused together do not come back together.
      await new Promise<void>((res) => setTimeout(res, pause / 2 + Math.random() * (pause / 2)));
      pause = Math.min(pause * 2, 1000);
    }
  }

  /** The next frame of a request's stream, within the timeout. */
  private async await(q: Queue<Received>, s: number, mutating: boolean, o?: RequestOptions): Promise<Received> {
    const limit = o?.timeoutMs ?? this.timeoutMs;
    let aborted = false;
    let off = (): void => {};
    let r: Received | undefined;
    if (o?.signal) {
      const sig = o.signal;
      const gone = new Promise<undefined>((res) => {
        const f = () => {
          aborted = true;
          res(undefined);
        };
        if (sig.aborted) f();
        else {
          sig.addEventListener("abort", f, { once: true });
          off = () => sig.removeEventListener("abort", f);
        }
      });
      try {
        r = await Promise.race([q.takeWithin(limit), gone]);
      } finally {
        off();
      }
    } else r = await q.takeWithin(limit);
    if (r === undefined) {
      const c = new Uint8Array(4);
      new DataView(c.buffer).setUint32(0, s);
      if (this.closedWhy === undefined) this.sock.write(frame(OP.CANCEL, 0, c));
      if (aborted) {
        // The caller gave up: the request is cancelled; a write that was sent may have been applied.
        if (!mutating) throw o!.signal!.reason;
        throw new OutcomeUnknownError(
          504,
          {
            type: "outcome-unknown",
            detail: "the request was aborted by the caller; it may have been applied: read before you write again",
            retryable: false,
          },
          { cause: o!.signal!.reason },
        );
      }
      const detail = `${this.where}timed out: no answer within ${limit} ms`;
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
   *  HTTP Authorization header would carry. The connection and the handshake take at most `timeoutMs`;
   *  a connection that fails or times out rejects with {@link UnavailableError}, an aborted `signal`
   *  with its reason (the socket is closed). */
  static connectTcp(
    host: string,
    port: number,
    scheme: string,
    credential: string | TokenFunction,
    timeoutMs: number | null = CONNECT_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<NativeClient> {
    warnClearText(host);
    const sock = net.connect({ host, port });
    return within(
      timeoutMs,
      () => sock,
      `${host}:${port}`,
      NativeClient.start(sock, "connect", scheme, credential, `${host}:${port}`),
      signal,
    );
  }

  /** Connects over TLS (spec `native-protocol.md` section 1): TLS from the first byte, ALPN
   *  `oliviadb/1` offered and required, the certificate chain verified against the platform's
   *  roots (`tls.getCACertificates("system")`, Node 22.15 and later; earlier Node versions use
   *  Node's own roots) or `options.caFile` / `options.ca`, and the server name
   *  (`options.serverName`, else `host`) verified against the certificate. Other `options` are
   *  passed to `node:tls`. The connection, the TLS handshake and the native handshake take at most
   *  `timeoutMs` (default {@link CONNECT_TIMEOUT_MS}; `null`: without a limit); a connection that fails or
   *  times out rejects with {@link UnavailableError}, and an aborted `signal` rejects with its reason and
   *  closes the socket. */
  static async connectTls(
    host: string,
    port: number,
    scheme: string,
    credential: string | TokenFunction,
    options: TlsOptions = {},
    timeoutMs: number | null = CONNECT_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<NativeClient> {
    // A CA file that cannot be read is said now, not as a node that is unavailable.
    const { caFile, ...rest } = options;
    if (rest.ca === undefined && caFile !== undefined) options = { ...rest, ca: readCaFile(caFile) };
    const made: { sock?: net.Socket } = {};
    return within(
      timeoutMs,
      () => made.sock,
      `${host}:${port}`,
      NativeClient.connectTlsNow(host, port, scheme, credential, options, made),
      signal,
    );
  }

  private static async connectTlsNow(
    host: string,
    port: number,
    scheme: string,
    credential: string | TokenFunction,
    options: TlsOptions,
    made: { sock?: net.Socket },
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
      // RFC 6066: an IP address is not a server name (the certificate is still checked for it).
      servername: net.isIP(name) ? undefined : name,
      ALPNProtocols: [ALPN],
      rejectUnauthorized: true,
      checkServerIdentity: (_h, cert) => tls.checkServerIdentity(name, cert),
    });
    made.sock = sock;
    try {
      await new Promise<void>((res, rej) => {
        sock.once("secureConnect", () => res());
        sock.once("error", (e: NodeJS.ErrnoException) => {
          // Not reached at all: the error is the connection's, not the handshake's.
          if (e.syscall === "connect" || e.syscall === "getaddrinfo" || e.name === "AggregateError") rej(e);
          else {
            const said = new Error(`TLS handshake: ${e.message}`);
            rej(Object.assign(said, { code: e.code }));
          }
        });
      });
    } catch (e) {
      sock.destroy();
      throw e;
    }
    if (sock.alpnProtocol !== ALPN) {
      sock.destroy();
      throw new Error(`the server selected ALPN ${sock.alpnProtocol || "none"}, not ${ALPN}`);
    }
    return NativeClient.start(sock, null, scheme, credential, `${host}:${port}`);
  }

  /** {@link connectTls} (or with `tls: false` {@link connectTcp}) with named options, the credential
   *  named as `OliviaDbClient` names it. */
  static async connect(o: ConnectOptions & { host: string; port: number }): Promise<NativeClient> {
    const [scheme, credential] = credentialOf(o);
    const limit = o.timeoutMs === undefined ? CONNECT_TIMEOUT_MS : o.timeoutMs;
    if (o.tls === false) return NativeClient.connectTcp(o.host, o.port, scheme, credential, limit, o.signal);
    return NativeClient.connectTls(o.host, o.port, scheme, credential, o.tls, limit, o.signal);
  }

  /** Connects over a Unix socket. */
  static connectUnix(path: string, scheme: string, credential: string | TokenFunction): Promise<NativeClient> {
    const sock = net.connect({ path });
    return within(CONNECT_TIMEOUT_MS, () => sock, path, NativeClient.start(sock, "connect", scheme, credential, path));
  }

  /** `host:port: ` of the server, for the text of errors. */
  private where = "";

  private static async start(
    sock: net.Socket,
    ready: string | null,
    scheme: string,
    credential: string | TokenFunction,
    where: string,
  ): Promise<NativeClient> {
    if (ready !== null) {
      await new Promise<void>((res, rej) => {
        sock.once(ready, () => res());
        sock.once("error", rej);
      });
    }
    if (typeof credential === "function") {
      // One connection: asked once.
      try {
        credential = await new TokenSource(credential).get();
      } catch (e) {
        sock.destroy();
        throw e;
      }
    }
    const c = new NativeClient(sock);
    CREDENTIALS.set(c, credential);
    c.where = `${where}: `;
    // HELLO and AUTH together (spec section 3), then READY and AUTH_OK.
    const hello: number[] = [0, 1, 0, 1];
    putVarint(hello, 2);
    putLp(hello, enc.encode("client"));
    putLp(hello, enc.encode("oliviadb-js 0.7.1"));
    // STARTED, the acknowledgement of a change stream with its start position (OliviaDB/oliviadb#379).
    putLp(hello, enc.encode("change_started"));
    putLp(hello, enc.encode("1"));
    const auth: number[] = [];
    putLp(auth, enc.encode(scheme));
    putLp(auth, enc.encode(credential));
    sock.write(frame(OP.HELLO, 1, hello));
    sock.write(frame(OP.AUTH, 1, auth));
    for (const want of [OP.READY, OP.AUTH_OK]) {
      const [o, body] = await c.handshake!.take();
      if (o === -1) {
        sock.destroy();
        const why = text(body);
        const said = new Error(`closed during the handshake: ${why}`);
        throw why.includes("TLS alert") ? Object.assign(said, { code: "OLIVIADB_TLS_ALERT" }) : said;
      }
      if (o === OP.ERROR) {
        sock.destroy();
        throw problem(body);
      }
      if (o !== want) {
        sock.destroy();
        throw new NativeProtocolError(`opcode 0x${o.toString(16).padStart(2, "0")} in the handshake`);
      }
      if (o === OP.READY) {
        // version u16; server str; max_frame u32; options.
        const r = new Rd(body);
        r.u16();
        r.lp();
        c.maxFrame = r.u32();
        for (let i = r.varint(); i > 0; i--) {
          const k = text(r.lp());
          const v = text(r.lp());
          if (k === "change_started") c.changeStarted = v === "1";
          if (k === "features") {
            c.capabilities = v.split(",");
            c.credit = v.split(",").includes(CREDIT_FEATURE);
            c.txnIds = v.split(",").includes(TXN_ID_CAPABILITY);
            c.catalogRoute = v.split(",").includes("catalog.native");
          }
          if (k === "max_streams" && /^[0-9]{1,9}$/.test(v) && Number(v) > 0) c.maxStreams = Number(v);
        }
      }
    }
    c.handshake = undefined;
    c.keepalive(KEEPALIVE_MS);
    return c;
  }

  /** The bytes received and not yet a whole frame are kept as they came and joined once, when
   *  the frame they start is complete. A frame longer than the connection accepts is refused at
   *  its header (spec section 2, "The length a client accepts"). */
  private onData(d: Buffer): void {
    this.chunks.push(d);
    this.have += d.length;
    if (this.have < this.need) return;
    const b = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.have);
    let p = 0;
    this.need = 5;
    try {
      // No frame is that long: a TLS alert record, the answer of a TLS port to plain bytes.
      if (this.handshake && b.length >= 2 && b[0] === 0x15 && b[1] === 0x03)
        throw new NativeProtocolError("the peer answered with a TLS alert (is this a TLS port? use connectTls)");
      while (b.length - p >= 4) {
        const len = new DataView(b.buffer, b.byteOffset + p, 4).getUint32(0);
        if (len < 6) throw new NativeProtocolError("a frame shorter than its header");
        if (b.length - p < 5) break;
        const view = new DataView(b.buffer, b.byteOffset + p);
        const op = b[p + 4];
        // READY may carry a smaller max_frame than the default. A CHANGE (two nodes) and the
        // last ROWS frame (a tree read's cut listings) may be four times as long.
        const long = op === OP.CHANGE || (op === OP.ROWS && (b[p + 5] & MORE) === 0);
        const most = Math.max(this.maxFrame, DEFAULT_MAX_FRAME) * (long ? 4 : 1);
        if (4 + len > most) {
          throw new NativeProtocolError(`a frame of ${4 + len} bytes, above max_frame (at most ${most} here)`);
        }
        if (b.length - p < 4 + len) {
          this.need = 4 + len;
          break;
        }
        const flags = b[p + 5];
        const stream = view.getUint32(6);
        const body = new Uint8Array(b.subarray(p + HEADER, p + 4 + len));
        p += 4 + len;
        this.dispatch(op, flags, stream, body);
      }
    } catch (e) {
      this.chunks = [];
      this.have = 0;
      this.sock.destroy();
      this.onClose(String(e instanceof Error ? e.message : e));
      return;
    }
    // A copy, so that a frame already handed out does not keep the whole buffer.
    this.chunks = p < b.length ? [new Uint8Array(b.subarray(p))] : [];
    this.have = b.length - p;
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
      const q = this.streams.get(stream);
      if (q === undefined || q.overflowed) return;
      if (q.limit !== undefined && q.length >= q.limit) {
        // A change stream whose reader is behind: end it (the frames kept stay readable) rather
        // than grow, and tell the server to stop sending.
        q.overflowed = true;
        q.push({ op: OP.ERROR, flags: 0, body: overflowBody(q.limit), descs: this.descs });
        const c = new Uint8Array(4);
        new DataView(c.buffer).setUint32(0, stream);
        if (this.closedWhy === undefined) this.sock.write(frame(OP.CANCEL, 0, c));
        return;
      }
      q.push({ op, flags, body, descs: this.descs });
    }
  }

  private onClose(why: string): void {
    if (this.closedWhy !== undefined) return;
    // During the handshake the connect's error names the address itself.
    if (!this.handshake) why = this.where + why;
    this.closedWhy = why;
    if (this.pinger !== undefined) clearInterval(this.pinger);
    this.pinger = undefined;
    this.handshake?.push([-1, enc.encode(why)]);
    for (const q of this.streams.values()) q.push({ closed: why, sent: true });
    for (const w of this.slotWaiters.splice(0)) w();
  }

  /** Ends a stream and lets a request that waits for a slot go on. */
  private endStream(s: number): void {
    if (this.streams.delete(s)) this.slotWaiters.shift()?.();
  }

  /** Waits until a stream ends, no later than `deadline` (`limit` ms after the request began; 0: no
   *  limit) and no longer than the request's `signal`: nothing is sent yet. */
  private streamEnd(limit: number, deadline: number, o?: RequestOptions): Promise<void> {
    return new Promise<void>((res, rej) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        clearTimeout(timer);
        o?.signal?.removeEventListener("abort", aborted);
      };
      const wake = () => {
        done();
        res();
      };
      const giveUp = (why: unknown) => {
        done();
        const at = this.slotWaiters.indexOf(wake);
        if (at >= 0) this.slotWaiters.splice(at, 1);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the signal's own reason
        rej(why);
      };
      const aborted = () => giveUp(o!.signal!.reason);
      if (limit > 0)
        timer = setTimeout(
          () => {
            const detail = `${this.where}no free stream within ${limit} ms: ${this.maxStreams} requests are in flight on this connection (max_streams of READY)`;
            giveUp(new UnavailableError(503, { type: "unavailable", detail, retryable: true }));
          },
          Math.max(0, deadline - Date.now()),
        );
      o?.signal?.addEventListener("abort", aborted, { once: true });
      this.slotWaiters.push(wake);
    });
  }

  private async send(
    route: number,
    path: string,
    params: Record<string, string>,
    body: Uint8Array,
    o?: RequestOptions,
  ): Promise<[number, Queue<Received>]> {
    const b: number[] = [route];
    putLp(b, enc.encode(path));
    const keys = Object.keys(params).sort();
    putVarint(b, keys.length);
    for (const k of keys) {
      putLp(b, enc.encode(k));
      putLp(b, enc.encode(params[k]));
    }
    putLp(b, body);
    // A request the server would refuse as too large is refused here, before anything is sent:
    // nothing was applied, and the connection (shared by every caller) is untouched.
    const size = HEADER + b.length;
    if (size > this.maxFrame) {
      throw OliviaDbError.of(413, {
        type: "https://olivia-db.com/problems/frame-too-large",
        title: "frame too large",
        detail: `the request is ${size} bytes; the server accepts frames of at most ${this.maxFrame} bytes (max_frame of READY)`,
        retryable: false,
      });
    }
    // At most `max_streams` requests in flight: wait for a slot (the wait ends with the
    // connection) rather than have the server answer 429.
    o?.signal?.throwIfAborted();
    const limit = o?.timeoutMs ?? this.timeoutMs;
    const deadline = Date.now() + limit;
    while (this.closedWhy === undefined && this.streams.size >= this.maxStreams)
      await this.streamEnd(limit, deadline, o);
    const s = this.nextStream;
    this.nextStream += 2;
    const q = new Queue<Received>();
    this.streams.set(s, q);
    if (this.closedWhy !== undefined || this.draining) {
      q.push({ closed: this.closedWhy ?? "the client is closing", sent: false });
      return [s, q];
    }
    this.sock.write(frame(OP.REQUEST, s, b));
    return [s, q];
  }

  private tracing: { traceparent?: TraceparentSource; onRequest?: RequestHook } = {};

  /** Tracing hooks (OliviaDB/oliviadb#111): `traceparent` (a string, or a function asked for each
   *  request) travels as the request's `traceparent` parameter, so the server's spans are children
   *  of the caller's; `onRequest` is told of each call when it ends (method is the route's name,
   *  `GET`, `TXN`, `BATCH_GET`...; what the hook throws is swallowed). */
  observe(o: { traceparent?: TraceparentSource; onRequest?: RequestHook }): this {
    this.tracing = o;
    return this;
  }

  /** `f` with the request's `traceparent` among its parameters, and the event told afterwards. */
  private async observed<T>(
    route: number,
    path: string,
    params: Record<string, string>,
    f: (params: Record<string, string>) => Promise<T>,
    status: (v: T) => number,
  ): Promise<T> {
    const { traceparent, onRequest } = this.tracing;
    const attempt = (p: Record<string, string>): Promise<T> => this.retryBusy(() => f(p));
    if (traceparent === undefined && !reported(onRequest)) return attempt(params);
    const tp = traceparentOf(traceparent);
    const t0 = performance.now();
    let st = 0;
    let error: OliviaDbError | undefined;
    try {
      const v = await attempt(tp ? { ...params, traceparent: tp } : params);
      st = status(v);
      return v;
    } catch (e) {
      if (e instanceof OliviaDbError) {
        error = e;
        st = e.status;
      }
      throw e;
    } finally {
      emit(onRequest, {
        protocol: "native",
        method: ROUTE_NAMES[route] ?? `0x${route.toString(16).padStart(2, "0")}`,
        path,
        status: st,
        durationMs: performance.now() - t0,
        traceparent: tp,
        error,
      });
    }
  }

  private rows(
    route: number,
    path: string,
    params: Record<string, string>,
    body: Uint8Array,
    o?: RequestOptions,
  ): Promise<Rows> {
    return this.observed(
      route,
      path,
      params,
      (p) => this.rows0(route, path, p, body, o),
      () => 200,
    );
  }

  private async rows0(
    route: number,
    path: string,
    params: Record<string, string>,
    body: Uint8Array,
    o?: RequestOptions,
  ): Promise<Rows> {
    const [s, q] = await this.send(route, path, params, body, o);
    try {
      const rows = new Rows();
      for (;;) {
        const r = await this.await(q, s, false, o);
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
            rows.cuts = h.cuts;
            return rows;
          }
        } else if (r.op === OP.ERROR) {
          throw problem(r.body);
        } else {
          throw new NativeProtocolError(`opcode 0x${r.op.toString(16)} in a result`);
        }
      }
    } finally {
      this.endStream(s);
    }
  }

  /** `GET /v1/aggregates/{path}` (a node, `tree=true` with `each`, or a listing page). */
  get(path: string, params: Record<string, string> = {}, o?: RequestOptions): Promise<Rows> {
    return this.rows(0x01, path, params, new Uint8Array(), o);
  }

  /** `GET /v1/lookup/{index}`. */
  lookup(index: string, params: Record<string, string> = {}, o?: RequestOptions): Promise<Rows> {
    return this.rows(0x02, index, params, new Uint8Array(), o);
  }

  /** `POST /v1/search/{aggregate}` with the HTTP body. */
  search(aggregate: string, body: Json, o?: RequestOptions): Promise<Rows> {
    return this.rows(0x03, aggregate, {}, enc.encode(JSON.stringify(body)), o);
  }

  private json(
    route: number,
    path: string,
    params: Record<string, string>,
    body?: Json,
    o?: RequestOptions,
  ): Promise<[number, Json]> {
    return this.observed(
      route,
      path,
      params,
      (p) => this.json0(route, path, p, body, o),
      (v) => v[0],
    );
  }

  private async json0(
    route: number,
    path: string,
    params: Record<string, string>,
    body?: Json,
    o?: RequestOptions,
  ): Promise<[number, Json]> {
    const sent = enc.encode(body === undefined ? "" : JSON.stringify(body));
    const [s, q] = await this.send(route, path, params, sent, o);
    try {
      const r = await this.await(q, s, mutatingRoute(route, params), o);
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
      this.endStream(s);
    }
  }

  /** `POST /v1/txn`: the HTTP route's status and answer. A transaction without an idempotency key
   *  gets a transaction handle when the server has `txn.id`; its unknown outcome carries it. */
  txn(body: Json, o?: RequestOptions): Promise<[number, Json]> {
    let handle = typeof body.txn_id === "string" ? body.txn_id : undefined;
    if (handle !== undefined) {
      if (!this.txnIds) return Promise.reject(noTxnIds());
    } else if (this.txnIds && body.idempotency_key === undefined && !body.lookup) {
      handle = newTxnId(...opPaths(body));
      body = { ...body, txn_id: handle };
    }
    return carrying(handle, this.json(0x04, "", {}, body, o));
  }

  /** As `OliviaDbClient.outcome`. */
  async outcome(txnId: string, o?: RequestOptions): Promise<Outcome> {
    if (!this.txnIds) throw noTxnIds();
    return checkedOutcome(await this.json(0x04, "", {}, { lookup: true, txn_id: txnId }, o));
  }

  /** `GET /v1/aggregates/{path}` (`lookup` false) or `GET /v1/lookup/{index}` with `count=true` in
   *  `params`: the JSON answer, a count not being rows on the native protocol (spec
   *  native-protocol.md 4.5, 4.6). A read: it is sent again after a lost connection. */
  count(lookup: boolean, path: string, params: Record<string, string>, o?: RequestOptions): Promise<[number, Json]> {
    return this.json(lookup ? 0x02 : 0x01, path, params, undefined, o);
  }

  /** The server's capabilities, as the handshake listed them (`GET /v1/capabilities`). */
  features(): Promise<readonly string[]> {
    return Promise.resolve(this.capabilities);
  }

  /** `GET /v1/data/catalog` (route `CATALOG`, capability `catalog.native`): the same document. */
  catalog(o?: RequestOptions): Promise<[number, Json]> {
    if (!this.catalogRoute) {
      const detail = "the server lacks catalog.native: read the data catalog over HTTP";
      return Promise.reject(new OliviaDbError(0, { detail }));
    }
    return this.json(0x16, "", {}, undefined, o);
  }

  /** `POST /v1/aggregates:batchGet` (route `BATCH_GET`): several nodes in one snapshot. A read: it
   *  is sent again after a lost connection. */
  batchGet(body: Json, o?: RequestOptions): Promise<[number, Json]> {
    return this.json(0x12, "", {}, body, o);
  }

  /** `POST /v1/vector-search/{index}` (route `VECTOR_SEARCH`, spec `native-protocol.md` 4.1): a read. */
  vectorSearch(index: string, body: Json, o?: RequestOptions): Promise<[number, Json]> {
    return this.json(0x09, index, {}, body, o);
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

  /** `POST`, `PATCH` or `DELETE /v1/aggregates/{path}`: the status and the JSON answer. `key`: the
   *  idempotency key (parameter `idempotency-key`); `txnId`: the write's transaction handle
   *  (parameter `txn-id`), a fresh one when the server has them and there is no key. */
  write(
    method: string,
    path: string,
    body: Json,
    o?: RequestOptions,
    key?: string,
    txnId?: string,
  ): Promise<[number, Json]> {
    let handle = txnId;
    if (handle !== undefined) {
      if (!this.txnIds) return Promise.reject(noTxnIds());
    } else if (this.txnIds && key === undefined) handle = newTxnId(path);
    const params: Record<string, string> = { method };
    if (key !== undefined) params["idempotency-key"] = key;
    if (handle !== undefined) params["txn-id"] = handle;
    return carrying(handle, this.json(0x05, path, params, body, o));
  }

  /** `GET /v1/find/{type}`: ask a node type (its path, `Customer/Card`) by the value of the
   *  fields `by`; the server chooses the index (no synchronous index of the type that starts with
   *  those fields: 422 `no-index`, never a scan). The status and the JSON of a lookup, whose
   *  `index` names the index used; `params` are those of {@link lookup} (`limit`, `after`, `from`,
   *  `to`, `prefix`, `count`). */
  find(type: string, by: string[], key: string[], params: Record<string, string> = {}): Promise<[number, Json]> {
    if (by.length === 0 || by.length !== key.length)
      throw new RangeError("find: one value in key for each field in by");
    return this.json(0x15, type, { ...params, by: by.join(","), key: key.map(encodeURIComponent).join(",") });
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
   *  principal with the admin scope: the first call answers `[202, {input_required,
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
   *  cancelled). The reader's pace is the flow control: the server sends at most `buffer` records
   *  (default {@link DEFAULT_CHANGE_CREDIT}) that have not been read, and ends a stream that reads
   *  nothing for its `credit_timeout_ms` with 503 `stream-paused` and the position. A server older
   *  than 0.6 does no credit: at most `highWaterMark` frames (default {@link CHANGE_BUFFER}) are
   *  then kept for a reader that is not waiting; when it falls further behind, the iteration yields
   *  the frames kept, then throws `OliviaDbError` 503 `change buffer full` and the stream is
   *  cancelled on the server: open it again from the position of the last change read. This stream
   *  is not resumed; `Db.watchStream` is. The request is sent at the
   *  first `next()`; {@link NativeClient.changesStarted} sends it at once and waits for the
   *  server's acknowledgement. */
  async *changes(
    paths: string[],
    from: string,
    o: { signal?: AbortSignal; highWaterMark?: number; buffer?: number } = {},
  ): AsyncGenerator<Change> {
    const st = await this.changesStarted(paths, from, o);
    try {
      yield* st;
    } finally {
      await st.return();
    }
  }

  /** As {@link NativeClient.changes}, opened now: it returns when the server has fixed the
   *  stream's start (`STARTED`, spec native-protocol.md 4, "Starting a change stream"), so a write
   *  made after this resolves is on the stream. `start` is the position the stream starts after;
   *  `null` (and `startConfirmed` false) when the server does not acknowledge (older than 0.6):
   *  the start was then fixed when it first read the log, and a write made right after may fall
   *  before it. Stop with `return()`, the signal, or by leaving a `for await`. */
  async changesStarted(
    paths: string[],
    from: string,
    o: { signal?: AbortSignal; highWaterMark?: number; buffer?: number } = {},
  ): Promise<ChangeStream> {
    const bound = Math.max(1, Math.floor(o.highWaterMark ?? CHANGE_BUFFER));
    const window = this.credit
      ? Math.max(1, Math.floor(o.buffer ?? Math.min(DEFAULT_CHANGE_CREDIT, bound)))
      : undefined;
    const params: Record<string, string> = { path: paths.join(" "), from };
    if (window !== undefined) params.credit = String(window);
    const [s, q] = await this.send(0x06, "", params, new Uint8Array());
    // With credit the server keeps to the window; the frames of the start and the end come on top.
    q.limit = window === undefined ? bound : Math.max(bound, window + 2);
    this.watching.set(s, q);
    const st = new ChangeStream(this, s, q, o.signal, window);
    if (this.changeStarted) {
      const r = await q.take();
      if ("closed" in r) {
        this.endChange(s);
        throw lost(r, false);
      }
      if (r.op === OP.STARTED) st.start = text(new Rd(r.body).lp());
      else {
        this.endChange(s, r.op !== OP.END && r.op !== OP.ERROR);
        if (r.op === OP.ERROR) throw problem(r.body);
        throw new NativeProtocolError(`opcode 0x${r.op.toString(16)} before STARTED`);
      }
    }
    return st;
  }

  /** @internal CREDIT: the server may send `n` more records on change stream `s`. */
  grantChange(s: number, n: number): void {
    if (this.closedWhy !== undefined) return;
    const b: number[] = [];
    putVarint(b, n);
    this.sock.write(frame(OP.CREDIT, s, Uint8Array.from(b)));
  }

  /** @internal Ends a change stream: cancels it on the server unless it ended itself. */
  endChange(s: number, cancel = false): void {
    if (cancel && this.closedWhy === undefined) {
      const c = new Uint8Array(4);
      new DataView(c.buffer).setUint32(0, s);
      this.sock.write(frame(OP.CANCEL, 0, c));
    }
    this.watching.delete(s);
    this.endStream(s);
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

  /** Lets the process end while this connection is open (an open native connection otherwise keeps
   *  Node.js running; the PING timer never did). For command-line tools and tests; {@link ref}
   *  undoes it. */
  unref(): this {
    this.sock.unref();
    return this;
  }

  /** Keep the Node.js event loop alive while this socket is open (undoes {@link unref}). */
  ref(): this {
    this.sock.ref();
    return this;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /**
   * `await using client = ...`: a clean close. New requests are refused, the change streams are
   * ended (cancelled on the server), the requests in flight are given their answers (at most the
   * request timeout, 5 s when there is none), then the socket is ended (the TLS close) and, if
   * the server does not close its side within a second, destroyed.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.closedWhy !== undefined) return;
    this.draining = true;
    for (const q of this.watching.values()) q.push({ op: OP.END, flags: 0, body: new Uint8Array(), descs: this.descs });
    const until = Date.now() + (this.timeoutMs > 0 ? this.timeoutMs : 5000);
    while (this.streams.size > 0 && this.closedWhy === undefined && Date.now() < until)
      await new Promise((r) => setTimeout(r, 5));
    if (this.closedWhy === undefined) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          this.sock.destroy();
          resolve();
        }, 1000);
        this.sock.once("close", () => {
          clearTimeout(t);
          resolve();
        });
        this.sock.end();
      });
    }
    this.onClose("closed by the client");
    this.sock.destroy();
  }
}

/** A change stream opened by {@link NativeClient.changesStarted}: an async iterator of records. */
export class ChangeStream implements AsyncIterableIterator<Change> {
  /** The position the stream starts after, as the server fixed it; null when it did not say. */
  start: string | null = null;
  #done = false;
  #stop: () => void;
  private readonly c: NativeClient;
  private readonly s: number;
  private readonly q: Queue<Received>;
  private readonly signal: AbortSignal | undefined;
  /** The credit the stream was opened with (undefined: the server does none), and the records
   *  read since the last grant. */
  private readonly window: number | undefined;
  private taken = 0;
  constructor(c: NativeClient, s: number, q: Queue<Received>, signal?: AbortSignal, window?: number) {
    this.window = window;
    this.c = c;
    this.s = s;
    this.q = q;
    this.signal = signal;
    // An abort ends the iteration (the stream is cancelled on the server).
    this.#stop = () => q.push({ op: OP.END, flags: 0, body: new Uint8Array(), descs: new Map() });
    if (signal?.aborted) this.#stop();
    else signal?.addEventListener("abort", this.#stop, { once: true });
  }
  /** Whether the server acknowledged the start (`start` is not null). */
  get startConfirmed(): boolean {
    return this.start !== null;
  }
  [Symbol.asyncIterator](): this {
    return this;
  }
  /** Await the next change record on the stream; throws {@link UnavailableError} if the connection drops. */
  async next(): Promise<IteratorResult<Change>> {
    while (!this.#done) {
      const r = await this.q.take();
      if ("closed" in r) {
        this.#end(false);
        throw lost(r, false);
      }
      if (r.op === OP.CHANGE) {
        if (this.window !== undefined && ++this.taken >= Math.max(1, this.window >> 1)) {
          this.c.grantChange(this.s, this.taken);
          this.taken = 0;
        }
        return { done: false, value: new Change(r.body, r.descs) };
      }
      if (r.op === OP.STARTED) continue;
      if (r.op === OP.END) {
        this.#end(true);
        break;
      }
      this.#end(r.op !== OP.ERROR);
      if (r.op === OP.ERROR) throw problem(r.body);
      throw new NativeProtocolError(`opcode 0x${r.op.toString(16)} in a change stream`);
    }
    return { done: true, value: undefined };
  }
  /** Close the change stream early and cancel the subscription on the server. */
  return(): Promise<IteratorResult<Change>> {
    this.#end(true);
    return Promise.resolve({ done: true, value: undefined });
  }
  #end(cancel: boolean): void {
    if (this.#done) return;
    this.#done = true;
    this.signal?.removeEventListener("abort", this.#stop);
    this.c.endChange(this.s, cancel);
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
    if (r.atEnd && !(cflags & 3)) {
      // The frame an erasure had before the server sent its identity (0.5.2 and older): it ends at
      // the parent, with no node and no path. It is an erasure whose identity is unknown
      // (OliviaDB/oliviadb#308: a mixed deployment must not fail at it).
      return {
        key: id,
        position,
        collection: "",
        path: "",
        type: "",
        node_key: null,
        op,
        version: intJson(version),
        layout: null,
        erased: true,
      };
    }
    if (cflags & 4) {
      // The data subject was erased: no node, so its identity follows the parent (spec
      // native-protocol.md 6.2: path, type, key as JSON text). The record is the HTTP stream's, with
      // "erased": true and neither "before" nor "after".
      const path = r.str();
      const type = r.str();
      const nodeKey = JSON.parse(r.str()) as Json;
      return {
        key: id,
        position,
        collection: path.split("/")[0],
        path,
        type,
        node_key: nodeKey,
        op,
        version: intJson(version),
        layout: null,
        erased: true,
      };
    }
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
/** How long a {@link ReconnectingNativeClient} tries a request again: at least `retryForMs`
 *  (default 15 s) and `retries` (default 3) rounds of the nodes. */
export interface NativeRetry {
  retryForMs?: number;
  retries?: number;
}

/**
 * Auto-reconnecting wrapper around {@link NativeClient} that fails over across HA nodes and retries
 * reads and idempotent writes after transport drops.
 *
 * @example
 * ```ts
 * import { ReconnectingNativeClient } from "@olivia-db/client/native";
 * const client = await ReconnectingNativeClient.connect({
 *   nodes: ["localhost:7655"],
 *   apiKey: "dev-key",
 * });
 * const [status] = await client.catalog();
 * console.log(status);
 * client.close();
 * ```
 */
export class ReconnectingNativeClient {
  /** The source of the token, when `tcp` or `tls` was given a function. */
  private tokens: TokenSource | undefined;
  /** Connections left to their requests and streams for one with a newer token. */
  private replaced = new Set<NativeClient>();
  private cur: NativeClient | undefined;
  private connecting: Promise<NativeClient> | undefined;
  private closedByClient = false;
  private unreffed = false;

  /** @param connector makes a connection: `() => NativeClient.connectTcp(host, port, "token", key)`,
   *  or one that tries the nodes of an HA pair in order. */
  private readonly connector: () => Promise<NativeClient>;
  constructor(connector: () => Promise<NativeClient>, retry: NativeRetry = {}) {
    this.connector = connector;
    this.retryForMs = retry.retryForMs ?? RETRY_FOR_MS;
    this.retries = retry.retries ?? 3;
  }

  /** How long, and for how many rounds of the nodes, a request is tried again. */
  private retryForMs: number;
  private retries: number;
  private nodes = 1;
  /** Makes the next connection start at the next node. */
  private advance: () => void = () => {};

  /** {@link tls} (or with `tls: false` {@link tcp}) with named options. */
  static connect(o: Omit<ConnectOptions, "signal"> & { nodes: string[] }): ReconnectingNativeClient {
    const [scheme, credential] = credentialOf(o);
    const limit = o.timeoutMs === undefined ? CONNECT_TIMEOUT_MS : o.timeoutMs;
    if (o.tls === false) return ReconnectingNativeClient.tcp(o.nodes, scheme, credential, limit, o.retry);
    return ReconnectingNativeClient.tls(o.nodes, scheme, credential, o.tls, limit, o.retry);
  }

  /** Plain TCP to `nodes` (`host:port` each), tried in order, the one that answered last first. A node
   *  that does not connect and answer the handshake within `timeoutMs` is given up and the next tried. */
  static tcp(
    nodes: string[],
    scheme: string,
    credential: string | TokenFunction,
    timeoutMs: number | null = CONNECT_TIMEOUT_MS,
    retry: NativeRetry = {},
  ): ReconnectingNativeClient {
    return ReconnectingNativeClient.over(nodes, retry, credential, (host, port, secret) =>
      NativeClient.connectTcp(host, port, scheme, secret, timeoutMs),
    );
  }

  /** {@link tcp} over TLS ({@link NativeClient.connectTls}): `options` as there (a CA file, the server
   *  name), each node within `timeoutMs` for the connection, the TLS handshake and the native one. */
  static tls(
    nodes: string[],
    scheme: string,
    credential: string | TokenFunction,
    options: TlsOptions = {},
    timeoutMs: number | null = CONNECT_TIMEOUT_MS,
    retry: NativeRetry = {},
  ): ReconnectingNativeClient {
    // A CA file that cannot be read is said now, not as a node that is unavailable.
    const { caFile, ...rest } = options;
    if (rest.ca === undefined && caFile !== undefined) options = { ...rest, ca: readCaFile(caFile) };
    return ReconnectingNativeClient.over(nodes, retry, credential, (host, port, secret) =>
      NativeClient.connectTls(host, port, scheme, secret, options, timeoutMs),
    );
  }

  private static over(
    nodes: string[],
    retry: NativeRetry,
    credential: string | TokenFunction,
    connect: (host: string, port: number, credential: string) => Promise<NativeClient>,
  ): ReconnectingNativeClient {
    const tokens = typeof credential === "function" ? new TokenSource(credential) : undefined;
    if (nodes.length === 0) throw new RangeError("no nodes");
    let good = 0;
    const client = new ReconnectingNativeClient(async () => {
      let last: unknown;
      let final: unknown; // spec 2.1: stays the answer after one pass
      for (let k = 0; k < nodes.length; k++) {
        const i = (good + k) % nodes.length;
        const at = nodes[i].lastIndexOf(":");
        try {
          const secret = tokens ? await tokens.get() : (credential as string);
          const c = await connect(nodes[i].slice(0, at), Number(nodes[i].slice(at + 1)), secret);
          good = i;
          return c;
        } catch (e) {
          last = e;
          if (e instanceof OliviaDbError && !e.retryable) final = e;
        }
      }
      throw final ?? last;
    });
    client.retryForMs = retry.retryForMs ?? RETRY_FOR_MS;
    client.retries = retry.retries ?? 3;
    client.nodes = nodes.length;
    client.tokens = tokens;
    client.advance = () => (good = (good + 1) % nodes.length);
    return client;
  }

  /** Consecutive failed connects; 0 after a success. */
  private failures = 0;

  /** Whether {@link close} was called: a reconnecting client is otherwise never closed. */
  get closed(): boolean {
    return this.closedByClient;
  }

  /** The connection requests go through now, made when there is none or it has ended, and before the
   *  token of the current one ends. */
  async connection(): Promise<NativeClient> {
    if (this.closedByClient) throw connectionClosed("the client is closed");
    if (!this.tokens) return this.cur !== undefined && !this.cur.closed ? this.cur : this.open();
    // Asked before the connect, so that the function's own error reaches the caller as it is.
    const token = await this.tokens.get();
    if (this.cur !== undefined && !this.cur.closed && CREDENTIALS.get(this.cur) === token) return this.cur;
    try {
      return await this.open();
    } catch (e) {
      if (!(e instanceof AuthenticationError)) throw e;
      this.tokens.rejected(token);
      if ((await this.tokens.get()) === token) throw e;
      return this.open();
    }
  }

  /** The one connect at a time. */
  private open(): Promise<NativeClient> {
    this.connecting ??= this.backoff()
      .then(() => this.connector())
      .then((c) => {
        tell(this.onReconnect, { failures: this.failures });
        this.failures = 0;
        if (this.unreffed) c.unref();
        if (this.tracing.traceparent !== undefined || this.tracing.onRequest !== undefined) c.observe(this.tracing);
        for (const old of this.replaced) if (old.closed) this.replaced.delete(old);
        // Not closed here: the requests and streams on it go on until they end.
        if (this.cur !== undefined && !this.cur.closed) this.replaced.add(this.cur);
        this.cur = c;
        return c;
      })
      .catch((e: unknown) => {
        const err =
          e instanceof OliviaDbError
            ? e
            : new UnavailableError(
                503,
                {
                  type: "unavailable",
                  detail: `no connection: ${e instanceof Error ? e.message : String(e)}`,
                  retryable: true,
                },
                { cause: e },
              );
        tell(this.onReconnect, { failures: this.failures, error: err });
        this.failures++;
        throw err;
      })
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  /** The wait before a connect that follows failed ones: 50 ms, doubling, at most 1 s. */
  private async backoff(): Promise<void> {
    if (this.failures === 0) return;
    const ms = Math.min(1000, 50 * 2 ** Math.min(this.failures - 1, 6));
    await new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      // A caller is waiting for this connect: the wait keeps the process alive, as the request it
      // belongs to does, unless the client was unref()ed.
      if (this.unreffed) t.unref?.();
    });
  }

  private onReconnect: ReconnectHook | undefined;

  /** Told each time this client connects (again) or fails to (OliviaDB/oliviadb#111): the first
   *  connect, one after the connection ended, one that failed. */
  onReconnected(hook: ReconnectHook): this {
    this.onReconnect = this.onReconnect === undefined ? hook : [...[this.onReconnect].flat(), ...[hook].flat()];
    return this;
  }

  private tracing: { traceparent?: TraceparentSource; onRequest?: RequestHook } = {};

  /** Tracing hooks for every connection of this client, see {@link NativeClient.observe}. */
  observe(o: { traceparent?: TraceparentSource; onRequest?: RequestHook }): this {
    this.tracing = o;
    this.cur?.observe(o);
    return this;
  }

  private async call<T>(f: (c: NativeClient) => Promise<T>, keyed = false): Promise<T> {
    const deadline = Date.now() + this.retryForMs;
    const budget = this.retries * this.nodes;
    // A keyed write whose answer was lost: it goes again under its key (the server replays the
    // stored result when the first copy committed), and whatever then ends the retries without an
    // answer is an unknown outcome.
    let unknown: OutcomeUnknownError | undefined;
    let renewed = false; // a 401 was followed by another token once
    const stillUnknown = (first: OutcomeUnknownError, then: unknown): OutcomeUnknownError => {
      if (then instanceof OutcomeUnknownError) return then;
      const head = String(first.problem.detail);
      const tail = then instanceof OliviaDbError ? String(then.problem.detail) : String(then);
      if (tail === head) return first;
      const detail = `${head}; then ${tail}`;
      return new OutcomeUnknownError(
        504,
        { ...first.problem, type: "outcome-unknown", detail, retryable: false },
        { cause: first },
      );
    };
    for (let attempt = 1; ; attempt++) {
      let c: NativeClient | undefined;
      let last: OliviaDbError;
      try {
        c = await this.connection();
        return await f(c);
      } catch (e) {
        if (e instanceof AuthenticationError) {
          // The server did not run the request, and closes the connection: once more with another
          // token, if the function gives one.
          let again: boolean;
          try {
            again = c !== undefined && !renewed && (await this.reject(c));
          } catch (failed) {
            throw unknown ? stillUnknown(unknown, failed) : failed;
          }
          if (!again) throw unknown ? stillUnknown(unknown, e) : e;
          renewed = true;
          continue;
        }
        if (e instanceof OutcomeUnknownError && keyed && !this.closedByClient) {
          unknown ??= e;
          last = e;
        }
        // A connection that ended (ConnectionClosedError) takes a new one; a refusal is sent
        // again only where the server marked it retryable.
        else if (
          e instanceof UnavailableError &&
          (e.retryable || e instanceof ConnectionClosedError) &&
          !this.closedByClient
        )
          last = e;
        // A refusal says nothing about the first copy.
        else throw e instanceof UnavailableError ? (unknown ? stillUnknown(unknown, e) : e) : e;
      }
      if (attempt > budget && Date.now() >= deadline) throw unknown ? stillUnknown(unknown, last) : last;
      if (c !== undefined) {
        // Another node, if there is one; the requests in flight on this connection stay on it.
        if (this.cur === c) {
          this.cur = undefined;
          this.advance();
        }
        await new Promise<void>((r) => setTimeout(r, Math.min(1000, 50 * 2 ** Math.min(attempt - 1, 6))));
      }
    }
  }

  private streams = new WeakMap<ChangeStream, () => Promise<boolean>>();

  /** After the server ended `stream` with 401: whether the token function gives another token, so that
   *  the stream can be opened again from its position. */
  streamRefused(stream: ChangeStream): Promise<boolean> {
    return this.streams.get(stream)?.() ?? Promise.resolve(false);
  }

  /** After a 401 on `c`: whether the token function gives another token; `c` is then not used. */
  private async reject(c: NativeClient): Promise<boolean> {
    const refused = CREDENTIALS.get(c);
    if (!this.tokens || refused === undefined) return false;
    this.tokens.rejected(refused);
    if ((await this.tokens.get()) === refused) return false;
    if (this.cur === c) this.cur = undefined;
    return true;
  }

  /** Read a node or listing at `path`, reconnecting on retryable failures ({@link NativeClient.get}). */
  get(path: string, params: Record<string, string> = {}, o?: RequestOptions): Promise<Rows> {
    return this.call((c) => c.get(path, params, o));
  }
  /** Query secondary index `index`, reconnecting on retryable failures ({@link NativeClient.lookup}). */
  lookup(index: string, params: Record<string, string> = {}, o?: RequestOptions): Promise<Rows> {
    return this.call((c) => c.lookup(index, params, o));
  }
  /** Find nodes of `type` by indexed fields `by` and `key`, reconnecting on retryable failures ({@link NativeClient.find}). */
  find(type: string, by: string[], key: string[], params: Record<string, string> = {}): Promise<[number, Json]> {
    return this.call((c) => c.find(type, by, key, params));
  }
  /** Full-text search `aggregate`, reconnecting on retryable failures ({@link NativeClient.search}). */
  search(aggregate: string, body: Json, o?: RequestOptions): Promise<Rows> {
    return this.call((c) => c.search(aggregate, body, o));
  }
  /** Run a transaction over the native protocol; resends after a lost answer only when `body.idempotency_key` is set. */
  txn(body: Json, o?: RequestOptions): Promise<[number, Json]> {
    return this.call((c) => c.txn(body, o), body.idempotency_key !== undefined);
  }
  /** As `OliviaDbClient.outcome`. */
  outcome(txnId: string, o?: RequestOptions): Promise<Outcome> {
    return this.call((c) => c.outcome(txnId, o), true);
  }
  /** `count=true` read of a listing or (`lookup`) an index, as {@link NativeClient.count}; a read, sent again on a new connection. */
  count(lookup: boolean, path: string, params: Record<string, string>, o?: RequestOptions): Promise<[number, Json]> {
    return this.call((c) => c.count(lookup, path, params, o));
  }
  /** As {@link NativeClient.features}. */
  features(): Promise<readonly string[]> {
    return this.call((c) => c.features(), true);
  }
  /** As {@link NativeClient.catalog}. */
  catalog(o?: RequestOptions): Promise<[number, Json]> {
    return this.call((c) => c.catalog(o));
  }
  /** Batch-read up to 100 paths, reconnecting on retryable failures ({@link NativeClient.batchGet}). */
  batchGet(body: Json, o?: RequestOptions): Promise<[number, Json]> {
    return this.call((c) => c.batchGet(body, o));
  }

  /** Run a vector search on `index`, reconnecting on retryable failures ({@link NativeClient.vectorSearch}). */
  vectorSearch(index: string, body: Json, o?: RequestOptions): Promise<[number, Json]> {
    return this.call((c) => c.vectorSearch(index, body, o));
  }
  /** Send a single-node write over the native protocol; resends after a lost answer only when `key` is set. */
  write(
    method: string,
    path: string,
    body: Json,
    o?: RequestOptions,
    key?: string,
    txnId?: string,
  ): Promise<[number, Json]> {
    return this.call((c) => c.write(method, path, body, o, key, txnId), key !== undefined);
  }
  /** The change stream on one connection: it does not resume on another after a restart
   *  (`Db.watchStream` does). */
  async *changes(
    paths: string[],
    from: string,
    o: { signal?: AbortSignal; highWaterMark?: number; buffer?: number } = {},
  ): AsyncGenerator<Change> {
    yield* (await this.connection()).changes(paths, from, o);
  }
  /** {@link NativeClient.changesStarted} on the current connection, connecting first if needed. */
  async changesStarted(
    paths: string[],
    from: string,
    o: { signal?: AbortSignal; highWaterMark?: number; buffer?: number } = {},
  ): Promise<ChangeStream> {
    const c = await this.connection();
    const own = (st: ChangeStream, on: NativeClient): ChangeStream => {
      if (this.tokens) this.streams.set(st, () => this.reject(on));
      return st;
    };
    try {
      return own(await c.changesStarted(paths, from, o), c);
    } catch (e) {
      // The token ran out under the connection: opened once more with another one.
      if (!(e instanceof AuthenticationError) || !(await this.reject(c))) throw e;
      const next = await this.connection();
      return own(await next.changesStarted(paths, from, o), next);
    }
  }
  /** Return cached `[number, name, type]` tuples for writer layout `id`, or `undefined` if unknown. */
  layoutFields(id: string): ReadonlyArray<readonly [number, string, string]> | undefined {
    return this.cur?.layoutFields(id);
  }

  /** Closes the connection; later requests reject with {@link UnavailableError}. */
  close(): void {
    this.closedByClient = true;
    this.cur?.close();
    for (const c of this.replaced) c.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** `await using`: a clean close of the current connection, see {@link NativeClient}. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.closedByClient = true;
    const open = this.cur === undefined ? [...this.replaced] : [this.cur, ...this.replaced];
    await Promise.all(open.map(async (c) => c[Symbol.asyncDispose]()));
  }

  /** Lets the process end while the connection is open; see {@link NativeClient.unref}. */
  unref(): this {
    this.unreffed = true;
    this.cur?.unref();
    for (const c of this.replaced) c.unref();
    return this;
  }

  /** Keep the Node.js event loop alive while the connection is open (undoes {@link unref}). */
  ref(): this {
    this.unreffed = false;
    this.cur?.ref();
    for (const c of this.replaced) c.ref();
    return this;
  }
}

brandErrors({ NativeProtocolError });
