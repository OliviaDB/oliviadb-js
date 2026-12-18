// SPDX-License-Identifier: Apache-2.0
// Against a real oliviadb-server named by OLIVIADB_SERVER_URL and OLIVIADB_API_KEY: Mastra's Memory over
// OliviaDBMemoryStorage (threads, messages, pagination, includes, working memory) across
// storage objects, and a concurrent change reported instead of lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OliviaDbClient } from "@olivia-db/client";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { OliviaDBMemoryStorage, OliviaDbConflictError } from "../src/index.ts";
import { memory, text } from "../examples/assistant.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";
const client = () => new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });

test("threads and messages through Mastra Memory, across instances", { skip }, async () => {
  const root = ["mastra-test", randomUUID()];
  const m = memory(client(), root);
  const t = await m.createThread({ resourceId: "u1", title: "Order", metadata: { channel: "web" } });
  const base = Date.now() - 10_000;
  await m.saveMessages({
    messages: [0, 1, 2, 3, 4].map((i) =>
      text(`m${i}`, t.id, "u1", i % 2 ? "assistant" : "user", `message ${i}`, base + i * 1000),
    ),
  });
  const m2 = memory(client(), root); // another process
  const got = await m2.getThreadById({ threadId: t.id });
  assert.equal(got?.title, "Order");
  assert.deepEqual(got?.metadata, { channel: "web" });
  const r = await m2.recall({ threadId: t.id });
  assert.deepEqual(
    r.messages.map((x: any) => x.id),
    ["m0", "m1", "m2", "m3", "m4"],
  );
  // Paging as Mastra's own in-memory storage pages the same thread.
  const page = await m2.recall({ threadId: t.id, perPage: 2, page: 1 });
  const ref = new Memory({ storage: new InMemoryStore(), options: { lastMessages: 10 } });
  const rt = await ref.createThread({ resourceId: "u1", threadId: t.id, title: "Order" });
  await ref.saveMessages({
    messages: [0, 1, 2, 3, 4].map((i) =>
      text(`m${i}`, rt.id, "u1", i % 2 ? "assistant" : "user", `message ${i}`, base + i * 1000),
    ),
  });
  const refPage = await ref.recall({ threadId: rt.id, perPage: 2, page: 1 });
  assert.deepEqual(
    page.messages.map((x: any) => x.id),
    refPage.messages.map((x: any) => x.id),
  );
  assert.equal(page.messages.length, 2);
  const threads = await m2.listThreads({ filter: { resourceId: "u1" } });
  assert.equal(threads.total, 1);
  await m2.updateThread({ id: t.id, title: "Order 1234", metadata: { channel: "web", priority: "high" } });
  assert.equal((await m.getThreadById({ threadId: t.id }))?.title, "Order 1234");
  await m2.deleteMessages(["m4"]);
  assert.deepEqual(
    (await m.recall({ threadId: t.id })).messages.map((x: any) => x.id),
    ["m0", "m1", "m2", "m3"],
  );
  await m.deleteThread(t.id);
  assert.equal(await m2.getThreadById({ threadId: t.id }), null);
});

test("storage domain: includes with context, resources, conflicts", { skip }, async () => {
  const root = ["mastra-test", randomUUID()];
  const s = new OliviaDBMemoryStorage(client(), root);
  const now = new Date();
  await s.saveThread({
    thread: { id: "t1", resourceId: "u1", title: "a", createdAt: now, updatedAt: now, metadata: {} },
  });
  await s.saveThread({
    thread: { id: "t2", resourceId: "u1", title: "b", createdAt: now, updatedAt: now, metadata: {} },
  });
  const base = Date.now() - 10_000;
  await s.saveMessages({ messages: [0, 1, 2].map((i) => text(`a${i}`, "t1", "u1", "user", `a${i}`, base + i)) });
  await s.saveMessages({ messages: [0, 1, 2].map((i) => text(`b${i}`, "t2", "u1", "user", `b${i}`, base + 100 + i)) });
  // Messages of t2 plus a1 of t1 with one message of context on each side.
  const r = await s.listMessages({
    threadId: "t2",
    include: [{ id: "a1", withPreviousMessages: 1, withNextMessages: 1 }],
  });
  assert.deepEqual(
    r.messages.map((m: any) => m.id),
    ["a0", "a1", "a2", "b0", "b1", "b2"],
  );
  await s.updateResource({ resourceId: "u1", workingMemory: "# Profile\n- name: Ada" });
  assert.equal(
    (await new OliviaDBMemoryStorage(client(), root).getResourceById({ resourceId: "u1" }))?.workingMemory,
    "# Profile\n- name: Ada",
  );
  // A change made elsewhere between this object's load and write is reported.
  const a = new OliviaDBMemoryStorage(client(), root);
  const orig = (a as any).persist.bind(a);
  (a as any).persist = async () => {
    await new OliviaDBMemoryStorage(client(), root).updateThread({ id: "t1", title: "changed elsewhere" });
    return orig();
  };
  await assert.rejects(a.updateThread({ id: "t1", title: "mine" }), OliviaDbConflictError);
  assert.equal((await s.getThreadById({ threadId: "t1" }))?.title, "changed elsewhere");
});

