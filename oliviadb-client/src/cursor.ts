// SPDX-License-Identifier: Apache-2.0
// The text of a page cursor: `ol1.<base64url of [state, next]>.<checksum>`. The checksum is of the listing's
// identity and of the text before it, so a cursor of another listing, and a cut or changed text, is none. It is a
// guard against mistakes, not a signature. The other clients write the same form.

const MARK = "ol1.";

/** @internal */
export const NOT_A_CURSOR =
  "this text is not a cursor of this listing: it is of another listing, index, bounds, order or condition, " +
  "or it was changed";

/** What a cursor is bound to. */
export type ListingIdentity = readonly (string | null)[];

/** FNV-1a, 64 bits: one changed byte always changes it. */
function checksum(listing: ListingIdentity, body: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(`${JSON.stringify(listing)}\n${body}`))
    h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0");
}

/** @internal the text of the cursor of `listing`, behind `next` of the state `state` (or ""). */
export function writeCursor(listing: ListingIdentity, state: string, next: string): string {
  const raw = new TextEncoder().encode(JSON.stringify([state, next]));
  const text = btoa(Array.from(raw, (b) => String.fromCharCode(b)).join(""));
  const body = MARK + text.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${body}.${checksum(listing, body)}`;
}

/** @internal `[state, next]`, or undefined when the text is not a cursor of `listing`. */
export function readCursor(listing: ListingIdentity, text: string): [string, string] | undefined {
  const dot = text.lastIndexOf(".");
  const body = text.slice(0, dot);
  if (dot < 0 || !body.startsWith(MARK) || text.slice(dot + 1) !== checksum(listing, body)) return undefined;
  try {
    const bytes = atob(body.slice(MARK.length).replaceAll("-", "+").replaceAll("_", "/"));
    const v: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0))));
    if (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "string")) return v as [string, string];
  } catch {
    // Not the text of a cursor.
  }
  return undefined;
}
