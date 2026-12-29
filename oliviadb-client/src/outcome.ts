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