test("parallel saveMessages from several storage objects all land (a conflict is retried)", { skip }, async () => {
  // OliviaDB/oliviadb#167: 4 of 10 parallel saves into one thread got OliviaDbConflictError.
  const root = ["mastra-retry", randomUUID()];
  const now = new Date();
  await new OliviaDBMemoryStorage(client(), root).saveThread({
    thread: { id: "t1", resourceId: "u1", title: "a", createdAt: now, updatedAt: now, metadata: {} },
  });
  const n = 10;
  await Promise.all(
    Array.from({ length: n }, (_, i) =>
      new OliviaDBMemoryStorage(client(), root).saveMessages({
        messages: [text(`p${i}`, "t1", "u1", "user", `parallel ${i}`, Date.now() + i)],
      }),
    ),
  );
  const got = await new OliviaDBMemoryStorage(client(), root).listMessages({ threadId: "t1", perPage: false });
  assert.deepEqual(got.messages.map((m: any) => m.id).sort(), Array.from({ length: n }, (_, i) => `p${i}`).sort());
});

test("more rows than a page of the server, read back by a new instance", { skip }, async () => {
  // 2,500 messages: more than a page of the server holds (1000, spec server-limits.md 9).
  const root = ["mastra-many", randomUUID()];
  const s = new OliviaDBMemoryStorage(client(), root);
  const now = new Date();
  await s.saveThread({
    thread: { id: "t1", resourceId: "u1", title: "a", createdAt: now, updatedAt: now, metadata: {} },
  });
  const base = Date.now() - 100_000;
  const ids = Array.from({ length: 2500 }, (_, i) => `m${String(i).padStart(4, "0")}`);
  await s.saveMessages({ messages: ids.map((id, i) => text(id, "t1", "u1", "user", id, base + i)) });
  const r = await new OliviaDBMemoryStorage(client(), root).listMessages({ threadId: "t1", perPage: false });
  assert.deepEqual(
    r.messages.map((m: any) => m.id),
    ids,
  );
});

test("pending signals are kept in OliviaDB, across storage objects (OliviaDB/oliviadb#405)", { skip }, async () => {
  // Mastra's InMemoryMemory defines the behaviour (supportsPendingSignals is true): a signal
  // enqueued through one storage object is listed by another, and a later operation does not
  // drop it.
  const root = ["mastra-test", randomUUID()];
  const a = new OliviaDBMemoryStorage(client(), root);
  const b = new OliviaDBMemoryStorage(client(), root);
  await a.saveThread({
    thread: { id: "s", resourceId: "u", title: "s", createdAt: new Date(), updatedAt: new Date() },
  });
  const message = {
    id: randomUUID(),
    threadId: "s",
    resourceId: "u",
    role: "user",
    type: "v2",
    createdAt: new Date(),
    content: { format: 2, parts: [{ type: "text", text: "signal" }], metadata: { signal: { type: "user-message" } } },
  } as any;
  await a.enqueuePendingSignal({ message });
  assert.equal((await b.listPendingSignals({ threadId: "s" })).length, 1);
  await a.getThreadById({ threadId: "s" });
  assert.equal((await a.listPendingSignals({ threadId: "s" })).length, 1);
  await a.setSignalRun({ threadId: "s", runId: "r1" });
  assert.equal(await b.getSignalRun({ threadId: "s" }), "r1");
});
