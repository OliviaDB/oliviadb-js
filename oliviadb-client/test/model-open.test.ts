// SPDX-License-Identifier: Apache-2.0
// What `EntityDb.open` and a read do with a class under a profile (spec sdk-model.md 1.2, 1.4, 1.5):
// the cases of `conformance/model-open.json`, the copy's hash pinned, and against a server.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { NotFoundError, OliviaDbClient } from "../src/index.ts";
import { NativeClient } from "../src/native.ts";
import { aggregate, f, k, schema, SchemaError, t } from "../src/schema.ts";
import { EntityDb, NotLoaded, entity, projection, type ModelClient } from "../src/model.ts";
import { ModelServer, skip } from "./model-server.ts";

const FILE = join(import.meta.dirname, "conformance", "model-open.json");
const PINNED = "bffb19eb28c98b6c15a832e3eeb655e1c15271ebbb4ebf0177321c285f6e0073";

interface Case {
  name: string;
  server?: boolean;
  catalog: Record<string, unknown>;
  class: { projection?: boolean; fields: { name: string; optional: boolean }[] };
  open: { result: "ok" | "refused" | "unchecked"; fields?: string[] };
  reads?: { answer: { fields: Record<string, unknown> }; field: string; shows: string }[];
}
const document = JSON.parse(readFileSync(FILE, "utf8")) as { version: number; schema: string; cases: Case[] };

const SIZES: Record<string, number> = { id: 4, name: 20, ssn: 11, phone: 16, region: 4 };
const WHOLE = Object.keys(SIZES).map((name) => ({ name, optional: ["ssn", "phone", "region"].includes(name) }));

/** The case's class; a projection is a class of the node of the whole one. */
function customer(fields: { name: string; optional: boolean }[], only = false) {
  const declared = only ? WHOLE : fields;
  const node = aggregate("Customer", {
    key: [k("id", t.string(4))],
    fields: Object.fromEntries(
      declared
        .filter((x) => x.name !== "id")
        .map((x) => [x.name, f(t.string(SIZES[x.name] ?? 20), { optional: x.optional })]),
    ),
  });
  const cls = only
    ? projection(
        node,
        fields.map((x) => x.name).filter((n) => n !== "id"),
      )
    : class Customer extends entity(node) {};
  Object.defineProperty(cls, "name", { value: "Customer" });
  return { bank: schema("bank", 1, { aggregates: [node] }), cls: cls as unknown as new () => object };
}

/** A server that answers what `open` asks, with the case's data catalog. */
function catalog(entry: Record<string, unknown>, saysFields: boolean): ModelClient {
  const features = ["txn.returning", "read.fetch", "txn.idempotency-lookup"];
  if (saysFields) features.push("catalog.fields");
  const shown = new Set([...((entry.fields as string[]) ?? []), ...((entry.writable as string[]) ?? [])]);
  return {
    requestText: (_method, path) => {
      let answer: unknown;
      if (path === "/v1/capabilities") answer = { features };
      else if (path === "/v1/data/catalog")
        answer = {
          aggregates: [{ name: "Customer", types: [{ name: "Customer", layout: "sha256:00", ...entry }] }],
        };
      else if (path.startsWith("/v1/layouts/"))
        // As the server: a field the profile does not show has no name.
        answer = {
          fields: Object.entries(SIZES)
            .filter(([n]) => n !== "id")
            .map(([n, size]) => ({
              name: shown.size === 0 || shown.has(n) ? n : "",
              type: `string(${size})`,
            })),
        };
      else throw new Error(path);
      return Promise.resolve(JSON.stringify(answer));
    },
  };
}

async function quietly<T>(t_: TestContext, run: () => Promise<T>): Promise<[T, string[]]> {
  const said: string[] = [];
  const mock = t_.mock.method(console, "warn", (text: string) => said.push(text));
  try {
    return [await run(), said];
  } finally {
    mock.mock.restore();
  }
}

test("model-open.json is the specification's copy", () => {
  assert.equal(createHash("sha256").update(readFileSync(FILE)).digest("hex"), PINNED);
  assert.equal(document.version, 1);
});

for (const c of document.cases)
  test(`open: ${c.name}`, async (ctx) => {
    const entry = Object.fromEntries(Object.entries(c.catalog).filter(([key]) => key !== "absent"));
    const { bank, cls } = customer(c.class.fields, c.class.projection);
    const open = () => EntityDb.open(catalog(entry, c.server !== false), bank, [cls]);
    if (c.open.result === "refused") {
      await assert.rejects(open, (e: Error) => {
        assert.ok(e instanceof SchemaError);
        for (const x of c.class.fields)
          assert.equal(
            e.message.includes(
              `Customer.${x.name}: this key's profile does not show it, or the schema does not have it`,
            ),
            c.open.fields!.includes(x.name),
            `${x.name}: ${e.message}`,
          );
        return true;
      });
      return;
    }
    const [db, said] = await quietly(ctx, open);
    assert.equal(said.length, c.open.result === "unchecked" ? 1 : 0, said.join("; "));
    if (c.open.result === "unchecked") assert.match(said[0], /catalog\.fields/);
    for (const read of c.reads ?? []) {
      const id = read.answer.fields.id as string;
      const got = db.build(db.info(cls), db.ref(cls, id), read.answer, "", undefined) as Record<string, unknown>;
      if (read.shows === "not_loaded") assert.throws(() => got[read.field], NotLoaded);
      else assert.equal(got[read.field], read.shows === "none" ? null : read.shows);
    }
  });

/** The same against a server with the file's schema and profiles. */
async function live(ctx: TestContext, principal: string, extra: object = {}): Promise<[ModelServer, OliviaDbClient]> {
  const server = await ModelServer.start(document.schema, principal, extra);
  ctx.after(() => server.close());
  return [server, new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" })];
}

test("a hidden optional field is never null: the class is refused, a projection opens", { skip }, async (ctx) => {
  const [, client] = await live(ctx, "teller");
  const whole = customer(WHOLE);
  await assert.rejects(() => EntityDb.open(client, whole.bank, [whole.cls]), /Customer\.ssn: this key's profile/);
  const part = customer(
    WHOLE.filter((x) => x.name !== "ssn"),
    true,
  );
  await EntityDb.open(client, part.bank, [part.cls]);
});

test("row rules are named in NotFound", { skip }, async (ctx) => {
  const [, client] = await live(ctx, "regional");
  const { bank, cls } = customer(WHOLE);
  const db = await EntityDb.open(client, bank, [cls]);
  await assert.rejects(
    () => db.repository(cls).get(db.ref(cls, "C9")),
    (e: Error) => e instanceof NotFoundError && /row rules/.test(e.message),
  );
});

test("a profile that only writes opens the whole class", { skip }, async (ctx) => {
  const [, client] = await live(ctx, "loader");
  const { bank, cls } = customer(WHOLE);
  const db = await EntityDb.open(client, bank, [cls]);
  await db.insert(Object.assign(new cls(), { id: "C1", name: "Ann", ssn: null, phone: null, region: "eu" }));
});

test("the native catalog is the HTTP one", { skip }, async (ctx) => {
  const port = await new Promise<number>((done) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => done(p));
    });
  });
  const [, client] = await live(ctx, "teller", { native_listen: `127.0.0.1:${port}` });
  const native = await NativeClient.connect({ host: "127.0.0.1", port, apiKey: "k-rw", tls: false });
  ctx.after(() => native.close());
  assert.deepEqual(await native.catalog(), [200, await client.catalog()]);
});
