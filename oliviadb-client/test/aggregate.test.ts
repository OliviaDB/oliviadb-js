// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#114: `sum`, `min` and `max` of a listing send `aggregate=OP:FIELD` and combine
// the pages (core spec/native-protocol.md 4.7: the sum of the pages' sums, the least of their
// minimums). The answers are written out as the spec defines them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";
import { Db, Decimal, OrdField, Path, PlainDate, SumField, V, type CanList } from "../src/dsl.ts";

type Json = Record<string, unknown>;

function page(op: string, field: string, value: unknown, next: string | null, values = 1): Json {
  return { count: 2, scanned: 2, next, version: 9, aggregate: { op, field, value, values } };
}

function fixture(answers: Array<Json | number>) {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    urls.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
    const a = answers.shift()!;
    const status = typeof a === "number" ? a : 200;
    const body = typeof a === "number" ? { title: "refused by access profile", status } : a;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  return { db, urls };
}

const notes = { type: { type: "Note" }, path: Path.root("Note") } as unknown as CanList<{ amount: Decimal }>;
const amount = new SumField<{ amount: Decimal }, Decimal, Decimal>("amount", V.dec, "dec");
const qty = new SumField<{ amount: Decimal }, number, bigint>("qty", V.int, "int");
const booked = new OrdField<{ amount: Decimal }, PlainDate>("booked", V.date);

test("a decimal sum is exact over pages read at one version", async () => {
  const { db, urls } = fixture([
    page("sum", "amount", "0.10", "k2"),
    page("sum", "amount", "0.20", "k4"),
    page("sum", "amount", null, null, 0),
  ]);
  const total = await db.sum(notes, amount, { limit: 2 });
  assert.equal(total?.toString(), "0.30");
  const q = urls.map((u) => new URL(u).searchParams);
  assert.equal(q[0].get("aggregate"), "sum:amount");
  assert.deepEqual(
    q.map((p) => p.get("as_of")),
    [null, "9", "9"],
  );
  assert.deepEqual(
    q.map((p) => p.get("after")),
    [null, "k2", "k4"],
  );
});

test("a total beyond 64 bits is a bigint and an empty range is undefined", async () => {
  const { db } = fixture([page("sum", "qty", "9223372036854775807", "k"), page("sum", "qty", "1", null)]);
  assert.equal(await db.sum(notes, qty), 9223372036854775808n);
  const e = fixture([page("sum", "qty", null, null, 0)]);
  assert.equal(await e.db.sum(notes, qty), undefined);
});

test("min and max keep the field's own type and combine the pages", async () => {
  const lo = fixture([page("min", "booked", "2026-03-01", "k"), page("min", "booked", "2026-02-01", null)]);
  assert.equal((await lo.db.min(notes, booked))?.toString(), "2026-02-01");
  const hi = fixture([page("max", "booked", "2026-02-01", "k"), page("max", "booked", "2026-03-01", null)]);
  assert.equal((await hi.db.max(notes, booked))?.toString(), "2026-03-01");
});

test("text min and max across pages follow the server's UTF-8 byte order (U+E000 before U+10000)", async () => {
  const name = new OrdField<{ amount: Decimal }, string>("name", V.str);
  const bmp = "\uE000";
  const supplementary = "\u{10000}";
  const lo = fixture([page("min", "name", supplementary, "k"), page("min", "name", bmp, null)]);
  assert.equal(await lo.db.min(notes, name), bmp);
  const lo2 = fixture([page("min", "name", bmp, "k"), page("min", "name", supplementary, null)]);
  assert.equal(await lo2.db.min(notes, name), bmp);
  const hi = fixture([page("max", "name", bmp, "k"), page("max", "name", supplementary, null)]);
  assert.equal(await hi.db.max(notes, name), supplementary);
});

test("a next that does not advance is an error naming it, not an endless loop", async () => {
  const { db, urls } = fixture([
    page("sum", "qty", "1", "k"),
    page("sum", "qty", "1", "k"),
    page("sum", "qty", "1", "k"),
  ]);
  await assert.rejects(db.sum(notes, qty), /did not advance/);
  assert.equal(urls.length, 2);
});

test("a masked field is the server's 403 and the client does not hide it", async () => {
  const { db } = fixture([403]);
  await assert.rejects(db.sum(notes, amount), (e: unknown) => e instanceof OliviaDbError && e.status === 403);
});
