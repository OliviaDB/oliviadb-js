// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#343, #351, #352. Expected values follow from the contract: a path is
// `Type/key/Type/key` (spec/path-keys.md), `POST /v1/txn` is sent once per run of the function
// (docs/network-api.md, "Writes"), and a twin's `@n` is its position when the request arrives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";
import { CollPath, Db, NodePath, Path, RequestRefusedError, V } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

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

function fixture(status = 200) {
  const sent: { method: string; url: string }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ method: init?.method ?? "GET", url: u });
    const body =
      status === 200
        ? { version: 8, results: [] }
        : { type: "https://olivia-db.com/problems/precondition-failed", title: "precondition failed", status };
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": status === 200 ? "application/json" : "application/problem+json" },
    });
  };
  const db = new Db(
    new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 }),
  );
  return { db, sent };
}

test("a typed path must name its type (#343)", () => {
  new NodePath(Path.fromText("Shelf/a"), shelf);
  new NodePath(Path.fromText("Shelf/a%20b"), shelf);
  new CollPath(Path.fromText("Shelf"), shelf);
  for (const bad of ["Posting/ACC-9,1", "Shelf/a/Book/1", "Shelf", "Shelf/a/Book", ""])
    assert.throws(() => new NodePath(Path.fromText(bad), shelf), RequestRefusedError, bad);
  for (const bad of ["Shelf/a", "Posting", "Shelf/a/Book"])
    assert.throws(() => new CollPath(Path.fromText(bad), shelf), RequestRefusedError, bad);
});

test("a write cannot address a twin by position (#352)", async () => {
  const { db, sent } = fixture();
  const byPos = { type: shelf, path: Path.fromText("Shelf/a@0") } as never;
  await assert.rejects(db.delete(byPos), RequestRefusedError);
  await assert.rejects(db.update(byPos, {}), RequestRefusedError);
  await assert.rejects(
    db.txn((t) => t.delete(byPos)),
    RequestRefusedError,
  );
  assert.equal(sent.length, 0, "nothing was sent");
  await db.delete({ type: shelf, path: Path.fromText("Shelf/a~0001") } as never);
  assert.equal(sent.length, 1);
});

test("retries are configuration and the attempt is exposed (#351)", async () => {
  const { db, sent } = fixture(412);
  const seen: number[] = [];
  await assert.rejects(
    db.txn(
      (t) => {
        seen.push(t.attempt);
        // the run did not read this version, so it is not run again (#351; test/txn-reads.test.ts
        // has the runs after a refused read)
        t.unchangedSince({ type: shelf, path: Path.root("Shelf").key("a") }, BigInt(t.attempt));
      },
      { retries: 1 },
    ),
    OliviaDbError,
  );
  assert.deepEqual(seen, [1]);
  assert.equal(sent.length, 1);
  await assert.rejects(
    db.txn(() => {}, { retries: -1 }),
    RangeError,
  );
});
