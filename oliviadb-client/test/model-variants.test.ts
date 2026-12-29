// SPDX-License-Identifier: Apache-2.0
// Variants in the class model (spec sdk-model.md 1.5, OliviaDB/oliviadb#634) against a server: the cases of a
// `variant on` are the application's subclasses. The expected values are the specification's.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { OliviaDbClient } from "../src/index.ts";
import { aggregate, f, k, schema, SchemaError, t } from "../src/schema.ts";
import { EntityDb, entity, OtherCase, PlainDate, StaleEntity, unknownCase, variant } from "../src/model.ts";
import { ModelServer, skip } from "./model-server.ts";

const organisation = { reg_no: f(t.string(20)) };
const partyNode = aggregate("Party", {
  key: [k("id", t.string(32))],
  fields: { name: f(t.string(80)) },
  discriminator: "kind",
  cases: {
    person: { code: "P", fields: { born: f(t.date), nick: f(t.string(20)) } },
    company: { code: "C", fields: organisation },
    trust: { code: "T", fields: organisation },
  },
  version: "version",
});
class Party extends entity(partyNode) {
  label(): string {
    return `${this.name} (${this.kind})`;
  }
}
class Person extends variant(Party, "person") {}
class Organisation extends variant(Party, "company", "trust") {}
class OtherParty extends unknownCase(Party) {}

const PARTIES = schema("parties", 1, {
  aggregates: [partyNode],
  indexes: [
    { name: "party_by_name", on: partyNode, fields: ["name"] },
    { name: "party_by_reg", on: partyNode, fields: ["reg_no"], unique: true },
  ],
  profiles: [
    {
      name: "app",
      service: "app",
      settings: ["consistency strong, as_of allowed", "idempotency keep 1d", "txn scope cross max 8 records"],
      grants: [
        "get Party/{id}/**",
        "list Party limit 100",
        "insert Party",
        "update Party/{id}",
        "delete Party/{id}",
        "lookup party_by_name -> Party",
        "lookup party_by_reg -> Party",
      ],
    },
  ],
});
const CLASSES = [Party, Person, Organisation, OtherParty];
// `conformance/model-variants.json` of the specification, a copy checked by its hash.
const FILE = new URL("conformance/model-variants.json", import.meta.url);
const PINNED = "030932afb0532b4ca31ce375cd3207a9d7e89ec98e4306d3895a5fcb0e177033";

class Recording extends OliviaDbClient {
  sent: { method: string; path: string; body: unknown }[] = [];
  override async requestText(
    method: string,
    path: string,
    body?: object,
    headers?: Record<string, string>,
    resend?: boolean,
  ): Promise<string> {
    if (method !== "GET") this.sent.push({ method, path, body: structuredClone(body) });
    return super.requestText(method, path, body, headers, resend);
  }
}

let server: ModelServer;
before(async () => {
  if (!skip) server = await ModelServer.start(PARTIES.olv());
});
after(async () => server?.close());

async function world() {
  const client = new Recording({ baseUrl: server.url, apiKey: "k-rw" });
  const db = await EntityDb.open(client, PARTIES, CLASSES);
  const name = randomUUID().replaceAll("-", "");
  const p = randomUUID().replaceAll("-", "");
  const o = randomUUID().replaceAll("-", "");
  await db.insert(new Person({ id: p, name, born: PlainDate.parse("1990-01-02"), nick: "ann" }));
  await db.insert(new Organisation({ id: o, name, kind: "trust", reg_no: o.slice(0, 12) }));
  const get = (id: string) => db.repository(Party).get(db.ref(Party, id));
  const stored = async (id: string) =>
    (JSON.parse(await client.requestText("GET", `/v1/aggregates/Party/${id}`)) as { fields: object }).fields;
  return { client, db, name, p, o, get, stored };
}

test("the conformance case", { skip }, async () => {
  const data = readFileSync(FILE);
  assert.equal(createHash("sha256").update(data).digest("hex"), PINNED);
  const doc = JSON.parse(data.toString()) as {
    version: number;
    schema: string;
    cases: { requests: { body: { ops?: { since?: string }[] } }[]; stored?: object }[];
  };
  assert.equal(doc.version, 1);
  assert.equal(PARTIES.olv(), doc.schema);
  const { client, db, stored } = await world();
  client.sent = [];
  await db.insert(new Person({ id: "p1", name: "Ada", born: PlainDate.parse("1990-01-02"), nick: "ann" }));
  const loaded = await db.repository(Party).get(db.ref(Party, "p1"));
  const version = String(loaded.version);
  await db.changeCase(loaded, new Organisation({ id: "p1", name: "Ada", kind: "company", reg_no: "R1" }));
  const expected = doc.cases.flatMap((c) => c.requests);
  for (const op of expected.at(-1)!.body.ops!) if (op.since === "$v") op.since = version;
  const last = client.sent.at(-1)!.body as { idempotency_key?: string };
  delete last.idempotency_key;
  assert.deepEqual(client.sent, expected);
  assert.deepEqual(await stored("p1"), doc.cases.at(-1)!.stored);
});

