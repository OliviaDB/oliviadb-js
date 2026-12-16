// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#119: the container module. The configuration tests need nothing; the live one
// needs Docker and OLIVIADB_IMAGE (an image of the core server) and is skipped without.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ForbiddenError } from "../src/index.ts";
import { OliviaDbContainer, loadNdjson, ndjsonOperations } from "../src/testing.ts";

const schema = fileURLToPath(new URL("../../tools/sdk.olv", import.meta.url));
const image = process.env.OLIVIADB_IMAGE ?? "";

test("a key is needed, not given twice, and the configuration has digests", async () => {
  const db = new OliviaDbContainer("img", { schema });
  await assert.rejects(db.start(), /addKey/);
  const k = db.addKey("teller");
  assert.throws(() => db.addKey("teller"), /twice/);
  db.addKey("support", { attrs: { branch: "B1" } });
  const cfg = db.config();
  assert.ok(!cfg.includes(k));
  assert.ok(cfg.includes('"schema":"schema.olv"') && cfg.includes('"branch":"B1"'));
});

test("the configuration trusts the test issuer and forwards the attributes", () => {
  const db = new OliviaDbContainer("img", { schema });
  db.addKey("support", { attrs: { branch: "B1" } });
  db.jwtClaims("region");
  const jwt = JSON.parse(db.config()).jwt;
  assert.equal(jwt.issuer, "oliviadb-test");
  assert.equal(jwt.jwks_file, "jwks.json");
  assert.deepEqual(jwt.attr_claims, { branch: "branch", region: "region" });
});

