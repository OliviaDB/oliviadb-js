// SPDX-License-Identifier: Apache-2.0
// `ifVersion` of save, update and delete: write only if the node was not written since a version
// the caller read earlier (the ETag of a former request). The expected values follow from
// native-protocol.md 4.11 and from the writes each test makes.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OliviaDbClient } from "../src/index.ts";
import { aggregate, child, f, k, schema, t } from "../src/schema.ts";
import { AlreadyCommitted, ConcurrentUpdate, DuplicateWrite, EntityDb, entity, type Tx } from "../src/model.ts";
import { ModelServer, skip } from "./model-server.ts";

const loanNode = child("Loan", {
  key: [k("n", t.string(8))],
  unique: true,
  fields: { title: f(t.string(40)) },
  version: "version",
});
const memberNode = aggregate("Member", {
  key: [k("id", t.string(40))],
  fields: { name: f(t.string(40)) },
  children: { loans: loanNode },
  version: "version",
});
class Loan extends entity(loanNode) {}
class Member extends entity(memberNode) {}

const SHOP = schema("ifv", 1, {
  aggregates: [memberNode],
  profiles: [
    {
      name: "app",
      service: "app",
      settings: ["idempotency keep 1d", "txn scope cross max 8 records"],
      grants: [
        "get Member/{id}/**",
        "insert Member",
        "insert Member/{id}/Loan",
        "update Member/{id}",
        "update Member/{id}/Loan/{n}",
        "delete Member/{id}",
      ],
    },
  ],
});

async function world(db: EntityDb) {
  const id = randomUUID().replaceAll("-", "");
  const at = db.ref(Member, id);
  await db.insert(new Member({ id, name: "Ada" }));
  const load = () => db.repository(Member).get(at);
  // What a first request shows and hands out as its ETag.
  const etag = String((await load()).version);
  const otherWrites = async () => {
    const m = await load();
    m.name += "!";
    await db.save(m);
  };
  const writes: Record<string, (ifVersion: string) => Promise<unknown>> = {
    save: async (ifVersion) => {
      const m = await load();
      m.name = "Grace";
      return db.save(m, { ifVersion });
    },
    update: async (ifVersion) => {
      const m = await load();
      return db.update(m, new Member({ id, name: "Grace" }), { ifVersion });
    },
    delete: (ifVersion) => db.delete(at, { ifVersion }),
    "delete loaded": async (ifVersion) => db.delete(await load(), { ifVersion }),
  };
  return { id, at, etag, load, otherWrites, writes };
}

const refused = (status?: number) => (e: unknown) => {
  assert.ok(e instanceof ConcurrentUpdate, String(e));
  if (status) assert.equal(e.status, status);
  return true;
};

test("ifVersion of save, update and delete", { skip }, async (context: TestContext) => {
  const server = await ModelServer.start(SHOP.olv());
  context.after(() => server.close());
  const client = new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" });
  const db = await EntityDb.open(client, SHOP, [Member, Loan]);
  const names = Object.keys((await world(db)).writes);

  await context.test("a write of another node does not refuse", async () => {
    for (const name of names) {
      const w = await world(db);
      await world(db);
      await w.writes[name](w.etag);
    }
  });

  await context.test("a write of the node in between is a concurrent update", async () => {
    for (const name of names) {
      const w = await world(db);
      await w.otherWrites();
      await assert.rejects(w.writes[name](w.etag), refused(412), name);
      assert.equal((await w.load()).name, "Ada!");
    }
  });

  await context.test("a save that changes nothing is checked too", async () => {
    const w = await world(db);
    await db.save(await w.load(), { ifVersion: w.etag });
    await w.otherWrites();
    await assert.rejects(db.save(await w.load(), { ifVersion: w.etag }), refused());
  });

  await context.test("children and parents are separate nodes", async () => {
    const w = await world(db);
    await db.insertUnder(w.at, new Loan({ n: "1", title: "Emma" }));
    const m = await w.load();
    m.name = "Grace";
    await db.save(m, { ifVersion: w.etag });
    const loanAt = w.at.child(Loan, "1");
    const since = (await db.repository(Loan).get(loanAt)).version;
    await w.otherWrites();
    const loan = await db.repository(Loan).get(loanAt);
    loan.title = "Persuasion";
    await db.save(loan, { ifVersion: since });
  });

  await context.test("a version older than the server keeps is refused", async () => {
    for (const name of names) {
      const w = await world(db);
      await assert.rejects(w.writes[name]("1"), refused(410), name);
      assert.equal((await w.load()).name, "Ada");
    }
  });

  await context.test("a node deleted and made again is refused", async () => {
    const w = await world(db);
    await db.delete(w.at);
    await db.insert(new Member({ id: w.id, name: "Ada" }));
    for (const name of names) await assert.rejects(w.writes[name](w.etag), refused(412), name);
  });

  const rename =
    (w: Awaited<ReturnType<typeof world>>, ifVersion: string, runs: number[], between?: () => Promise<void>) =>
    async (tx: Tx) => {
      runs.push(1);
      const m = await tx.get(w.at);
      if (runs.length === 1) await between?.();
      m.name = "Grace";
      tx.save(m, { ifVersion });
    };

  await context.test("a retried transaction keeps the caller's version", async () => {
    const w = await world(db);
    const other = await world(db);
    const runs: number[] = [];
    await db.runTxn(async (tx) => {
      runs.push(1);
      await tx.get(other.at);
      const m = await tx.get(w.at);
      // A node the run read, not the one the version guards.
      if (runs.length === 1) await other.otherWrites();
      m.name = "Grace";
      tx.save(m, { ifVersion: w.etag });
    });
    assert.deepEqual([runs.length, (await w.load()).name], [2, "Grace"]);
  });

  await context.test("a run the version refuses is not repeated", async () => {
    const w = await world(db);
    await w.otherWrites();
    let runs: number[] = [];
    await assert.rejects(db.runTxn(rename(w, w.etag, runs)), refused());
    assert.equal(runs.length, 1);
    // Written while the first run was under way: the second run reads it and is still refused.
    runs = [];
    const since = String((await w.load()).version);
    await assert.rejects(db.runTxn(rename(w, since, runs, w.otherWrites)), refused());
    assert.deepEqual([runs.length, (await w.load()).name], [2, "Ada!!"]);
  });

  await context.test("a transaction that only checks, and a delete in one", async () => {
    const w = await world(db);
    const check = async (tx: Tx) => {
      tx.save(await tx.get(w.at), { ifVersion: w.etag });
    };
    await db.runTxn(check);
    await w.otherWrites();
    await assert.rejects(db.runTxn(check), refused());
    const remove = (ifVersion: string) => async (tx: Tx) => {
      tx.delete(w.at, { ifVersion });
    };
    await assert.rejects(db.runTxn(remove(w.etag)), refused());
    await db.runTxn(remove(String((await w.load()).version)));
  });

  await context.test("the same key again is already committed", async () => {
    const w = await world(db);
    const runs: number[] = [];
    const key = randomUUID();
    await db.runTxn(rename(w, w.etag, runs), { key });
    await assert.rejects(db.runTxn(rename(w, w.etag, runs), { key }), AlreadyCommitted);
    assert.equal(runs.length, 1);
  });

  await context.test("two saves of one object in one transaction", async () => {
    const w = await world(db);
    await assert.rejects(
      db.runTxn(async (tx) => {
        const m = await tx.get(w.at);
        m.name = "Grace";
        tx.save(m, { ifVersion: w.etag });
        tx.save(m, { ifVersion: w.etag });
      }),
      DuplicateWrite,
    );
    assert.equal((await w.load()).name, "Ada");
  });
});
