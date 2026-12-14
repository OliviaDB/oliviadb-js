// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#116: `listInclude` reads a page and the distinct targets of a reference field
// in one listing and one batch read at the listing's version (spec native-protocol.md 4.4), and a
// target that fails fails alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, NotFoundError } from "../src/index.ts";
import { Db, Path, Ref, V, CollPath, type CanGet, type CanList } from "../src/dsl.ts";

const item = {
  type: "Item",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: { owner: { name: "owner", conv: V.ref(), required: true } },
  writable: [],
  children: {},
  decl: { owner: { name: "owner", conv: V.ref(), required: true } },
} as never;
const owner = {
  type: "Owner",
  layout: "sha256:00",
  numbered: [],
  key: { id: { name: "id", conv: V.str, required: true } },
  twin: false,
  fields: { name: { name: "name", conv: V.str, required: true } },
  writable: [],
  children: {},
  decl: { name: { name: "name", conv: V.str, required: true } },
} as never;

const node = (type: string, id: string, fields: object) => ({
  path: `${type}/${id}`,
  type,
  layout: "sha256:00",
  key: { id },
  fields,
});

test("listInclude reads the distinct targets in one batch at the listing's version", async () => {
  const sent: { url: string; body?: { paths: string[]; as_of?: string } }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    sent.push({ url: u, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const answer = u.includes(":batchGet")
      ? {
          version: 7,
          results: [
            { path: "Owner/o1", status: 200, node: node("Owner", "o1", { name: "Ada" }) },
            { path: "Owner/o2", status: 404, error: { type: "not-found", detail: "gone" } },
          ],
        }
      : {
          version: 7,
          nodes: [
            node("Item", "a", { owner: "o1" }),
            node("Item", "b", { owner: "o1" }),
            node("Item", "c", { owner: "" }),
            node("Item", "d", { owner: "o2" }),
          ],
        };
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const items = new CollPath(Path.root("Item"), item) as unknown as CanList<{
    id: string;
    owner: Ref<{ name: string }>;
  }>;
  const of = (r: Ref<{ name: string }>) =>
    ({ path: Path.root("Owner").level(r.text), type: owner }) as unknown as CanGet<{ name: string }>;
  const got = await db.listInclude(items, (i) => i.owner, of);
  assert.equal(sent.length, 2, "one listing and one batch, not a read per item");
  assert.deepEqual(sent[1].body?.paths, ["Owner/o1", "Owner/o2"], "distinct, unset references left out");
  assert.equal(sent[1].body?.as_of, "7", "read at the listing's version");
  assert.equal(got.page.nodes.length, 4);
  assert.equal(got.get(got.page.nodes[0].owner)?.name, "Ada");
  assert.equal(got.get(got.page.nodes[3].owner), undefined);
  assert.ok(got.failed.get("o2") instanceof NotFoundError);
});
