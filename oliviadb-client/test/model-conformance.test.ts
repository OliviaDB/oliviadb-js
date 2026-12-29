// SPDX-License-Identifier: Apache-2.0
// `conformance/model-operations.json` of the specification (spec sdk-model.md 12), run on the model
// classes against a server: each case's steps are done with the model, and the requests it sends are
// compared with the case's. The copy's hash is pinned: change the file and the hash together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OliviaDbClient, OliviaDbError, OutcomeUnknownError } from "../src/index.ts";
import { aggregate, child, f, k, schema, t } from "../src/schema.ts";
import { ConcurrentUpdate, Decimal, EntityDb, entity, type Refusal, type Tx } from "../src/model.ts";
import { ModelServer, skip } from "./model-server.ts";

const FILE = join(import.meta.dirname, "conformance", "model-operations.json");
const PINNED = "8de0a60f9bffbfe316e046cf9fcbf662050b0bff72d4887b571a648eca8d2b5d";

class DuplicateCustomer extends Error {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    super(refusal.kind);
    this.refusal = refusal;
  }
}

const orderNode = child("Order", {
  key: [k("number", t.string(36))],
  unique: true,
  fields: { item: f(t.string(80)), total: f(t.decimal(12, 2)) },
});
const customerNode = aggregate("Customer", {
  key: [k("id", t.string(32))],
  fields: { name: f(t.string(80)), email: f(t.string(120)), balance: f(t.decimal(12, 2)) },
  children: { orders: orderNode },
  version: "version",
  alreadyExists: DuplicateCustomer,
});
class Customer extends entity(customerNode) {}
class Order extends entity(orderNode) {}
const SHOP = schema("shop", 1, { aggregates: [customerNode] });

type Any = any;
const CLASSES: Record<string, Any> = { Customer, Order };

/** As the specification's runner compares an answer. */
function differs(want: Any, got: Any, versions: Map<string, unknown>, at: string): string | undefined {
  if (typeof want === "string" && /^V\d+$/.test(want)) {
    if (!versions.has(want)) versions.set(want, got);
    return versions.get(want) === got ? undefined : `${at}: ${String(got)}, not ${want}`;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return `${at}: ${JSON.stringify(got)}`;
    return want.map((w, i) => differs(w, got[i], versions, `${at}[${i}]`)).find((d) => d !== undefined);
  }
  if (want !== null && typeof want === "object") {
    for (const [name, w] of Object.entries(want)) {
      if (got === null || typeof got !== "object" || !(name in got)) return `${at}.${name}: absent`;
      const d = differs(w, got[name], versions, `${at}.${name}`);
      if (d) return d;
    }
    return undefined;
  }
  return want === got ? undefined : `${at}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`;
}

function bind(v: Any, versions: Map<string, unknown>): Any {
  if (Array.isArray(v)) return v.map((x) => bind(x, versions));
  if (v !== null && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([n, x]) => [n, bind(x, versions)]));
  return typeof v === "string" && versions.has(v) ? versions.get(v) : v;
}

/** One case: its requests, and where the model stands in them. */
class Run {
  at = 0;
  drop = false;
  readonly versions = new Map<string, unknown>();
  readonly keys = new Map<string, string>();
  readonly requests: Any[];
  readonly writer: OliviaDbClient;
  readonly reader: OliviaDbClient;
  constructor(requests: Any[], writer: OliviaDbClient, reader: OliviaDbClient) {
    this.requests = requests;
    this.writer = writer;
    this.reader = reader;
  }

  answered(want: Any, status: number, got: unknown): void {
    assert.equal(status, want.answer.status, JSON.stringify(got));
    assert.equal(differs(want.answer.body, got, this.versions, "answer"), undefined);
  }

  async others(): Promise<void> {
    while (this.at < this.requests.length && this.requests[this.at].other) {
      const want = this.requests[this.at++];
      const client = want.key_scopes === "read" ? this.reader : this.writer;
      const headers = want.header_key ? { "idempotency-key": this.keys.get(want.header_key)! } : undefined;
      let status = want.answer.status as number;
      let got: unknown;
      try {
        got = JSON.parse(await client.requestText(want.method, want.path, bind(want.body, this.versions), headers));
      } catch (e) {
        if (!(e instanceof OliviaDbError)) throw e;
        status = e.status;
        got = e.problem;
      }
      this.answered(want, status, got);
    }
  }
}

/** Holds what the model sends against the case's requests, sending other writers' first. */
class Recording extends OliviaDbClient {
  case: Run | undefined;

