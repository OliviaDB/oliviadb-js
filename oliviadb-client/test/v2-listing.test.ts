// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#353 (spec sdk-dsl.md 3.2): the listings of the version 2 handle. The listing function has the
// shape of what `oliviadb codegen --api 2 --lang ts` writes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Cursor, Db2, Listing, keyBound, type Page } from "../src/v2.ts";

interface AccountKey {
  number: string;
}
const Account = { fromWire: (n: unknown) => (n as { key: AccountKey }).key.number };

function accounts(stateAllowed: boolean, customer = "C1"): Listing<string, AccountKey, never> {
  return Listing.nodes(
    `Customer/${customer}/Account`,
    Account,
    (b: AccountKey) => keyBound({ number: b.number }, ["number"]),
    undefined,
    stateAllowed,
  );
}

function db(...answers: Array<[string[], string | null, number]>): { db: Db2; asked: string[] } {
  const asked: string[] = [];
  const transport = {
    request: async (_method: string, path: string) => {
      asked.push(path);
      const [numbers, next, version] = answers.shift()!;
      return { nodes: numbers.map((number) => ({ key: { number }, fields: {} })), next, version };
    },
    requestRead: async () => ({}),
  };
  return { db: new Db2(transport as never), asked };
}

test("the pages after the first are read at its version", async () => {
  const f = db([["A1"], "A1", 9], [["A2"], null, 9]);
  const listing = accounts(true).from({ number: "A0" }).to({ number: "A,9" }).limit(1).descending();
  const first = await f.db.list(listing);
  assert.deepEqual(first.items, ["A1"]);
  assert.ok(first.hasMore && first.oneState);
  const second = (await f.db.next(first)) as Page<string>;
  assert.ok(!second.hasMore);
  assert.equal(await f.db.next(second), undefined);
  const base = "/v1/aggregates/Customer/C1/Account?from=A0&to=A%252C9";
  assert.deepEqual(f.asked, [`${base}&limit=1&order=desc`, `${base}&after=A1&limit=1&order=desc&as_of=9`]);
});

test("all reads to the end over empty pages", async () => {
  const f = db([["A1"], "A1", 9], [[], "A5", 9], [["A7"], null, 9]);
  const all: string[] = [];
  for await (const a of f.db.all(accounts(true))) all.push(a);
  assert.deepEqual(all, ["A1", "A7"]);
});

test("without as_of the page and the iteration say that the state changed", async () => {
  const f = db([["A1"], "A1", 9], [["A2"], null, 11]);
  const first = await f.db.list(accounts(false));
  assert.ok(first.oneState);
  assert.ok(!(await f.db.next(first))!.oneState);
  assert.equal(f.asked[1], "/v1/aggregates/Customer/C1/Account?after=A1");
  const walk = db([["A1"], "A1", 9], [["A2"], null, 11]).db.all(accounts(false));
  for await (const a of walk) assert.ok(a);
  assert.ok(!walk.oneState);
});

test("a required snapshot pins and keeps the server's refusal", async () => {
  const f = db([["A1"], "A1", 9], [["A2"], null, 9]);
  for await (const a of f.db.all(accounts(false).snapshot("required"))) assert.ok(a);
  assert.equal(f.asked[1], "/v1/aggregates/Customer/C1/Account?after=A1&as_of=9");
});

test("a cursor is of one listing and order and carries the state", async () => {
  const f = db([["A1"], "A1", 9], [["A2"], null, 9]);
  const cursor = (await f.db.list(accounts(true))).cursor as Cursor;
  for (const wrong of [
    accounts(true, "C2").after(cursor),
    accounts(true).descending().after(cursor),
    accounts(true).after(new Cursor("zz")),
    accounts(true).after(new Cursor(cursor.toString().slice(0, -1))),
    accounts(true).after(new Cursor(cursor.toString() + "0")),
    accounts(true).after(new Cursor("")),
  ])
    await assert.rejects(async () => f.db.list(wrong), /cursor/);
  assert.equal(f.asked.length, 1);
  await f.db.list(accounts(true).after(new Cursor(cursor.toString())));
  assert.equal(f.asked[1], "/v1/aggregates/Customer/C1/Account?after=A1&as_of=9");
});

test("the text of a cursor", async () => {
  const f = db([["A1"], "A1", 9]);
  assert.equal((await f.db.list(accounts(true))).cursor?.toString(), "ol1.WyI5IiwiQTEiXQ.829b4aa3bb3610d4");
});

test("a cursor of 0.7.0 goes on", async () => {
  // What 0.7.0 gave out: the hex of ["listing","order","state","next"].
  const older = Buffer.from('["Customer/C1/Account","asc","9","A1"]').toString("hex");
  const f = db([["A2"], null, 9]);
  await f.db.list(accounts(true).after(new Cursor(older)));
  assert.equal(f.asked[0], "/v1/aggregates/Customer/C1/Account?after=A1&as_of=9");
});

test("a bound names the leading parts of a key", () => {
  assert.equal(keyBound({ seq: 2, at: "a b" }, ["seq", "at"]), "2,a%20b");
  assert.equal(keyBound({ seq: 2 }, ["seq", "at"]), "2");
  assert.throws(() => keyBound({ at: "x" }, ["seq", "at"]));
});
