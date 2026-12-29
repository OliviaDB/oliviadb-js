// SPDX-License-Identifier: Apache-2.0
// A key may be any text: written, replayed under its idempotency key, read, listed and referred
// to. The expected value is the key itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { aggregate, f, k, schema, t } from "../src/schema.ts";
import { AlreadyCommitted, EntityDb, Ref, entity, type Tx } from "../src/model.ts";
import { decodeKeyPart, encodeKeyPart } from "../src/v2.ts";
import { ModelServer, skip } from "./model-server.ts";

const memberNode = aggregate("Member", { key: [k("id", t.string(40))], fields: { name: f(t.string(20)) } });
const noteNode = aggregate("Note", {
  key: [k("id", t.string(8))],
  fields: { who: f(t.ref<Member>("Member")) },
});
class Member extends entity(memberNode) {}
class Note extends entity(noteNode) {}

const KEYS = schema("keys", 1, {
  aggregates: [memberNode, noteNode],
  profiles: [
    {
      name: "app",
      service: "app",
      settings: ["idempotency keep 1d"],
      grants: ["get Member/{id}", "list Member limit 1000", "insert Member", "get Note/{id}", "insert Note"],
    },
  ],
});

const ALPHABET = [..."aZ0:%/ ,~*+=?#&@$!'();[]-._\"\\|^`{}<>é€𝄞"];
let seed = 1975;
const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
const TRICKY = ["a:b", ":", "urn:isbn:1", "%3A", "100%", "a/b", "a b", " ", "é~", "a,b", "**", "+"].concat(
  Array.from({ length: 40 }, () =>
    Array.from({ length: 1 + random(10) }, () => ALPHABET[random(ALPHABET.length)]).join(""),
  ),
);

test("every character of a key is written as the server writes it", () => {
  for (const c of Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).concat("é", "€", "𝄞")) {
    const escaped = [...new TextEncoder().encode(c)].map((b) => "%" + b.toString(16).toUpperCase().padStart(2, "0"));
    const want = /^[A-Za-z0-9\-._:]$/.test(c) ? c : escaped.join("");
    assert.equal(encodeKeyPart(c), want);
    assert.equal(decodeKeyPart(want), c);
  }
  // What clients before 0.7.1 wrote for a colon.
  assert.equal(decodeKeyPart("a%3Ab"), "a:b");
});

test("a key of any characters is written, replayed, read, listed and referred to", { skip }, async (context) => {
  const server = await ModelServer.start(KEYS.olv());
  context.after(() => server.close());
  const db = await EntityDb.open(new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" }), KEYS, [Member, Note]);
  const keys = [...new Set(TRICKY)];
  for (const [i, key] of keys.entries()) {
    const work = async (tx: Tx) => {
      tx.insert(new Member({ id: key, name: "n" }));
    };
    await db.runTxn(work, { key: `k${i}` });
    const address = db.ref(Member, key);
    await assert.rejects(db.runTxn(work, { key: `k${i}` }), (e: unknown) => {
      assert.ok(e instanceof AlreadyCommitted, `${JSON.stringify(key)}: ${String(e)}`);
      assert.deepEqual(
        e.result.receipts.map((r) => String(r.address)),
        [String(address)],
      );
      return true;
    });
    assert.equal((await db.repository(Member).get(address)).id, key);
    await db.insert(new Note({ id: `n${i}`, who: new Ref(address) }));
    const { who } = await db.repository(Note).get(db.ref(Note, `n${i}`));
    assert.ok(who.equals(new Ref(address)), JSON.stringify(key));
    assert.equal((await db.repository(Member).get(who)).id, key);
  }
  const listed: string[] = [];
  for await (const m of db.repository(Member).list()) listed.push(m.id);
  assert.deepEqual(listed.sort(), [...keys].sort());
});
