// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#311: a watch of a key "*" encoded as a literal (`%2A`) is refused: the server
// accepts it and nothing arrives. A wildcard level (`*`, what a pattern of generated code
// makes) is not refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";
import { Db, Path, WATCH, type CanWatch } from "../src/dsl.ts";

function watched(path: Path): CanWatch<unknown> {
  return { path, watchTypes: () => ({}) } as unknown as CanWatch<unknown> & { [WATCH]: unknown };
}

test("a literal %2A level is refused by watch and watchStream, a * level is not", async () => {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    sent.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
    return new Response(JSON.stringify({ changes: [], position: "p" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const db = new Db(new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k", fetch, retries: 0 }));
  const literal = watched(Path.root("Customer").level("*").child("Account").level("%2A").child("Posting"));
  await assert.rejects(db.watch(literal), /pattern/);
  await assert.rejects(db.watchStream(literal).next(), /pattern/);
  assert.equal(sent.length, 0, "nothing was sent");
  await db.watch(watched(Path.root("Customer").level("*").child("Account").level("*").child("Posting")));
  assert.equal(sent.length, 1);
});
