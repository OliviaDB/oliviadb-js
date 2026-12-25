// SPDX-License-Identifier: Apache-2.0
// Against a live server that the test starts itself (tools/spawn-server.py; needs the server
// tools/test-server.sh built from a core): insertMany (#117: chunks, the outcome of every node,
// stop on the first failure against concurrency; the sdk profile bounds a transaction at 4
// records), the 413 of a body or a frame over the limit that is not an unknown outcome (#175), a
// server killed and started again under a ReconnectingNativeClient (#158, #111 hooks), and the
// pages of a listing with a stored cursor (#118). Expected values follow from the writes made here
// and from core docs/network-api.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { OliviaDbClient, OliviaDbError, OutcomeUnknownError, type RequestEvent } from "../src/index.ts";
import { NativeClient, ReconnectingNativeClient } from "../src/native.ts";
import { CollPath, Db, Decimal, OrdField, Path, SumField, V, type CanInsert, type CanList } from "../src/dsl.ts";

const bin = process.env.OLIVIADB_SERVER_BIN;
const skip =
  bin && process.env.OLIVIADB_TEST_DIR ? false : "no core build to start a server from (OLIVIADB_SERVER_BIN)";
const key = process.env.OLIVIADB_API_KEY!;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class Spawned {
  readonly dir = mkdtempSync(join(tmpdir(), "oliviadb-live-"));
  proc?: ChildProcess;
  url = "";
  nativeAddr = "";
  readonly maxFrame?: number;
  constructor(maxFrame?: number) {
    this.maxFrame = maxFrame;
  }

  /** Starts (again) the server of this directory; the script becomes the server (exec): this pid is its. */
  async start(): Promise<void> {
    const args = [resolve(import.meta.dirname, "..", "..", "tools", "spawn-server.py"), this.dir];
    if (this.maxFrame !== undefined) args.push("--max-frame", String(this.maxFrame));
    const proc = spawn("python3", args, { stdio: "ignore" });
    this.proc = proc;
    for (let i = 0; i < 200 && !existsSync(join(this.dir, "instance.json")); i++) await sleep(50);
    const info = JSON.parse(readFileSync(join(this.dir, "instance.json"), "utf8")) as {
      url: string;
      native_addr: string;
    };
    this.url = info.url;
    this.nativeAddr = info.native_addr;
    const end = Date.now() + 60_000;
    for (;;) {
      try {
        (await this.native()).close();
        return;
      } catch (e) {
        if (Date.now() > end) throw e;
        await sleep(100);
      }
    }
  }

  native(): Promise<NativeClient> {
    const [host, port] = this.nativeAddr.split(":");
    return NativeClient.connectTls(host, Number(port), "token", key, { caFile: process.env.OLIVIADB_CA_FILE });
  }

  http(): OliviaDbClient {
    return new OliviaDbClient({ baseUrl: this.url, apiKey: key, retries: 0 });
  }

  async kill(): Promise<void> {
    const p = this.proc;
    if (p === undefined) return;
    this.proc = undefined;
    const gone = new Promise<void>((r) => p.once("exit", () => r()));
    p.kill("SIGKILL");
    await gone;
  }

  async close(): Promise<void> {
    await this.kill();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

async function withServer(maxFrame: number | undefined, f: (s: Spawned) => Promise<void>): Promise<void> {
  const s = new Spawned(maxFrame);
  try {
    await s.start();
    await f(s);
  } finally {
    await s.close();
  }
}

// The sdk schema's Shelf: key id, 1 label, 2 count.
const shelfType = {
  type: "Shelf",
  layout: "sha256:00",
  numbered: [
    [1, "label", "string(40)"],
    [2, "count", "int32"],
  ],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: {
    label: { name: "label", conv: V.str, required: true },
    count: { name: "count", conv: V.int, required: true },
  },
  writable: ["label", "count"],
  children: {},
  decl: {
    label: { name: "label", conv: V.str, required: true },
    count: { name: "count", conv: V.int, required: true },
  },
} as never;
type NewShelf = { id: string; label: string; count: number };
const shelves = new CollPath(Path.root("Shelf"), shelfType) as unknown as CanInsert<unknown, NewShelf>;
const tag = () => "j" + randomUUID().replaceAll("-", "").slice(0, 8);

test(
  "insertMany against the server: chunks, an outcome per node, stop on the first failure vs concurrency",
  { skip },
  async () => {
    await withServer(undefined, async (s) => {
      const db = new Db(s.http());
      const t = tag();
      const many = (k: string, n: number): NewShelf[] =>
        Array.from({ length: n }, (_, i) => ({ id: `${t}${k}${i}`, label: "M", count: i }));
      const r = await db.insertMany(shelves, many("m", 10), { chunk: 4 });
      assert.equal(r.allInserted, true, JSON.stringify(r.items.map((i) => String(i.error))));
      // A chunk over the profile's bound of 4 records is refused whole (413 txn-too-large, nothing
      // applied) and is sent again in halves: every node is inserted (OliviaDB/oliviadb#269).
      const big = await db.insertMany(shelves, many("b", 5), { chunk: 5 });
      assert.equal(big.allInserted, true, JSON.stringify(big.items.map((i) => String(i.error))));
      assert.equal(big.inserted, 5);
      // In order: the second chunk holds a node that exists, so it fails whole and the third is not sent.
      const again = many("n", 10);
      again[5] = { id: `${t}m3`, label: "dup", count: 0 };
      const ordered = await db.insertMany(shelves, again, { chunk: 4 });
      assert.equal(ordered.inserted, 4);
      assert.equal(ordered.items[4].sent, true);
      assert.ok(ordered.items[4].error instanceof Error);
      assert.equal(ordered.items[8].sent, false);
      // Concurrent: every chunk is attempted, the failed one fails alone.
      const conc = many("q", 10);
      conc[5] = { id: `${t}m3`, label: "dup", count: 0 };
      const parallel = await db.insertMany(shelves, conc, { chunk: 4, concurrency: 3 });
      assert.equal(parallel.inserted, 6);
      assert.ok(parallel.items[5].error instanceof Error);
      assert.equal(parallel.items[9].sent, true);
    });
  },
);

// The refusal is a 413 the server sends without reading the body, and then it ends the connection. Before
// it said so (`connection: close`, core 413 fix) a client kept the connection and its next request met
// a closed socket: write EPIPE / ECONNRESET, reported as "outcome unknown" (#175). Several in a row on
// one client, with the default fetch (undici) and with the client's own agent (a CA file).
test("a body over the server's limit is a 413 every time and not an unknown outcome (HTTP)", { skip }, async () => {
  await withServer(undefined, async (s) => {
    for (const caFile of [undefined, process.env.OLIVIADB_CA_FILE]) {
      const c = new OliviaDbClient({ baseUrl: s.url, apiKey: key, retries: 0, caFile });
      try {
        // The server's limit is 1 MiB (core docs/network-api.md, "Errors", 413): 2 MiB of value.
        for (let i = 0; i < 12; i++) {
          await assert.rejects(
            c.statePut({ namespace: ["big"], key: "k", value: { c: "x".repeat(2 << 20) } }),
            (e: unknown) => e instanceof OliviaDbError && e.status === 413 && !(e instanceof OutcomeUnknownError),
            `request ${i} (${caFile ? "CA file" : "default fetch"})`,
          );
        }
        // And a request that fits goes through on the same client.
        await c.statePut({ namespace: ["big"], key: "small", value: { c: "x" } });
      } finally {
        c.close();
      }
    }
  });
});

test("a request over the frame limit is a 413 and the native connection goes on", { skip }, async () => {
  await withServer(4096, async (s) => {
    const n = await s.native();
    try {
      await assert.rejects(
        n.write("POST", "Shelf/big1", { fields: { label: "x".repeat(10_000), count: 1 } }),
        (e: unknown) => e instanceof OliviaDbError && e.status === 413 && !(e instanceof OutcomeUnknownError),
      );
      assert.equal(n.closed, false);
      const ok = await n.write("POST", "Shelf/small1", { fields: { label: "ok", count: 1 } });
      assert.equal(ok[0], 201);
    } finally {
      n.close();
    }
  });
});

test("a reconnecting connection survives a killed and restarted server, with growing waits", { skip }, async () => {
  await withServer(undefined, async (s) => {
    const attempts: number[] = [];
    const [host, port] = s.nativeAddr.split(":");
    // One attempt per call: the waits between connects are measured, not the retries.
    const rc = new ReconnectingNativeClient(
      () => {
        attempts.push(Date.now());
        return NativeClient.connectTls(host, Number(port), "token", key, { caFile: process.env.OLIVIADB_CA_FILE });
      },
      { retryForMs: 0, retries: 0 },
    );
    const events: RequestEvent[] = [];
    rc.observe({ onRequest: (e) => events.push(e) });
    try {
      assert.equal((await rc.write("POST", "Shelf/r1", { fields: { label: "before", count: 1 } }))[0], 201);
      const before = attempts.length;
      await s.kill();
      // While it is down every request fails and each failed connect waits longer than the one
      // before (50 ms, doubling, at most 1 s: the client's documented back-off).
      for (let i = 0; attempts.length < before + 5; i++) {
        assert.ok(i < 50, "no connect attempts were made");
        await assert.rejects(rc.get("Shelf/r1"));
      }
      const gaps = attempts
        .slice(before)
        .map((t, i, a) => (i === 0 ? 0 : t - a[i - 1]))
        .slice(1);
      assert.ok(gaps.length >= 4, String(gaps));
      gaps.forEach((g, i) => {
        const floor = Math.min(1000, 50 * 2 ** Math.min(i, 5));
        assert.ok(g + 20 >= floor, `gap ${i} is ${g} ms, expected at least ${floor}: ${JSON.stringify(gaps)}`);
      });
      assert.ok(gaps[3] > gaps[0], `the waits grow: ${JSON.stringify(gaps)}`);
      // Started again on its directory: the same client serves the next read; the data survived.
      await s.start();
      const end = Date.now() + 30_000;
      for (;;) {
        try {
          const rows = await rc.get("Shelf/r1");
          assert.ok(rows);
          break;
        } catch (e) {
          if (Date.now() > end) throw e;
          await sleep(100);
        }
      }
      assert.equal((await rc.write("POST", "Shelf/r2", { fields: { label: "after", count: 2 } }))[0], 201);
      // The #111 hook, set once, was told of the requests on the old and on the new connection.
      assert.ok(events.some((e) => e.status >= 200 && e.status < 300));
      assert.ok(events.length >= 3, JSON.stringify(events.map((e) => e.status)));
      const last = events[events.length - 1];
      assert.ok(last.status >= 200 && last.status < 300);
    } finally {
      rc.close();
    }
  });
});

test("pages walk a listing with a stored cursor and resume after a crash", { skip }, async () => {
  await withServer(undefined, async (s) => {
    const db = new Db(s.http());
    // A server of its own: the listing holds exactly the shelves written here.
    const entries = shelves as unknown as CanInsert<unknown, NewShelf> & CanList<{ id: string }>;
    for (const id of ["s04", "s10", "s11", "s12", "s13", "s14", "s99"]) {
      await db.insert(entries, { id, label: "P", count: 1 });
    }
    const seqs = (p: { nodes: { id: string }[] }) => p.nodes.map((n) => n.id);
    const all: string[][] = [];
    for await (const p of db.pages(entries, { limit: 3 }, { snapshot: false })) all.push(seqs(p));
    assert.deepEqual(all, [["s04", "s10", "s11"], ["s12", "s13", "s14"], ["s99"]]);
    // A walk that stops after two pages (a crash) keeps the second page's next.
    let stored: string | undefined;
    const seen: string[] = [];
    let n = 0;
    for await (const p of db.pages(entries, { limit: 3 }, { snapshot: false })) {
      seen.push(...seqs(p));
      stored = p.next;
      if (++n === 2) break;
    }
    assert.deepEqual(seen, ["s04", "s10", "s11", "s12", "s13", "s14"]);
    assert.ok(stored);
    const rest: string[] = [];
    let last: string | undefined = "not undefined";
    for await (const p of db.pages(entries, { limit: 3, after: { next: stored } }, { snapshot: false })) {
      rest.push(...seqs(p));
      last = p.next;
    }
    assert.deepEqual(rest, ["s99"]);
    assert.equal(last, undefined);
  });
});

// OliviaDB/oliviadb#114 on a live server (native-protocol.md 4.7): exact totals, the pages combined
// at one version, none for no value. The expected values are worked out from the counts written
// here, not from the aggregate.
test(
  "find asks a type by a field over HTTP and the native protocol, 422 without an index (#114)",
  { skip },
  async () => {
    await withServer(undefined, async (s) => {
      // The index book_by_isbn is unique on Shelf/Book(isbn) (tools/sdk.olv); the records are written here.
      const h = s.http();
      await h.request("POST", "/v1/aggregates/Shelf/s1", { fields: { label: "L", count: 1 } });
      await h.request("POST", "/v1/aggregates/Shelf/s1/Book/978-1", { fields: { title: "T", price: "1.50" } });
      const hit = (v: unknown) => {
        const r = v as { index: string; results: { path: string }[] };
        assert.equal(r.index, "book_by_isbn");
        assert.deepEqual(
          r.results.map((x) => x.path),
          ["Shelf/s1/Book/978-1"],
        );
      };
      hit(await h.find("Shelf/Book", ["isbn"], ["978-1"]));
      const n = await s.native();
      try {
        const [st, v] = await n.find("Shelf/Book", ["isbn"], ["978-1"]);
        assert.equal(st, 200);
        hit(v);
        await assert.rejects(n.find("Shelf/Book", ["title"], ["T"]), (e: { status?: number }) => e.status === 422);
      } finally {
        n.close();
      }
    });
  },
);

test("sum, min and max of a field are exact against the server, none for no value", { skip }, async () => {
  await withServer(undefined, async (s) => {
    const db = new Db(s.http());
    const entries = shelves as unknown as CanInsert<unknown, NewShelf> & CanList<{ count: number; label: string }>;
    const count = new SumField<{ count: number }, number, bigint>("count", V.int, "int");
    const label = new OrdField<{ label: string }, string>("label", V.str);
    assert.equal(await db.sum(entries as never, count as never), undefined, "an empty listing has no sum");
    const counts: Record<string, number> = { a1: 5, a2: -3, a3: 2_000_000_000, b1: 7 };
    for (const [id, n] of Object.entries(counts)) await db.insert(entries, { id, label: "S", count: n });
    const values = Object.values(counts);
    const total = BigInt(values.reduce((a, b) => a + b, 0));
    assert.equal(await db.sum(entries as never, count as never), total);
    // One node examined per request: four pages, one total.
    assert.equal(await db.sum(entries as never, count as never, { limit: 1 }), total);
    assert.equal(
      await db.max(entries as never, new OrdField<unknown, number>("count", V.int) as never),
      Math.max(...values),
    );
    assert.equal(
      await db.min(entries as never, new OrdField<unknown, number>("count", V.int) as never, { limit: 1 }),
      Math.min(...values),
    );
    assert.equal(await db.min(entries as never, label as never), "S");
  });
});

// OliviaDB/oliviadb#114: a mask never leaks through an aggregate. The sdk profile redacts
// Vault.secret (tools/sdk.olv): a sum of the one node would be its value, so the server answers
// 403 for sum, min and max of it, while the unmasked field of the same listing is summed. The
// generated code has no handle for a masked field, so the handle is made by hand here.
const vaultType = {
  type: "Vault",
  layout: "sha256:00",
  numbered: [
    [1, "amount", "decimal(9,2)"],
    [2, "qty", "int32"],
    [3, "secret", "decimal(9,2)"],
  ],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: {
    amount: { name: "amount", conv: V.dec, required: true },
    qty: { name: "qty", conv: V.int, required: true },
    secret: { name: "secret", conv: V.dec, required: true },
  },
  writable: ["amount", "qty", "secret"],
  children: {},
  decl: {
    amount: { name: "amount", conv: V.dec, required: true },
    qty: { name: "qty", conv: V.int, required: true },
    secret: { name: "secret", conv: V.dec, required: true },
  },
} as never;
type NewVault = { id: string; amount: Decimal; qty: number; secret: Decimal };

test("sum, min and max of a masked field are refused with 403, an unmasked field is summed", { skip }, async () => {
  await withServer(undefined, async (s) => {
    const db = new Db(s.http());
    const vaults = new CollPath(Path.root("Vault"), vaultType) as unknown as CanInsert<unknown, NewVault> &
      CanList<{ qty: number; secret: Decimal }>;
    await db.insert(vaults, { id: "v1", amount: Decimal.parse("1.50"), qty: 2, secret: Decimal.parse("9.99") });
    await db.insert(vaults, { id: "v2", amount: Decimal.parse("2.25"), qty: 3, secret: Decimal.parse("0.01") });
    const qty = new SumField<{ qty: number; secret: Decimal }, number, bigint>("qty", V.int, "int");
    assert.equal(await db.sum(vaults, qty), 5n, "the unmasked field of the same listing is summed");
    const secret = new SumField<{ qty: number; secret: Decimal }, Decimal, Decimal>("secret", V.dec, "dec");
    const refused = async (p: Promise<unknown>, what: string) => {
      await assert.rejects(p, (e: unknown) => e instanceof OliviaDbError && e.status === 403, what);
    };
    await refused(db.sum(vaults, secret), "sum of a masked field");
    await refused(db.min(vaults, secret), "min of a masked field");
    await refused(db.max(vaults, secret), "max of a masked field");
    await refused(db.sum(vaults, secret, { limit: 1 }), "paged sum of a masked field");
  });
});
