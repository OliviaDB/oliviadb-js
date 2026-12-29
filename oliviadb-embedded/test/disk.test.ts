// SPDX-License-Identifier: Apache-2.0
// The database on disk (core docs/embedded-database.md): what is acknowledged is there after a reopen
// and after `kill -9`, one holder at a time, refusals that say why, calls off the event loop.
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import assert from "node:assert/strict";
import { ForbiddenError } from "@olivia-db/client";
import { Embedded, EmbeddedError, available, type DatabaseClient } from "../src/index.ts";

const SCHEMA = `schema ledger version 1
aggregate Shelf {
  key id: string(8)
  1 count: int32
}
profile svc for service "svc" {
  txn scope cross
  get Shelf/{id}
  insert Shelf
  watch Shelf
}
`;

const required = process.env.OLIVIADB_REQUIRE_EMBEDDED === "1";
const skip = !required && !available() ? "the embedded library is not found (OLIVIADB_EMBEDDED_LIB)" : false;
const SOURCE = new URL("../src/index.ts", import.meta.url).href;

async function inNewDirectory(f: (dir: string, parent: string) => Promise<void>): Promise<void> {
  const parent = mkdtempSync(join(tmpdir(), "olv-js-disk-"));
  try {
    await f(join(parent, "db"), parent);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

const insert = (c: DatabaseClient, id: string, count = 1): Promise<unknown> =>
  c.request("POST", `/v1/aggregates/Shelf/${id}`, { fields: { count } });

async function there(c: DatabaseClient, id: string): Promise<boolean> {
  const a = await c.exchange("GET", `/v1/aggregates/Shelf/${id}`);
  assert.ok(a.status === 200 || a.status === 404, `${a.status} ${JSON.stringify(a.body)}`);
  return a.status === 200;
}

/** A module for a child process or a worker, with the library under test. */
const script = (body: string): string =>
  `import { Embedded } from ${JSON.stringify(SOURCE)};\nconst SCHEMA = ${JSON.stringify(SCHEMA)};\n${body}`;

test("what is written is there after a reopen", { skip }, () =>
  inNewDirectory(async (dir) => {
    const db = await Embedded.openAt(dir, SCHEMA, { mode: "create" });
    await insert(db.client("t", "svc"), "A1", 7);
    await db.close();
    await db.close();
    await assert.rejects(there(db.client("t", "svc"), "A1"), /the database is closed/);
    const again = await Embedded.openAt(dir, SCHEMA, { mode: "open", durability: "mayLoseDataOnPowerFailure" });
    assert.ok(await there(again.client("t", "svc"), "A1"));
    const changes = await again.client("t", "svc").request("GET", "/v1/changes?path=Shelf&from=now");
    assert.deepEqual(changes.changes, []);
    await again.close();
  }),
);

test("refusals are EmbeddedError and say why", { skip }, () =>
  inNewDirectory(async (dir) => {
    await assert.rejects(Embedded.openAt(dir, SCHEMA, { mode: "open" }), {
      name: "EmbeddedError",
      message: /there is no database/,
    });
    const db = await Embedded.openAt(dir, SCHEMA);
    await assert.rejects(Embedded.openAt(dir, SCHEMA), /in use/);
    await assert.rejects(Embedded.openAt(dir, "schema nothing", {}), EmbeddedError);
    await db.close();
    await assert.rejects(Embedded.openAt(dir, SCHEMA, { mode: "create" }), /there already/);
    await assert.rejects(Embedded.openAt(dir, SCHEMA, { mode: "append" as "open" }), TypeError);
  }),
);

test("a close waits for the calls made before it", { skip }, () =>
  inNewDirectory(async (dir) => {
    const db = await Embedded.openAt(dir, SCHEMA);
    const c = db.client("t", "svc");
    const writes = Array.from({ length: 40 }, (_, i) => insert(c, `A${i}`));
    const closed = db.close();
    await assert.rejects(insert(c, "B1"), /closed/);
    await Promise.all(writes);
    await closed;
    const again = await Embedded.openAt(dir, SCHEMA, { mode: "open" });
    for (let i = 0; i < 40; i++) assert.ok(await there(again.client("t", "svc"), `A${i}`));
    await again.close();
  }),
);

test("an ordinary client is no administrator; the administrator backs up", { skip }, () =>
  inNewDirectory(async (dir, parent) => {
    const db = await Embedded.openAt(dir, SCHEMA);
    await insert(db.client("t", "svc"), "A1");
    const erase = { subject: "A1" };
    await assert.rejects(db.client("t", "svc").request("POST", "/v1/admin/aggregates/erase", erase), ForbiddenError);
    const why = await db.admin().releaseHistory();
    assert.ok(why === null || typeof why === "string");
    await db.admin().backup(join(parent, "backup"));
    await db.close();
    await Embedded.restoreBackup(join(parent, "backup"), join(parent, "restored"));
    const restored = await Embedded.openAt(join(parent, "restored"), SCHEMA, { mode: "open" });
    assert.ok(await there(restored.client("t", "svc"), "A1"));
    await restored.close();
  }),
);

test("the calls run on the thread pool, not on the event loop", { skip }, () =>
  inNewDirectory(async (dir) => {
    // A pool of one thread, busy with a slow hash queued first: a call that runs on the pool cannot be
    // answered before the hash is done.
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        script(`
          import { pbkdf2 } from "node:crypto";
          const db = await Embedded.openAt(process.argv[1], SCHEMA);
          const order = [];
          pbkdf2("a", "b", 2_000_000, 64, "sha512", () => order.push("hash"));
          await db.client("t", "svc").exchange("GET", "/v1/aggregates/Shelf/A1").then(() => order.push("call"));
          await db.close();
          console.log(order.join());
        `),
        dir,
      ],
      { encoding: "utf8", env: { ...process.env, UV_THREADPOOL_SIZE: "1" }, timeout: 120_000 },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "hash,call");
  }),
);

