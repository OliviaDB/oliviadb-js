// SPDX-License-Identifier: Apache-2.0
/** Transaction handles (spec `native-protocol.md` 4.15, capability `txn.id`): one string a write can
 *  be asked about, `base64url(0x01 | 16 random bytes | route)` without padding. */

export const TXN_ID_CAPABILITY = "txn.id";
export const TXN_ID_HEADER = "OliviaDB-Txn-Id";

/** A fresh transaction handle, to store before the write is sent (the `txnId` option). `paths`: the
 *  typed paths (or path texts) the write is about, in the order of its operations; the first one with
 *  a literal type and key is the handle's route. */
export function newTxnId(...paths: (string | { readonly path: unknown })[]): string {
  const route = new TextEncoder().encode(txnRoute(paths));
  const raw = new Uint8Array(17 + route.length);
  raw[0] = 1;
  crypto.getRandomValues(raw.subarray(1, 17));
  raw.set(route, 17);
  let bin = "";
  for (const b of raw) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** `/TYPE/KEY` of the first path whose first two segments are written literally (not empty, no `+`,
 *  `$` or `*`) and give at most 2048 bytes; empty when there is none. */
export function txnRoute(paths: readonly (string | { readonly path: unknown })[]): string {
  for (const p of paths) {
    const parts = pathText(p).replace(/^\//, "").split("/").slice(0, 2);
    if (parts.length === 2 && parts.every((s) => s !== "" && !/[+$*]/.test(s))) {
      const route = `/${parts.join("/")}`;
      if (new TextEncoder().encode(route).length <= 2048) return route;
    }
  }
  return "";
}

function pathText(p: unknown): string {
  if (typeof p === "string") return p;
  const inner = (p as { path?: unknown; text?: unknown }).path ?? p;
  if (typeof inner === "string") return inner;
  const text = (inner as { text?: unknown }).text;
  return typeof text === "string" ? text : "";
}

/** The paths of a transaction's operations, in request order. */
export function opPaths(body: { ops?: unknown }): string[] {
  return Array.isArray(body.ops)
    ? body.ops.map((o: { path?: unknown }) => (typeof o?.path === "string" ? o.path : ""))
    : [];
}
