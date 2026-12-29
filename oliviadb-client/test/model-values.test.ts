// SPDX-License-Identifier: Apache-2.0
// Value types and enums with stored codes (spec sdk-model.md 1.1), against a server: what goes out is the
// stored type, what comes back is the application's type, and a stored value the type refuses is a decode error that
// names the field.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { aggregate, f, k, schema, SchemaError, t, value } from "../src/schema.ts";
import { EntityDb, entity } from "../src/model.ts";
import { ModelServer, skip } from "./model-server.ts";

class Email {
  readonly text: string;
  constructor(text: string) {
    if (!text.includes("@")) throw new Error(`not an address: ${text}`);
    this.text = text;
  }
}
const email = value(
  t.string(60),
  (stored) => new Email(stored),
  (e) => e.text,
);
const personNode = aggregate("Person", {
  key: [k("id", t.string(32))],
  fields: { email: f(email), status: f(t.enum({ open: "O", closed: "C" })) },
});
class Person extends entity(personNode) {}
const PEOPLE = schema("people", 1, {
  aggregates: [personNode],
  profiles: [
    {
      name: "app",
      service: "app",
      settings: ["idempotency keep 1d"],
      grants: ["get Person/{id}/**", "insert Person", "update Person/{id}"],
    },
  ],
});

test("value types and stored enum codes go to the server and come back", { skip }, async () => {
  const server = await ModelServer.start(PEOPLE.olv());
  try {
    const client = new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" });
    const db = await EntityDb.open(client, PEOPLE, [Person]);
    const at = db.ref(Person, "p1");
    await db.insert(new Person({ id: "p1", email: new Email("a@x"), status: "open" }));
    const got = await db.repository(Person).get(at);
    assert.ok(got.email instanceof Email);
    assert.deepEqual([got.email.text, got.status], ["a@x", "open"]);
    got.status = "closed";
    await db.save(got);
    assert.equal((await db.repository(Person).get(at)).status, "closed");
    await client.requestText("PATCH", "/v1/aggregates/Person/p1", { fields: { email: "nobody" } });
    await assert.rejects(db.repository(Person).get(at), (e: Error) => {
      assert.ok(e instanceof SchemaError || /Person\.email/.test(e.message), String(e));
      assert.match(e.message, /Person\.email/);
      return true;
    });
  } finally {
    await server.close();
  }
});
