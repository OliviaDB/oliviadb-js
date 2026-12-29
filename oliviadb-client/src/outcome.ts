// SPDX-License-Identifier: Apache-2.0
// What happened to a node (`sdk-dsl.md` 3.10): one set of words in a write's result and in a
// change record.

/** Open: a newer server's value keeps its text. */
export type Outcome = "inserted" | "updated" | "deleted" | "checked" | "read" | "moved" | "copied" | (string & {});

const OUTCOMES = new Map<string, Outcome>([
  ["insert", "inserted"],
  ["update", "updated"],
  ["replace", "updated"],
  ["delete", "deleted"],
  ["check", "checked"],
  ["unchanged", "checked"],
  ["read", "read"],
  ["move", "moved"],
  ["copy", "copied"],
]);

/** The outcome a result's or a change record's `op` names. */
export function outcomeOf(op: string): Outcome {
  return OUTCOMES.get(op) ?? op;
}

/** What the value of a committed write throws when it cannot be read: the decode error's type, with a
 *  text that says the write is done. */
export function committedUnreadable(error: unknown, version: bigint | { toString(): string } | undefined): Error {
  const at = version === undefined ? "" : ` at version ${version.toString()}`;
  const said = error instanceof Error ? error.message : String(error);
  const text = `the change is committed${at} and must not be repeated; its returned value cannot be read: ${said}`;
  const Kind = (error instanceof Error ? error.constructor : Error) as new (message: string) => Error;
  let told: Error | undefined;
  try {
    told = new Kind(text);
  } catch {
    // a class that is not made from a message
  }
  if (told?.message !== text) told = new Error(text);
  told.cause = error;
  return told;
}
