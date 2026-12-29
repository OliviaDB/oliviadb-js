// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#107: an operation added to a transaction after it was sent would be pushed
// into an array nobody reads, and the transaction would commit without it. It must be an error.
// Expected values follow from the contract: `Db.txn` sends `{ops}` once as POST /v1/txn
// (docs/network-api.md, "Writes"), so a request is counted by its method and path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, TxnClosedError, V, type Txn } from "../src/dsl.ts";
import { Db2, Txn2, Version } from "../src/v2.ts";

const shelf = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: { label: { name: "label", conv: V.str, required: true } },
  writable: ["label"],
  children: {},
  decl: { label: { name: "label", conv: V.str, required: true } },
} as never;

function fixture() {
  const sent: { url: string; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const node = {
      path: "Shelf/a",
      version: 7,
      type: "Shelf",
      layout: "sha256:00",
      key: { id: "a" },
      fields: { label: "x" },
    };
    const body = u.endsWith("/v1/txn") ? { version: 8, results: [] } : node;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const coll = { type: shelf, path: Path.root("Shelf") } as never;
  const node = { type: shelf, path: Path.root("Shelf").key("a") } as never;
  return { db, sent, coll, node, txns: () => sent.filter((s) => s.url.endsWith("/v1/txn")) };
}

test("an operation added after the transaction was sent is an error", async () => {
  const { db, txns, coll } = fixture();
  let kept: Txn | undefined;
  await db.txn((t) => {
    kept = t;
    t.insert(coll, { id: "b", label: "y" });
  });
  assert.equal(txns().length, 1);
  assert.throws(() => kept!.insert(coll, { id: "c", label: "z" }), TxnClosedError);
  assert.throws(() => kept!.delete({ type: shelf, path: Path.root("Shelf").key("a") } as never), TxnClosedError);
  assert.throws(() => kept!.unchangedSince({ type: shelf, path: Path.root("Shelf").key("a") }, 1n), TxnClosedError);
  assert.equal(txns().length, 1, "nothing is sent for the late operations");
});

test("an updateChecked nobody awaited stops the transaction before it is sent", async () => {
  const { db, txns, node } = fixture();
  let late: Promise<void> = Promise.resolve();
  await assert.rejects(
    db.txn((t) => {
      late = t.updateChecked(node, (m) => ({ ...(m as object), label: "new" })); // not awaited
    }),
    (e: unknown) => e instanceof TxnClosedError && /await/.test(e.message),
  );
  assert.equal(txns().length, 0, "an incomplete transaction is not sent");
  await assert.rejects(late, TxnClosedError); // and its writes are refused when they come
});

test("an awaited updateChecked still works", async () => {
  const { db, txns, node } = fixture();
  await db.txn(async (t) => {
    await t.updateChecked(node, (m) => ({ ...(m as object), label: "new" }));
  });
  assert.equal(txns().length, 1);
});

const insert2 = (d: { label: string }) => ({ label: d.label });
const key2 = [{ tpath: "Shelf", wire: { id: "b" }, names: ["id"] }] as never;

test("API 2: an operation added after the transaction was sent, or after its run ended, is an error", async () => {
  const { sent, txns } = fixture();
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const body = { version: "8", results: [{ op: "inserted", path: "Shelf/b" }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = new Db2(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const late = (t: Txn2) => {
    assert.throws(() => t.insert({ label: "z" }, insert2, key2), TxnClosedError);
    assert.throws(() => t.delete(key2), TxnClosedError);
    assert.throws(() => t.unchangedSince(key2, Version.parse("1")), TxnClosedError);
  };
  let kept: Txn2 | undefined;
  await db.runTxn((t) => {
    kept = t;
    t.insert({ label: "y" }, insert2, key2);
  });
  late(kept!);
  await db.transaction((t) => {
    kept = t;
    t.insert({ label: "y" }, insert2, key2);
  });
  late(kept!);
  await assert.rejects(
    db.runTxn((t) => {
      kept = t;
      throw new Error("no");
    }),
    /no/,
  );
  late(kept!);
  const own = new Txn2(db, 1);
  own.insert({ label: "y" }, insert2, key2);
  await db.send(own);
  late(own);
  assert.equal(txns().length, 3, "nothing is sent for the late operations");
});
