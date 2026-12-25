// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#561, #321, #322, #325: conditions, `if_version` and `returning` on an update or delete, the
// idempotency key of a transaction, and `asOf` by time. The request shapes are those of spec native-protocol.md
// 4.11 (`where`, `after` as lists of {name, cond}, `if_version`, `scope`, `returning`, `idempotency_key`) and
// 4.10 (`as_of` as an RFC 3339 time).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, V, type CanUpdate, type CanGet, type PatchOf } from "../src/dsl.ts";
import { noTxnIds } from "./no-txn-ids.ts";

const account = {
  type: "Account",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: {
    status: { name: "status", conv: V.str, required: true },
    balance: { name: "balance", conv: V.int, required: true },
  },
  writable: ["status", "balance"],
  children: {},
  decl: {
    status: { name: "status", conv: V.str, required: true },
    balance: { name: "balance", conv: V.int, required: true },
  },
} as never;
const path = Path.root("Account").key("A1");
const upd = { type: account, path } as unknown as CanUpdate<unknown, PatchOf<{ balance: number }, { balance: number }>>;

function fixture(answer: unknown = { version: 5, replayed: false, results: [{ op: "update", path: "Account/A1" }] }) {
  const sent: { url: string; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    db: new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch: noTxnIds(fetch), retries: 0 })),
    sent,
  };
}

test("an update states its conditions, version guard and returning", async () => {
  const { db, sent } = fixture();
  const w = await db.txn(
    (t) => {
      t.update(upd, { set: {}, add: { balance: 5 } } as never, {
        where: [{ name: "open", cond: { status: "open" } }],
        after: { balance: { ge: 0 } },
        ifVersion: 9n,
        scope: "aggregate",
        returning: ["balance"],
      });
    },
    { idempotencyKey: "post:r1" },
  );
  const body = sent[0].body as { ops: Record<string, unknown>[]; idempotency_key: string };
  assert.equal(body.idempotency_key, "post:r1");
  const op = body.ops[0];
  assert.deepEqual(op.where, [{ name: "open", cond: { status: "open" } }]);
  assert.deepEqual(op.after, [{ cond: { balance: { ge: 0 } } }]);
  assert.equal(op.if_version, "9");
  assert.equal(op.scope, "aggregate");
  assert.deepEqual(op.returning, ["balance"]);
  assert.equal(w.replayed, false);
});

test("a delete takes where and ifVersion, and a key of the wrong size is refused before sending", async () => {
  const { db, sent } = fixture();
  await db.txn((t) => {
    t.delete(upd as never, { where: { status: "closed" }, ifVersion: 3n });
  });
  const op = (sent[0].body as { ops: Record<string, unknown>[] }).ops[0];
  assert.deepEqual(op, { op: "delete", path: "Account/A1", where: [{ cond: { status: "closed" } }], if_version: "3" });
  await assert.rejects(
    db.txn(() => {}, { idempotencyKey: "" }),
    /1 to 255/,
  );
  assert.equal(sent.length, 1);
});

test("a read as of a Date sends the time", async () => {
  const { db, sent } = fixture();
  const g = { type: account, path } as unknown as CanGet<unknown>;
  await db.get(g, { asOf: new Date("2026-12-18T12:00:00Z") }).catch(() => undefined);
  assert.ok(
    sent[0].url.includes("as_of=2026-12-18T12%3A00%3A00.000Z") ||
      sent[0].url.includes("as_of=2026-12-18T12:00:00.000Z"),
    sent[0].url,
  );
});

test("an update with returning gives a handle that reads the typed model after the commit", async () => {
  const { db, sent } = fixture({
    version: 5,
    results: [{ op: "update", path: "Account/A1", values: { balance: 7, status: "open" } }],
  });
  let h: { in(w: never): unknown } | undefined;
  const w = await db.txn((t) => {
    h = t.update(upd, { set: {}, add: { balance: 5 } } as never, { returning: true });
  });
  assert.equal((sent[0].body as { ops: { returning?: unknown }[] }).ops[0].returning, true);
  const a = h!.in(w as never) as { id: string; balance: number; status: string };
  assert.deepEqual([a.id, a.balance, a.status], ["A1", 7, "open"]);
});
