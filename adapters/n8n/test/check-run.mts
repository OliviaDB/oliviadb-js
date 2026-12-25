// SPDX-License-Identifier: Apache-2.0
// The output of `n8n execute --rawOutput`: every node ran, the search found the document and the
// recall found the episode.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const raw = readFileSync(process.argv[2], "utf8");
const run = JSON.parse(raw.slice(raw.indexOf("{")));
const data = run.data.resultData;
assert.equal(data.error, undefined, JSON.stringify(data.error));
const output = (node: string): any[] => data.runData[node][0].data.main[0].map((i: any) => i.json);
assert.deepEqual(output("Search")[0].value, { note: "no peanuts" });
assert.match(output("Recall")[0].text, /allergic to peanuts/);
// The second execution sent the same step ID: the episode is there once.
assert.equal(output("Remember")[0].replayed, true);
console.log("n8n: ok");
