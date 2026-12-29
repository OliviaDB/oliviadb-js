// SPDX-License-Identifier: Apache-2.0
// What a client says in a request header reaches the embedded engine or the request is refused: an
// idempotency key of a one-node write answers in process as it answers over HTTP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { OliviaDbClient } from "@olivia-db/client";
import { ModelServer, skip as noServer } from "../../oliviadb-client/test/model-server.ts";
import { Embedded, available } from "../src/index.ts";

const SCHEMA = `schema keys version 1
aggregate Account {
  key id: string(36)
  1 balance: int64
  2 note: string(8) optional
  child Posting [seq: int64 auto per_parent] unique {
    1 amount: int64
  }
}
profile app for service "app" {
  consistency strong
  txn scope aggregate
  idempotency keep 1d
  get Account/{id}/**
  insert Account
  update Account/{id} fields(balance)
  insert Account/{id}/Posting
  delete Account/{id}/Posting/{seq}
}
`;

const required = process.env.OLIVIADB_REQUIRE_EMBEDDED === "1";
const skip = !required && !available() ? "the embedded library is not found (OLIVIADB_EMBEDDED_LIB)" : false;

type Keyed = {
  requestKeyed<T>(method: string, path: string, body: object, key: string): Promise<T>;
  request<T>(method: string, path: string, body?: object): Promise<T>;
};

/** What a caller sees of a write, without the version. */
async function answer(c: Keyed, method: string, path: string, body: object, key: string): Promise<unknown> {
  try {
    const a = await c.requestKeyed<Record<string, unknown>>(method, path, body, key);
    delete a.version;
    return a;
  } catch (e) {
    const p = e as { status: number; name: string };
    return { refused: p.name, status: p.status };
  }
}

/** Every method of a one-node write that has a body, under a key, sent twice; then the refusals. */
async function story(c: Keyed, id: string): Promise<unknown[]> {
  const root = `/v1/aggregates/Account/${id}`;
  const out: unknown[] = [];
  const steps: [string, string, object, string][] = [
    ["POST", root, { fields: { balance: 0 } }, `${id}-open`],
    ["POST", `${root}/Posting/+`, { fields: { amount: 5 }, returning: true }, `  ${id} /&=?#%+'";\t`],
    ["PATCH", root, { add: { balance: 10 } }, `${id}-add`.padEnd(255, "k")],
  ];
  for (const [method, path, body, key] of steps) {
    out.push(await answer(c, method, path, body, key), await answer(c, method, path, body, key));
  }
  out.push(await answer(c, "PATCH", root, { add: { balance: 11 } }, `${id}-add`.padEnd(255, "k")));
  out.push(await answer(c, "PATCH", root, { fields: { note: "x" } }, `${id}-note`));
  out.push(await c.request<{ fields: unknown }>("GET", root).then((a) => a.fields));
  return out;
}

test("a repeat under a key writes once, also after a reopen of the directory", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "olv-keys-"));
  const path = "/v1/aggregates/Account/kept";
  const body = { add: { balance: 10 } };
  try {
    let db = await Embedded.openAt(dir, SCHEMA);
    let c = db.client("t", "app");
    await c.request("POST", path, { fields: { balance: 0 } });
    const first = await c.requestKeyed<{ replayed: boolean }>("PATCH", path, body, "kept-1");
    await db.close();
    db = await Embedded.openAt(dir, SCHEMA);
    c = db.client("t", "app");
    const again = await c.requestKeyed<{ replayed: boolean }>("PATCH", path, body, "kept-1");
    assert.deepEqual([first.replayed, again.replayed], [false, true]);
    assert.equal((await c.request<{ fields: { balance: number } }>("GET", path)).fields.balance, 10);
    await db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a header the engine cannot take is refused, and no message holds a key", { skip }, async () => {
  const store = Embedded.open(SCHEMA);
  try {
    const c = store.client("t", "app");
    for (const header of ["If-Match", "OliviaDB-On-Behalf-Of"]) {
      await assert.rejects(c.requestText("GET", "/v1/aggregates/Account/a", undefined, { [header]: "x" }), (e) =>
        String(e).includes(header),
      );
    }
    const key = `secret-${randomUUID()}`;
    await c.requestKeyed("POST", "/v1/aggregates/Account/q", { fields: { balance: 0 } }, key);
    await assert.rejects(
      c.requestKeyed("PATCH", "/v1/aggregates/Account/q", { fields: { note: "x" } }, key),
      (e) => !`${String(e)} ${JSON.stringify(e)}`.includes(key),
    );
  } finally {
    store.close();
  }
});

test("every answer is the one over HTTP", { skip: skip || noServer }, async () => {
  const server = await ModelServer.start(SCHEMA);
  const store = Embedded.open(SCHEMA);
  try {
    const id = randomUUID();
    const http = await story(new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" }), id);
    const inProcess = await story(store.client("t", "app"), id);
    assert.deepEqual(inProcess, http);
    assert.deepEqual(http.at(-1), { balance: 10, note: null });
  } finally {
    store.close();
    await server.close();
  }
});