  override async requestText(
    method: string,
    path: string,
    body?: object,
    headers?: Record<string, string>,
    resend?: boolean,
  ): Promise<string> {
    const run = this.case;
    if (!run) return super.requestText(method, path, body, headers, resend);
    await run.others();
    const want = run.requests[run.at++];
    assert.ok(want, `a request more than the case has: ${method} ${path}`);
    const sent: Any = body === undefined ? undefined : structuredClone(body);
    const header = headers?.["idempotency-key"];
    const key: string | undefined = sent?.idempotency_key ?? header;
    delete sent?.idempotency_key;
    const expected = bind(want.body, run.versions);
    // The case of a single insert leaves out `returning`, which the SDK asks for (3.1).
    if (sent && expected && !("returning" in expected)) delete sent.returning;
    assert.deepEqual([method, path, sent], [want.method, want.path, expected]);
    for (const [member, got] of [
      ["key", key],
      ["header_key", header],
    ] as const) {
      if (!want[member]) continue;
      assert.ok(got !== undefined, `a key is sent (${member})`);
      if (!run.keys.has(want[member])) run.keys.set(want[member], got);
      assert.equal(run.keys.get(want[member]), got, "the same key");
    }
    let text: string;
    try {
      text =
        want.key_scopes === "read"
          ? await run.reader.requestText(method, path, body, headers, resend)
          : await super.requestText(method, path, body, headers, resend);
    } catch (e) {
      if (e instanceof OliviaDbError) run.answered(want, e.status, e.problem);
      throw e;
    }
    run.answered(want, want.answer.status, JSON.parse(text || "{}"));
    if (run.drop) {
      run.drop = false;
      throw new OutcomeUnknownError(0, { type: "outcome-unknown", detail: "the answer was dropped" });
    }
    return text;
  }
}

const EXPECTED: Record<string, Any> = { ConcurrentUpdate, DuplicateCustomer };

async function steps(db: EntityDb, client: Recording, tx: Tx | undefined, list: Any[], names: Record<string, Any>) {
  for (const s of list) {
    const run = (): Promise<unknown> => step(db, client, tx, s, names);
    if (s.raises) await assert.rejects(run, (e) => e instanceof EXPECTED[s.raises], s.raises);
    else await run();
  }
}

async function step(db: EntityDb, client: Recording, tx: Tx | undefined, s: Any, names: Record<string, Any>) {
  const h: Any = tx ?? db;
  const what: string = s.do;
  if (what === "txn_result") {
    assert.ok(await db.txnResult(client.case!.keys.get(s.key)!));
    return;
  }
  let address: Any;
  if (s.ref) {
    address = db.ref(CLASSES[s.ref[0]], s.ref[1]);
    if (s.key) address = address.child(CLASSES[s.type], s.key[0]);
  } else if (s.key) address = db.ref(CLASSES[s.type], s.key[0]);
  if (what === "get" || what === "find") {
    const fetch = s.fetch ? (c: Any) => [c.orders] : undefined;
    const reads: Any = tx ?? db.repository(address.info.cls);
    names[s.as] = what === "get" ? await reads.get(address, { fetch }) : await reads.find(address);
  } else if (what === "set") names[s.on][s.field] = s.value;
  else if (what === "copy")
    names[s.as] = Object.assign(Object.create(Customer.prototype), names[s.from], { [s.field]: s.value });
  else if (what === "save") await h.save(names[s.on]);
  else if (what === "save_by_field") await h.saveByField(names[s.on]);
  else if (what === "update") await h.update(names[s.before], names[s.after]);
  else if (what === "check") {
    const [[field, comparison]] = Object.entries<Any>(s.where);
    assert.ok("ge" in comparison);
    h.check(address, (c: Any) => c[field].ge(Decimal.parse(comparison.ge)));
  } else if (what === "increment") h.increment(address, (c: Any) => c[s.field], Decimal.parse(s.by));
  else if (what === "insert" || what === "insert_under") {
    const values = Object.fromEntries(
      Object.entries<Any>(s.value).map(([n, v]) => [n, n === "balance" || n === "total" ? Decimal.parse(v) : v]),
    );
    const obj = new CLASSES[s.type](values);
    if (what === "insert") await h.insert(obj);
    else await h.insertUnder(address, obj);
  } else if (what === "run_txn") {
    if (s.drop_first_answer) client.case!.drop = true;
    await db.runTxn((t2) => steps(db, client, t2, s.steps, names), { maxAttempts: s.max_attempts });
  } else assert.fail(`a step the runner does not know: ${what}`);
}

test("the specification's model operations", { skip }, async (context) => {
  const raw = readFileSync(FILE);
  assert.equal(
    createHash("sha256").update(raw).digest("hex"),
    PINNED,
    "the copy differs from the specification's file",
  );
  const doc = JSON.parse(raw.toString("utf8"));
  const server = await ModelServer.start(doc.schema);
  context.after(() => server.close());
  const emitted = SHOP.olv();
  for (const line of ["balance: decimal(12,2)", "child Order [number: string(36)] unique {", "item: string(80)"])
    assert.ok(emitted.includes(line), line);
  const writer = new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" });
  const reader = new OliviaDbClient({ baseUrl: server.url, apiKey: "k-read" });
  assert.equal(doc.cases.length, 15);
  for (const c of doc.cases) {
    await context.test(c.name, async () => {
      for (const id of ["C1", "C2", "C3"]) {
        try {
          await writer.requestText("DELETE", `/v1/aggregates/Customer/${id}`);
        } catch (e) {
          if (!(e instanceof OliviaDbError) || e.status !== 404) throw e;
        }
      }
      for (const s of doc.seed) await writer.requestText(s.method, s.path, s.body);
      const client = new Recording({ baseUrl: server.url, apiKey: "k-rw" });
      const db = await EntityDb.open(client, SHOP, [Customer, Order]);
      client.case = new Run(c.requests, writer, reader);
      await steps(db, client, undefined, c.steps, {});
      await client.case.others();
      assert.equal(client.case.at, c.requests.length, "requests the model did not send");
    });
  }
});