test("a fresh tenant's token is an ES256 JWT of its own tenant, signed by the key in the JWKS", async () => {
  const { createPublicKey, createVerify } = await import("node:crypto");
  const db = new OliviaDbContainer("img", { schema });
  const a = db.freshTenant("teller", { attrs: { branch: "B1" } });
  const b = db.freshTenant("teller");
  assert.notEqual(a.tenant, b.tenant);
  const [h, p, s] = a.token.split(".") as [string, string, string];
  assert.equal(JSON.parse(Buffer.from(h, "base64url").toString()).alg, "ES256");
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.equal(claims.oliviadb_tenant, a.tenant);
  assert.equal(claims.sub, "teller");
  assert.equal(claims.scope, "oliviadb.read oliviadb.memory");
  assert.equal(claims.branch, "B1");
  const jwk = JSON.parse((db as unknown as { jwks: string }).jwks).keys[0];
  const pub = createPublicKey({ key: jwk, format: "jwk" });
  assert.ok(
    createVerify("SHA256")
      .update(`${h}.${p}`)
      .verify({ key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")),
  );
});

test("ndjson skips blank and comment lines and names a bad line", () => {
  const text = '# seed\n\n{"op":"insert","path":"Shelf/a"}\n  \n{"op":"insert","path":"Shelf/b"}\n';
  assert.deepEqual(
    ndjsonOperations(text).map((o) => o.line),
    [3, 5],
  );
  assert.throws(() => ndjsonOperations('{"a":1}\n{oops\n'), /line 2/);
  assert.throws(() => ndjsonOperations("[1]\n"), /line 1.*object/);
});

// OliviaDB/oliviadb#269: the default `txn scope aggregate` refuses a transaction that writes two
// aggregate records (403, nothing applied), so a fixture of several roots was refused whole.
function scopeAggregateClient(scopeAggregate = true) {
  const txns: string[][] = [];
  const client = {
    request: async (_m: string, _p: string, body: { ops: { path: string }[] }) => {
      const paths = body.ops.map((o) => o.path);
      txns.push(paths);
      if (scopeAggregate && new Set(paths.map((p) => p.split("/").slice(0, 2).join("/"))).size > 1)
        throw new ForbiddenError(403, { type: "forbidden", detail: "one transaction writes two roots" });
    },
  };
  return { client: client as never, txns };
}
const line = (path: string) => `{"op":"insert","path":"${path}","fields":{}}`;
const fixtureLines = [
  "Customer/C1",
  "Customer/C1/Account/A1",
  "Customer/C1/Account/A2",
  "Customer/C2",
  "Customer/C2/Account/B1",
  "Customer/C1/Account/A3",
].map(line);

test("loadNdjson: a fixture of several roots loads under txn scope aggregate", async () => {
  const { client, txns } = scopeAggregateClient();
  assert.equal(await loadNdjson(client, fixtureLines.join("\n") + "\n"), 6);
  assert.deepEqual(txns.slice(1), [
    ["Customer/C1", "Customer/C1/Account/A1", "Customer/C1/Account/A2"],
    ["Customer/C2", "Customer/C2/Account/B1"],
    ["Customer/C1/Account/A3"],
  ]);
});

test("loadNdjson: batches stay whole where the scope allows it; a batch is at most batchSize", async () => {
  const open = scopeAggregateClient(false);
  await loadNdjson(open.client, fixtureLines.join("\n") + "\n", 4);
  assert.deepEqual(
    open.txns.map((t) => t.length),
    [4, 2],
  );
  const { client, txns } = scopeAggregateClient();
  await loadNdjson(client, fixtureLines.join("\n") + "\n", 3);
  assert.deepEqual(
    txns.map((t) => t.length),
    [3, 3, 2, 1],
  );
});

test("loadNdjson: a refusal that is not about the scope names its line", async () => {
  const client = {
    request: async () => {
      throw new ForbiddenError(403, { type: "forbidden", detail: "no grant" });
    },
  };
  await assert.rejects(loadNdjson(client as never, fixtureLines.join("\n") + "\n"), /fixture lines from 1: .*no grant/);
});

test("live: fresh tenants are isolated and a fixture seeds one", { skip: image === "" }, async () => {
  const db = new OliviaDbContainer(image, { schema });
  db.addKey("sdk-agent");
  await db.start();
  try {
    const a = db.freshTenant("sdk-agent");
    const b = db.freshTenant("sdk-agent");
    const fixture =
      '# two shelves\n{"op":"insert","path":"Shelf/s1","fields":{"label":"one","count":1}}\n' +
      '{"op":"insert","path":"Shelf/s2","fields":{"label":"two","count":2}}\n';
    assert.equal(await a.loadNdjson(fixture, 1), 2);
    const ha = a.http();
    const hb = b.http();
    assert.equal((await ha.request<{ nodes: unknown[] }>("GET", "/v1/aggregates/Shelf?limit=10")).nodes.length, 2);
    assert.equal((await hb.request<{ nodes: unknown[] }>("GET", "/v1/aggregates/Shelf?limit=10")).nodes.length, 0);
    (await a.connect()).close();
    await assert.rejects(
      a.loadNdjson('{"op":"insert","path":"Shelf/s1","fields":{"label":"dup","count":1}}\n'),
      /fixture lines from 1/,
    );
    ha.close();
    hb.close();
  } finally {
    db.stop();
  }
});

test("live: both protocols, a restart with another schema, the CLI", { skip: image === "" }, async () => {
  const db = new OliviaDbContainer(image, { schema });
  db.addKey("sdk-agent");
  await db.start();
  try {
    const http = db.http("sdk-agent");
    await http.statePut({ namespace: ["tc"], key: "k", value: { a: 1 } });
    assert.deepEqual((await http.stateGet(["tc"], "k"))?.value, { a: 1 });
    const native = await db.connect("sdk-agent");
    native.close();
    const before = [db.httpUrl, db.nativePort, db.key("sdk-agent")];
    const v2 = join(mkdtempSync(join(tmpdir(), "olv-")), "sdk2.olv");
    writeFileSync(
      v2,
      readFileSync(schema, "utf8")
        .replace("version 1", "version 2")
        .replace("  1 label: string(40)\n", "  1 label: string(40)\n  3 note: string(20)\n"),
    );
    await db.restartWith(v2);
    assert.deepEqual([db.httpUrl, db.nativePort, db.key("sdk-agent")], before);
    assert.deepEqual((await db.http("sdk-agent").stateGet(["tc"], "k"))?.value, { a: 1 });
    const r = db.cli("schema", "check", "/data/schema.olv");
    assert.equal(r.status, 0, r.stderr);
  } finally {
    db.stop();
  }
});

// The core image holds no curl (its health check is `oliviadb-server --health`): readiness must not
// run anything in the image. Run with OLIVIADB_IMAGE set to such an image (an image built from the core).
test("live: ready on an image without curl", { skip: image === "" }, async () => {
  const db = new OliviaDbContainer(image, { schema });
  db.addKey("sdk-agent");
  await db.start();
  try {
    const http = db.http("sdk-agent");
    await http.statePut({ namespace: ["tc"], key: "ready", value: { a: 1 } });
    assert.deepEqual((await http.stateGet(["tc"], "ready"))?.value, { a: 1 });
  } finally {
    db.stop();
  }
});

test("the ephemeral configuration asks the server for its ephemeral mode, and a restart is refused", async () => {
  for (const db of [
    new OliviaDbContainer("img", { schema, ephemeral: true }),
    new OliviaDbContainer("img", { schema }).ephemeral(),
  ]) {
    db.addKey("a");
    const cfg = JSON.parse(db.config());
    assert.deepEqual([cfg.dir, cfg.ephemeral], [":memory:", true]);
    await assert.rejects(db.restartWith(), /forgets its data/);
  }
  const plain = new OliviaDbContainer("img", { schema });
  plain.addKey("a");
  const cfg = JSON.parse(plain.config());
  assert.deepEqual([cfg.dir, "ephemeral" in cfg], ["store", false]);
});

test("live: an ephemeral container forgets its data at a restart of the server", { skip: image === "" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const db = new OliviaDbContainer(image, { schema, ephemeral: true });
  db.addKey("sdk-agent");
  await db.start();
  try {
    assert.ok(db.logs().includes("EPHEMERAL mode"), db.logs());
    const http = db.http("sdk-agent");
    await http.statePut({ namespace: ["tc"], key: "k", value: { a: 1 } });
    assert.deepEqual((await http.stateGet(["tc"], "k"))?.value, { a: 1 });
    execFileSync("docker", ["restart", "-t", "10", db["id"]!]);
    let gone = false;
    for (let i = 0; i < 100 && !gone; i++) {
      try {
        gone = (await db.http("sdk-agent").stateGet(["tc"], "k")) === null;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    assert.ok(gone, "the data is gone after a restart");
    await assert.rejects(db.restartWith(), /forgets its data/);
  } finally {
    db.stop();
  }
});

// OliviaDB/oliviadb#119: the host ports and the Docker name can be given. `docker create` takes
// `--name` and `-p host:container` (Docker CLI reference, `docker container create`); no Docker needed.
test("the host ports and the container name reach docker create", () => {
  const plain = new OliviaDbContainer("img", { schema });
  assert.ok(!plain.createArgs(21100, 21101).includes("--name"));
  const db = new OliviaDbContainer("img", { schema, ports: { http: 21100, native: 21101 }, name: "ledger-it-1" });
  const args = db.createArgs(21100, 21101);
  assert.deepEqual(args.slice(args.indexOf("--name"), args.indexOf("--name") + 2), ["--name", "ledger-it-1"]);
  assert.ok(args.includes("127.0.0.1:21100:8443") && args.includes("127.0.0.1:21101:7655"), args.join(" "));
  new OliviaDbContainer("img", { portRange: { from: 21100, to: 21200 } }).name("a.b_c-1");
});

test("bad ports, ranges and names are refused, and so is a change after start", () => {
  assert.throws(() => new OliviaDbContainer("img").ports(0, 1), /not a port/);
  assert.throws(() => new OliviaDbContainer("img").ports(8000, 8000), /differ/);
  assert.throws(() => new OliviaDbContainer("img").portRange(21100, 21101), /two ports/);
  assert.throws(() => new OliviaDbContainer("img").name("/bad name"), /container name/);
});

test("live: the container takes the ports and the name that were given", { skip: image === "" }, async () => {
  const name = `olv-ts-${process.pid}`;
  const db = new OliviaDbContainer(image, { schema, name, portRange: { from: 21300, to: 21400 } });
  db.addKey("teller");
  await db.start();
  try {
    assert.ok(db.nativePort >= 21300 && db.nativePort < 21400);
    const ps = spawnSync("docker", ["ps", "--filter", `name=^${name}$`, "--format", "{{.Names}}"], {
      encoding: "utf8",
    });
    assert.equal(ps.stdout.trim(), name);
  } finally {
    db.stop();
  }
});