test("each node is read as its case, and a case repository gives its case only", { skip }, async () => {
  const { db, name, p, o, get } = await world();
  const person = await get(p);
  const org = await get(o);
  assert.ok(person instanceof Person && person instanceof Party);
  assert.ok(org instanceof Organisation);
  assert.equal(person.label(), `${name} (person)`);
  assert.equal(org.kind, "trust");
  assert.equal(org.reg_no, o.slice(0, 12));
  const listed: string[] = [];
  for await (const x of db.repository(Party).listBy((c) => c.name, name)) listed.push(x.constructor.name);
  assert.deepEqual(listed.sort(), ["Organisation", "Person"]);
  const people: string[] = [];
  for await (const x of db.repository(Person).list().limit(100)) people.push(x.id);
  assert.ok(people.includes(p) && !people.includes(o));
  assert.equal((await db.repository(Person).get(db.ref(Person, p))).nick, "ann");
  await assert.rejects(
    db.repository(Person).get(db.ref(Person, o)),
    (e) => e instanceof OtherCase && /Person/.test(e.message) && /trust/.test(e.message),
  );
});

test("a save never changes the case; changeCase removes what the old case had", { skip }, async () => {
  const { db, name, o, get, stored } = await world();
  const org = (await get(o)) as Organisation;
  org.reg_no = `R-${o.slice(0, 8)}`;
  await db.save(org);
  assert.equal(((await get(o)) as Organisation).reg_no, `R-${o.slice(0, 8)}`);
  org.kind = "company";
  await assert.rejects(db.save(org), /changeCase/);
  const next = new Person({ id: o, name, born: PlainDate.parse("2000-05-06"), nick: "bo" });
  const receipt = await db.changeCase(org, next);
  assert.ok(receipt.value instanceof Person);
  assert.deepEqual(await stored(o), { name, kind: "person", born: "2000-05-06", nick: "bo" });
  assert.equal(await db.repository(Organisation).findBy((c) => c.reg_no, `R-${o.slice(0, 8)}`), undefined);
  await assert.rejects(db.save(org), StaleEntity);
  await db.runTxn(async (tx) => {
    const person = await tx.get(tx.ref(Party, o));
    tx.changeCase(person, new Organisation({ id: o, name: "renamed", kind: "company", reg_no: o.slice(0, 12) }));
  });
  const again = (await get(o)) as Organisation;
  assert.deepEqual([again.constructor, again.kind, again.name], [Organisation, "company", "renamed"]);
  assert.equal((await db.repository(Organisation).findBy((c) => c.reg_no, o.slice(0, 12)))?.id, o);
});

test("a case the classes do not know", { skip }, async () => {
  const newer = PARTIES.olv()
    .replace('trust = "T" }', 'trust = "T", fund = "F" }')
    .replace("    company, trust {", "    fund {\n      isin: string(12)\n    }\n    company, trust {");
  const other = await ModelServer.start(newer);
  try {
    const client = new OliviaDbClient({ baseUrl: other.url, apiKey: "k-rw" });
    await client.requestText("POST", "/v1/aggregates/Party/f1", {
      fields: { name: "Fund", kind: "fund", isin: "X" },
    });
    const db = await EntityDb.open(client, PARTIES, CLASSES);
    const fund = await db.repository(Party).get(db.ref(Party, "f1"));
    assert.ok(fund instanceof OtherParty);
    assert.equal(fund.kind, "fund");
    fund.name = "Fund 2";
    await db.save(fund);
    const now = JSON.parse(await client.requestText("GET", "/v1/aggregates/Party/f1")) as { fields: object };
    assert.deepEqual(now.fields, { name: "Fund 2", kind: "fund", isin: "X" });
    await assert.rejects(async () => db.insert(new OtherParty({ id: "f2", name: "n", kind: "fund" })), TypeError);
    await assert.rejects(
      async () =>
        db.changeCase(fund, new Person({ id: "f1", name: "n", born: PlainDate.parse("2000-01-01"), nick: "x" })),
      TypeError,
    );
    const bare = await EntityDb.open(client, PARTIES, [Party, Person, Organisation]);
    await assert.rejects(
      bare.repository(Party).get(bare.ref(Party, "f1")),
      (e) => e instanceof SchemaError && /Party/.test(e.message) && /f1/.test(e.message) && /fund/.test(e.message),
    );
  } finally {
    await other.close();
  }
});

test("a hidden discriminator or case field is refused at open", { skip }, async () => {
  for (const hidden of ["kind", "nick"]) {
    const shown = ["name", "kind", "born", "nick", "reg_no"].filter((x) => x !== hidden).join(", ");
    const narrow = schema("parties", 1, {
      aggregates: [partyNode],
      profiles: [
        { name: "app", service: "app", settings: ["consistency strong"], grants: [`get Party/{id} fields(${shown})`] },
      ],
    });
    const other = await ModelServer.start(narrow.olv());
    try {
      const client = new OliviaDbClient({ baseUrl: other.url, apiKey: "k-rw" });
      await assert.rejects(
        EntityDb.open(client, PARTIES, CLASSES),
        (e) => e instanceof SchemaError && e.message.includes(hidden),
      );
    } finally {
      await other.close();
    }
  }
});
