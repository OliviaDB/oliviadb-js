// SPDX-License-Identifier: Apache-2.0
// The serde of the saver reads what LangGraph for Python writes (OliviaDB/oliviadb#546): the type "null"
// (JsonPlusSerializer of checkpoint 1.2.3 throws "Unknown serialization type: null") and a clear message for
// "msgpack". The expected texts come from the issue's run against LangGraph.js 1.8.1 / checkpoint 1.2.3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "@olivia-db/client";
import { JsonPlusSerializer } from "@langchain/langgraph-checkpoint";
import { OliviaDBSaver } from "../src/index.ts";

const saver = () => new OliviaDBSaver(new OliviaDbClient({ baseUrl: "https://x.invalid", apiKey: "k" }));

test("the type null (Python's None) is read as null", async () => {
  assert.equal(await saver().serde.loadsTyped("null", new Uint8Array()), null);
});

test("the plain JSON types are read as before and writes are the inner serde's", async () => {
  const s = saver();
  assert.deepEqual(await s.serde.loadsTyped("json", Buffer.from('{"a":[1,null]}')), { a: [1, null] });
  const [t, b] = await s.serde.dumpsTyped({ a: [1, null] });
  assert.deepEqual([t, Buffer.from(b).toString()], ["json", '{"a":[1,null]}']);
  assert.deepEqual(await s.serde.loadsTyped("bytes", new Uint8Array([1, 2])), new Uint8Array([1, 2]));
});

test("msgpack is refused with a message that names JsonSerde", async () => {
  await assert.rejects(
    async () => saver().serde.loadsTyped("msgpack", new Uint8Array([1])),
    /Unknown serialization type: msgpack.*JsonSerde/s,
  );
});

test("a serde the caller gives is wrapped too", async () => {
  const s = new OliviaDBSaver(new OliviaDbClient({ baseUrl: "https://x.invalid", apiKey: "k" }), {
    serde: new JsonPlusSerializer(),
  });
  assert.equal(await s.serde.loadsTyped("null", new Uint8Array()), null);
});
