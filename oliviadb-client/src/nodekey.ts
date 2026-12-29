// SPDX-License-Identifier: Apache-2.0
// Key text and node keys read back from a path: used by both the version 2 types and the change records.
import { DecodeError } from "./dsl.ts";

/** A generated key class of API 2, as far as reading a key back needs it. */
export interface KeyClass<K> {
  /** The node type's path (`Customer/Account`). */
  readonly tpath: string;
  /** The wire names of its key parts, in order. */
  readonly names: readonly string[];
  fromWire(key: unknown): K;
}

/** `key` read from a node's `path`, whose types must be the class's (`sdk-dsl.md` 3.10). */
export function nodeKeyOf<K>(key: KeyClass<K>, path: string | undefined): K {
  if (!path) throw new DecodeError("the record has no path, so no key");
  const segments = path.split("/");
  const types = segments.filter((_, i) => i % 2 === 0).join("/");
  if (segments.length % 2 !== 0 || types !== key.tpath)
    throw new DecodeError(`the path ${JSON.stringify(path)} is not of a ${key.tpath} node`);
  return key.fromWire(keyOfPath(key, path));
}

/** The key object of the node an answer's `path` names (the last level's parts in the order of the key's `names`;
 *  `~ordinal` of a twin): an auto-key insert learns its key this way. */
export function keyOfPath(
  key: { readonly names?: readonly string[]; readonly wire?: object },
  path: string,
): Record<string, unknown> {
  const names = key.names ?? Object.keys(key.wire ?? {}).filter((n) => n !== "~");
  const last = path.slice(path.lastIndexOf("/") + 1);
  const tilde = last.indexOf("~");
  const parts = (tilde < 0 ? last : last.slice(0, tilde)).split(",");
  const values = names.length === 0 && parts.join("") === "" ? [] : parts.map(decodeKeyPart);
  if (values.length !== names.length)
    throw new DecodeError(
      `the answer's path ${JSON.stringify(path)} has ${values.length} key parts, ${names.length} expected`,
    );
  const out: Record<string, unknown> = {};
  names.forEach((n, i) => (out[n] = values[i]));
  if (tilde >= 0) out["~"] = decodeKeyPart(last.slice(tilde + 1));
  return out;
}

// ---- key text (4.2) ----

/**
 * The characters the server leaves as they are in the keys of its paths and references: the RFC 3986
 * unreserved ones except `~`, the reserved marker of ordered addressing, and `:`.
 */
const UNRESERVED = /[A-Za-z0-9\-._:]/;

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
      // "%3A": what clients before 0.7.1 wrote for a colon.
      if (/[a-f]/.test(hex) || (v < 128 && v !== 58 && UNRESERVED.test(String.fromCharCode(v)))) {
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
