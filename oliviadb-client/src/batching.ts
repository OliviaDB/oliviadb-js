// SPDX-License-Identifier: Apache-2.0
import { ForbiddenError, OliviaDbError } from "./index.ts";

/** The aggregate record a path belongs to: its first two levels (`Customer/C1`). */
function rootOf(path: string): string {
  return path.replace(/^\//, "").split("/").slice(0, 2).join("/");
}

/** The ranges `[start, end)` of `paths` that go into one transaction: runs of at most `size`
 *  consecutive operations on the same aggregate record. The order of the operations is kept. */
export function rootRuns(paths: readonly string[], size: number): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  for (let i = 1; i <= paths.length; i++) {
    if (i === paths.length || i - start >= size || rootOf(paths[i]) !== rootOf(paths[start])) {
      out.push([start, i]);
      start = i;
    }
  }
  return paths.length === 0 ? [] : out;
}

/** What became of the operations `[start, end)`: sent as one transaction (`error` set when it failed),
 *  or not sent. */
export interface BatchResult {
  start: number;
  end: number;
  sent: boolean;
  error?: unknown;
}

/**
 * Sends the operations `a` to `b` as one transaction (`send(a, b)`). The default profile's
 * `txn scope aggregate` refuses a transaction that writes two aggregate records (403, nothing
 * applied; OliviaDB/oliviadb#269): the operations then go as one transaction for each run of the
 * same root, and `byRoot.value` is set so that later batches are cut that way at once. A transaction
 * above the profile's bound (413 `txn-too-large`, nothing applied; OliviaDB/oliviadb#269) is sent
 * again in halves, down to one operation, which then fails. Gives the
 * result of every transaction, in order; after a failure the rest is not sent when `stopAtFailure`.
 */
export async function sendBatch(
  paths: readonly string[],
  a: number,
  b: number,
  send: (start: number, end: number) => Promise<unknown>,
  byRoot: { value: boolean },
  stopAtFailure: boolean,
): Promise<BatchResult[]> {
  const out: BatchResult[] = [];
  const todo: [number, number][] = (
    byRoot.value ? rootRuns(paths.slice(a, b), b - a) : [[0, b - a] as [number, number]]
  ).map(([x, y]) => [a + x, a + y]);
  let failed = false;
  for (let i = 0; i < todo.length;) {
    const [s, e] = todo[i];
    if (failed && stopAtFailure) {
      out.push({ start: s, end: e, sent: false });
      i++;
      continue;
    }
    try {
      await send(s, e);
      out.push({ start: s, end: e, sent: true });
    } catch (error) {
      const parts = error instanceof ForbiddenError ? rootRuns(paths.slice(s, e), e - s) : [];
      if (parts.length > 1) {
        byRoot.value = true;
        todo.splice(i, 1, ...parts.map(([x, y]): [number, number] => [s + x, s + y]));
        continue;
      }
      if (
        e - s > 1 &&
        error instanceof OliviaDbError &&
        error.status === 413 &&
        /(txn|body)-too-large$/.test(error.type)
      ) {
        const mid = s + Math.ceil((e - s) / 2);
        todo.splice(i, 1, [s, mid], [mid, e]);
        continue;
      }
      out.push({ start: s, end: e, sent: true, error });
      failed = true;
    }
    i++;
  }
  return out;
}

/** The most bytes of operations one transaction of a keyed `insertMany` holds (spec sdk-dsl.md 3.9). */
export const LOAD_BYTES = 1048576;

const UTF8 = new TextEncoder();

/**
 * The transactions of a keyed load, cut by what the client knows before it sends: another root, more than
 * `chunk` rows, more than `LOAD_BYTES` of compact JSON. A repeat cuts at the same places.
 */
export function cutKeyed(ops: readonly Record<string, unknown>[], chunk: number): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  let size = 0;
  let root = "";
  for (const [i, op] of ops.entries()) {
    const path = String(op.path);
    // A root whose key the server assigns is a record of its own.
    const here = path.split("/")[1] === "+" ? `+${i}` : rootOf(path);
    const n = UTF8.encode(JSON.stringify(op, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).length;
    if (i > start && (here !== root || i - start >= chunk || size + n > LOAD_BYTES)) {
      out.push([start, i]);
      start = i;
      size = 0;
    }
    size += n;
    root = here;
  }
  if (ops.length > 0) out.push([start, ops.length]);
  return out;
}
