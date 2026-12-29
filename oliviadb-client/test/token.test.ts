// SPDX-License-Identifier: Apache-2.0
// A token given as a function (OliviaDB/oliviadb#1153), with tokens that expire, against a server with
// an OAuth issuer of the test's own (keys made for the run). The server refuses a token from `exp` plus
// the 60 s of clock leeway it documents (`guide-agent-access.md`), so a token made with `exp = now - 57`
// is accepted for two to three seconds more.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthenticationError, OliviaDbClient } from "../src/index.ts";
import { NativeClient, ReconnectingNativeClient } from "../src/native.ts";
import { Db, Path, type CanWatch } from "../src/dsl.ts";
import { ModelServer, skip } from "./model-server.ts";

const ISSUER = "https://idp.test";
const AUDIENCE = "urn:oliviadb:test";
/** `exp` relative to now of a token the server still takes, for 2 to 3 seconds. */
const ENDING = -57;
const LAPSE = 4000;

const SCHEMA = `schema sdk version 1

aggregate Shelf {
  key id: string(16)
  1 label: string(40)
  2 count: int32
}

profile sdk for service "sdk-agent" {
  consistency strong, as_of allowed
  idempotency keep 1h
  txn scope cross max 4 records

  get    Shelf/{id}/**
  list   Shelf limit 100
  insert Shelf
  update Shelf/{id} fields(label, count)
  delete Shelf/{id}
  watch  Shelf/**
}
`;

const b64u = (v: string | Buffer): string => Buffer.from(v).toString("base64url");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });

function token(lives: number): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "sdk-agent",
    azp: "sdk-agent",
    oliviadb_tenant: "t",
    scope: "oliviadb.read oliviadb.write",
    exp: now + lives,
    jti: randomUUID(),
  };
  const body = `${b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }))}.${b64u(JSON.stringify(claims))}`;
  return `${body}.${b64u(sign("RSA-SHA256", Buffer.from(body), keys.privateKey))}`;
}

/** A token function: the lifetimes in turn, then an hour; it counts what was asked. */
function tokens(...lives: number[]): { ask: () => Promise<string>; asked: number } {
  const source = {
    asked: 0,
    ask: async (): Promise<string> => {
      source.asked++;
      const n = lives.shift() ?? 3600;
      await sleep(20);
      return token(n);
    },
  };
  return source;
}

const shelves: CanWatch<unknown> = {
  path: Path.root("Shelf").level("*"),
  watchTypes: () => ({ Shelf: ["Shelf", { fromWire: (node: unknown) => node }] }),
} as unknown as CanWatch<unknown>;

const put = async (client: OliviaDbClient | NativeClient | ReconnectingNativeClient, key: string): Promise<void> => {
  const body = { fields: { label: "a", count: 1 } };
  if (client instanceof OliviaDbClient) await client.request("POST", `/v1/aggregates/Shelf/${key}`, body);
  else await client.write("POST", `Shelf/${key}`, body);
};
const key = (): string => randomUUID().slice(0, 12);

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });

test("a token given as a function (#1153)", { skip }, async (context: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-idp-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const jwks_file = join(dir, "jwks.json");
  const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" };
  writeFileSync(jwks_file, JSON.stringify({ keys: [jwk] }));
  const port = await freePort();
  const native = `127.0.0.1:${port}`;
  const server = await ModelServer.start(SCHEMA, "sdk-agent", {
    jwt: { issuer: ISSUER, audience: AUDIENCE, jwks_file },
    native_listen: native,
  });
  context.after(() => server.close());
  const other = new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" });
  const http = (ask: () => string | Promise<string>, extra: object = {}): OliviaDbClient =>
    new OliviaDbClient({ baseUrl: server.url, token: ask, ...extra });
  const reconnecting = (t: TestContext, ask: () => Promise<string>): ReconnectingNativeClient => {
    const c = ReconnectingNativeClient.tcp([native], "bearer", ask);
    t.after(() => c.close());
    return c;
  };

  await context.test("a write after the token ran out is done once, with the next", async () => {
    const source = tokens(ENDING);
    const client = http(source.ask);
    await put(client, key());
    assert.equal(source.asked, 1);
    await sleep(LAPSE);
    await put(client, key()); // 401, asked again, sent once more: an insert that ran twice would be refused
    assert.equal(source.asked, 2);
  });

  await context.test("the token is asked again before its exp", async () => {
    const source = tokens(3);
    const retried: unknown[] = [];
    const client = http(source.ask, { onRetry: (e: unknown) => retried.push(e) });
    await put(client, key());
    await put(client, key());
    assert.equal(source.asked, 1);
    await sleep(3100);
    await put(client, key());
    assert.deepEqual([source.asked, retried.length], [2, 0]);
  });

  await context.test("one refresh for parallel callers", async () => {
    const source = tokens(ENDING);
    const client = http(source.ask);
    await put(client, key());
    await sleep(LAPSE);
    await Promise.all(Array.from({ length: 16 }, () => put(client, key())));
    assert.equal(source.asked, 2);
  });

  await context.test("a function that gives the same token ends in the 401", async () => {
    const old = token(-120);
    let asked = 0;
    const client = http(() => {
      asked++;
      return old;
    });
    await assert.rejects(client.request("GET", `/v1/aggregates/Shelf/${key()}`), AuthenticationError);
    assert.equal(asked, 2);
  });

  await context.test("the function's own error reaches the caller", async () => {
    const client = http(() => Promise.reject(new RangeError("the identity provider is away")));
    await assert.rejects(put(client, key()), /identity provider/);
  });

  await context.test("an HTTP change stream outlives the token", async () => {
    const source = tokens(ENDING);
    const db = new Db(http(source.ask));
    const stream = await db.watchStarted(shelves, { pollMs: 200 });
    await sleep(LAPSE);
    const id = key();
    await put(other, id);
    const first = await stream.next();
    assert.match(String(first.value?.path), new RegExp(id));
    await stream.close();
    assert.equal(source.asked, 2);
  });

  await context.test("native: a write after the token ran out is done once, on a new connection", async (t) => {
    const source = tokens(ENDING);
    const client = reconnecting(t, source.ask);
    await put(client, key());
    await sleep(LAPSE);
    await put(client, key());
    assert.equal(source.asked, 2);
  });

  await context.test("native: the connection is replaced before exp", async (t) => {
    const source = tokens(3);
    const client = reconnecting(t, source.ask);
    await put(client, key());
    const first = await client.connection();
    await sleep(3100);
    await Promise.all(Array.from({ length: 16 }, () => put(client, key())));
    assert.notEqual(await client.connection(), first);
    assert.equal(first.closed, false, "what is in flight on it goes on");
    assert.equal(source.asked, 2);
  });

  await context.test("native: one connection takes a function, asked once", async () => {
    const source = tokens();
    const client = await NativeClient.connectTcp("127.0.0.1", port, "bearer", source.ask);
    await put(client, key());
    client.close();
    assert.equal(source.asked, 1);
  });

  await context.test("native: connect takes named options, as the HTTP client (#361)", async (t) => {
    const source = tokens();
    const one = await NativeClient.connect({ host: "127.0.0.1", port, tls: false, token: source.ask });
    t.after(() => one.close());
    await put(one, key());
    const many = ReconnectingNativeClient.connect({ nodes: [native], tls: false, apiKey: "k-rw" });
    t.after(() => many.close());
    await put(many, key());
    assert.equal(source.asked, 1);
    await assert.rejects(NativeClient.connect({ host: "127.0.0.1", port, tls: false }), /either token or apiKey/);
  });

  await context.test("native: a change stream outlives the token", async (t) => {
    const source = tokens(ENDING);
    const db = new Db(reconnecting(t, source.ask));
    const stream = await db.watchStarted(shelves);
    await sleep(LAPSE); // the server ends the stream with 401
    const id = key();
    await put(other, id);
    const first = await stream.next();
    assert.match(String(first.value?.path), new RegExp(id));
    await stream.close();
    assert.equal(source.asked, 2);
  });
});
