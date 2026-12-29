// SPDX-License-Identifier: Apache-2.0
// A result and a change record give the node's typed key (`sdk-dsl.md` 3.10): no code parses a path. The paths
// are in the request form of the network API (`Customer/C1/Account/A1`), percent-encoded, a twin as `~ordinal`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { changeOf } from "../src/dsl.ts";
import { Txn2, Written2 } from "../src/v2.ts";

const AccountKey = {
  tpath: "Customer/Account",
  names: ["no"],
  fromWire: (key: unknown) => ({ no: (key as { no: string }).no }),
};
const NoteKey = {
  tpath: "Customer/Note",
  names: [] as string[],
  fromWire: (key: unknown) => ({ ordinal: (key as { "~"?: string })["~"] }),
};

test("a result gives the typed key of its node", () => {
  const w = new Written2({
    version: "7",
    results: [
      { op: "insert", path: "Customer/C%2F1/Account/A%2C1" },
      { op: "insert", path: "Customer/C1/Note/~80ff" },
      { op: "unchanged" },
    ],
  });
  assert.deepEqual(w.nodeKey(0, AccountKey), { no: "A,1" });
  assert.deepEqual(w.nodeKey(1, NoteKey), { ordinal: "80ff" });
  assert.throws(() => w.nodeKey(0, NoteKey), /Customer\/Note/);
  assert.throws(() => w.nodeKey(2, AccountKey), /no path/);
  assert.throws(() => w.nodeKey(3, AccountKey), /no result/);
});

test("a change record gives the typed key", () => {
  const read = { fromWire: (n: unknown) => n };
  const c = changeOf(
    { op: "replace", type: "Account", path: "Customer/C1/Account/A2", version: "7", position: "p", key: "k" },
    { Account: ["Account", read] },
  );
  assert.deepEqual(c.nodeKey(AccountKey), { no: "A2" });
});

test("lastStep is the place of the step just made", () => {
  const t = new Txn2();
  assert.throws(() => t.lastStep(), /no step/);
  t.unchangedSince([{ tpath: "Customer", wire: { id: "C1" }, names: ["id"] }], "7" as never);
  assert.equal(t.lastStep(), 0);
});
