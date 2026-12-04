// SPDX-License-Identifier: Apache-2.0
/**
 * Removes every trailing `ch` from `s` in one pass from the end (linear in the length).
 * Replaces `s.replace(/x+$/, "")`: a regular expression anchored only at the end is tried at
 * every start position, which is quadratic on a long run of `ch` that is not at the end (a
 * base URL or a server's `primary` of many slashes followed by another character).
 */
export function trimEndChar(s: string, ch: string): string {
  const c = ch.charCodeAt(0);
  let e = s.length;
  while (e > 0 && s.charCodeAt(e - 1) === c) e--;
  return e === s.length ? s : s.slice(0, e);
}