test("a worker's database is its own, and is closed when the worker is terminated", { skip }, () =>
  inNewDirectory(async (dir) => {
    const code = script(`
      import { parentPort, workerData } from "node:worker_threads";
      const db = await Embedded.openAt(workerData, SCHEMA);
      await db.client("t", "svc").request("POST", "/v1/aggregates/Shelf/W1", { fields: { count: 1 } });
      parentPort.postMessage("written");
      setInterval(() => {}, 1000);
    `);
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`), { workerData: dir });
    await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
    await assert.rejects(Embedded.openAt(dir, SCHEMA), /in use/);
    await worker.terminate();
    const db = await Embedded.openAt(dir, SCHEMA, { mode: "open" });
    assert.ok(await there(db.client("t", "svc"), "W1"));
    await db.close();
  }),
);

test("another process is refused; a killed one loses no acknowledged write", { skip }, () =>
  inNewDirectory(async (dir) => {
    const writer = script(`
      const db = await Embedded.openAt(process.argv[1], SCHEMA);
      const c = db.client("t", "svc");
      for (let i = 0; ; i++) {
        const ops = ["a", "b"].map((h) => ({ op: "insert", path: "Shelf/" + process.argv[2] + i + h, fields: { count: i } }));
        await c.request("POST", "/v1/txn", { ops });
        process.stdout.write(i + "\\n");
      }
    `);
    let total = 0;
    for (const [round, wanted] of [1, 3, 17, 40, 90].entries()) {
      const tag = "abcde".charAt(round);
      const child = spawn(process.execPath, ["--input-type=module", "-e", writer, dir, tag], {
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 120_000,
      });
      let out = "";
      let refused: Promise<unknown> | undefined;
      await new Promise<void>((resolve) => {
        child.stdout.setEncoding("utf8").on("data", (text: string) => {
          out += text;
          if (out.split("\n").length > wanted && !refused) {
            refused = assert.rejects(Embedded.openAt(dir, SCHEMA), /in use/);
            void refused.finally(() => child.kill("SIGKILL")).catch(() => {});
          }
        });
        child.on("close", () => resolve());
      });
      assert.ok(refused, `round ${round}: the writer ended early`);
      await refused;
      const acked = out.split("\n").slice(0, -1).map(Number);
      const db = await Embedded.openAt(dir, SCHEMA, { mode: "open" });
      const c = db.client("t", "svc");
      for (const i of acked) assert.ok((await there(c, `${tag}${i}a`)) && (await there(c, `${tag}${i}b`)), `lost ${i}`);
      const next = acked.length;
      assert.equal(await there(c, `${tag}${next}a`), await there(c, `${tag}${next}b`), "torn");
      total += next;
      await db.close();
    }
    assert.ok(total >= 151, `${total}`);
  }),
);
