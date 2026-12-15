// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#114: `sum`, `min` and `max` of a listing send `aggregate=OP:FIELD` and combine
// the pages (core spec/native-protocol.md 4.7: the sum of the pages' sums, the least of their
// minimums). The answers are written out as the spec defines them.
import { test } from "node:test";
import assert from "node:assert/strict";
import v8 from "node:v8";
import vm from "node:vm";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";
import { Db, Decimal, OrdField, Path, PlainDate, SumField, V, type CanList } from "../src/dsl.ts";

v8.setFlagsFromString("--expose-gc");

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

// OliviaDB/oliviadb#233: the pages are folded as they arrive. The pages are made one by one; after a
// collection the heap must not have grown with the pages the client has read.
function streaming(pages: number, value: (i: number) => unknown, o: { failAt?: number; stuck?: boolean } = {}) {
  const gc = vm.runInNewContext("gc") as () => void;
  const samples: number[] = [];
  let i = 0;
  const fetch: typeof globalThis.fetch = async () => {
    const n = i++;
    if (n === o.failAt) return new Response(JSON.stringify({ title: "boom", status: 500 }), { status: 500 });
    if (n % 2000 === 0) {
      await new Promise((r) => setImmediate(r));
      gc();
      samples.push(process.memoryUsage().heapUsed);
    }
    const next = o.stuck ? "same" : n + 1 < pages ? `k${n + 1}` : null;
    return new Response(JSON.stringify(page("x", "f", value(n), next)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  return { db, samples, sent: () => i };
}
const flat = (s: number[]) => {
  assert.ok(s.length >= 10, "samples");
  const growth = s[s.length - 1] - s[1];
  assert.ok(growth < 4_000_000, `the heap grew by ${growth} bytes over the pages`);
};
const big = (i: number) => `${i % 10}${"x".repeat(2000)}`;

test("a many-page sum keeps no page value", async () => {
  const s = streaming(30000, (i) => (i % 7 === 0 ? null : "0".repeat(1500) + String(i)));
  let want = 0n;
  for (let i = 0; i < 30000; i++) if (i % 7 !== 0) want += BigInt(i);
  assert.equal(await s.db.sum(notes, qty), want);
  assert.equal(s.sent(), 30000);
  flat(s.samples);
});

test("a many-page text min and max keep no page value and follow UTF-8 byte order", async () => {
  const name = new OrdField<{ amount: Decimal }, string>("name", V.str);
  const lo = streaming(30000, big);
  assert.equal(await lo.db.min(notes, name), big(0));
  flat(lo.samples);
  const hi = streaming(30000, big);
  assert.equal(await hi.db.max(notes, name), big(9));
  flat(hi.samples);
  const order = streaming(2, (i) => (i === 0 ? "\u{10000}" : ""));
  assert.equal(await order.db.min(notes, name), "");
});

test("a failed read in the middle, a wrong-typed page and a stuck next are the same errors", async () => {
  const mid = streaming(10, (i) => String(i), { failAt: 5 });
  await assert.rejects(mid.db.sum(notes, qty), (e: unknown) => e instanceof OliviaDbError && e.status === 500);
  // a wrong value on page 1 is reported after the last page: a later failed read wins
  const bad = (i: number) => (i === 1 ? "x" : "1");
  await assert.rejects(streaming(3, bad).db.sum(notes, qty), /no integer/);
  await assert.rejects(
    streaming(3, bad, { failAt: 2 }).db.sum(notes, qty),
    (e: unknown) => e instanceof OliviaDbError && e.status === 500,
  );
  const stuck = streaming(10, () => "1", { stuck: true });
  await assert.rejects(stuck.db.max(notes, qty), /did not advance/);
  assert.equal(stuck.sent(), 2);
});
