// SPDX-License-Identifier: Apache-2.0
// Against a real oliviadb-server named by OLIVIADB_SERVER_URL, OLIVIADB_API_KEY, OLIVIADB_ADMIN_KEY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, OliviaDbError, u64 } from "../src/index.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";

test("remember, recall, expand, path", { skip }, async () => {
  const oliviadb = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  await oliviadb.remember({
    thread: "ts",
    text: "Ann works at Acme.",
    step_id: "ts-1",
    entities: ["Ann"],
    facts: [{ entity: "Ann", attr: "employer", value: "Acme" }],
  });
  const r = await oliviadb.recall({ query: "Where does Ann work?", budget: 300 });
  assert.match(r.text, /Acme/);
  const e = await oliviadb.expand(r.pack, r.items[0].ref);
  assert.ok(typeof e.text === "string");
  const p = await oliviadb.path("ENTITY=Ann");
  assert.equal((p.facts as Array<{ value: string }>)[0].value, "Acme");
});

test("errors are problem documents", { skip }, async () => {
  await assert.rejects(
    new OliviaDbClient({ baseUrl: url!, apiKey: "wrong" }).recall({ query: "x", budget: 100 }),
    (e: unknown) => e instanceof OliviaDbError && e.status === 401 && !e.retryable,
  );
  const oliviadb = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  // A key without the admin scope is refused an admin route (when the server was given
  // one: a server with a single key, as a Docker image, has none).
  if (process.env.OLIVIADB_API_KEY !== process.env.OLIVIADB_ADMIN_KEY) {
    await assert.rejects(oliviadb.exportSubject("Ann"), (e: unknown) => e instanceof OliviaDbError && e.status === 403);
  }
});

test("operator routes use the HTTP rights", { skip }, async () => {
  const agent = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  const admin = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_ADMIN_KEY });
  assert.ok(Array.isArray((await admin.adminReport("stats")).trees));
  assert.equal((await admin.adminReport("check")).result, "clean");
  assert.ok(Array.isArray((await admin.adminLayouts()).layouts));
  if (process.env.OLIVIADB_API_KEY !== process.env.OLIVIADB_ADMIN_KEY) {
    for (const call of [
      () => agent.adminReport("stats"),
      () => agent.adminLayouts(),
      () => agent.aggEraseSubject("Shelf", "S1"),
      () => agent.memoryIndexPurge(),
    ]) {
      await assert.rejects(call, (e: unknown) => e instanceof OliviaDbError && e.status === 403);
    }
  }
});

test("watch events", { skip }, async () => {
  const oliviadb = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  const id = await oliviadb.watch({ entities: ["Zed"] });
  const ac = new AbortController();
  const first = (async () => {
    for await (const ev of oliviadb.events(id, { signal: ac.signal })) return ev;
  })();
  await oliviadb.remember({
    thread: "ts",
    text: "Zed lives in Riga.",
    step_id: "ts-w",
    entities: ["Zed"],
    facts: [{ entity: "Zed", attr: "city", value: "Riga" }],
  });
  const ev = await Promise.race([first, new Promise((_, rej) => setTimeout(() => rej(new Error("no event")), 120000))]);
  ac.abort();
  assert.equal((ev as { id: string }).id, "0");
});

test("erasure needs a confirmation", { skip }, async () => {
  const admin = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_ADMIN_KEY });
  // The subject must be one the store holds: an unknown one is a 404 at this first step, before
  // another administrator is asked (core issue 161; spec/memory-index.md, Erasure).
  await assert.rejects(admin.eraseSubject("Nobody"), (e: unknown) => e instanceof OliviaDbError && e.status === 404);
  const oliviadb = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  await oliviadb.remember({ thread: "ts", text: "Nobody was here.", step_id: "ts-erase", entities: ["Nobody"] });
  const r = await admin.eraseSubject("Nobody");
  assert.ok((r.input_required as { confirm: { params: { url: string } } }).confirm.params.url);
  await assert.rejects(
    admin.eraseSubject("Nobody", r.request_state as string),
    (e: unknown) => e instanceof OliviaDbError && e.status === 403,
  );
});

test("transaction times above 2^53 stay exact", { skip }, async () => {
  const oliviadb = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  const w = await oliviadb.remember({
    thread: "ts",
    text: "Kai works at Initech.",
    step_id: "ts-big",
    entities: ["Kai"],
    facts: [{ entity: "Kai", attr: "employer", value: "Initech" }],
  });
  assert.equal(typeof w.wts, "string");
  assert.ok(u64(w.wts as string) > BigInt(Number.MAX_SAFE_INTEGER));
  // The exact time as a bigint and as the string received: read-your-writes holds.
  for (const min_ts of [u64(w.wts as string), w.wts as string]) {
    const r = await oliviadb.recall({ query: "Where does Kai work?", budget: 300, min_ts });
    assert.match(r.text, /Initech/);
  }
});

// OliviaDB/oliviadb#114: `find Shelf/Book by isbn` is answered by the unique index book_by_isbn of
// tools/sdk.olv, with the index named in the answer; a field with no index is 422, never a scan.
// The shelf and the isbn are the ones written here (the example of the client's README).
test("find asks a type by a field through its index", { skip }, async () => {
  const oliviadb = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  const id = `f${Date.now()}`;
  const isbn = String(Date.now()).padStart(13, "9");
  await oliviadb.request("POST", `/v1/aggregates/Shelf/${id}`, { fields: { label: "L", count: 1 } });
  await oliviadb.request("POST", `/v1/aggregates/Shelf/${id}/Book/${isbn}`, { fields: { title: "T", price: "1.50" } });
  const found = await oliviadb.find<{ index: string; results: Array<{ path: string }> }>(
    "Shelf/Book",
    ["isbn"],
    [isbn],
  );
  assert.equal(found.index, "book_by_isbn");
  assert.deepEqual(
    found.results.map((r) => r.path),
    [`Shelf/${id}/Book/${isbn}`],
  );
  await assert.rejects(
    oliviadb.find("Shelf/Book", ["title"], ["T"]),
    (e: unknown) => e instanceof OliviaDbError && e.status === 422,
  );
});

test("state_delete of one visibility", { skip }, async () => {
  const c = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  const namespace = ["ts-visibility", String(process.pid), String(Date.now())];
  await c.statePut({ namespace, key: "k", value: { of: "me" }, visibility: "private" });
  await c.statePut({ namespace, key: "k", value: { of: "all" }, visibility: "tenant" });
  assert.equal(await c.stateDelete(namespace, "k", false, "tenant"), 1);
  assert.deepEqual((await c.stateGet(namespace, "k"))?.value, { of: "me" });
});
