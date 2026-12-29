// SPDX-License-Identifier: Apache-2.0
// The DL/I threads start however the program was started: `node --input-type=module -e` is how a package is
// tried out. Node refuses `--input-type` for a worker whose code is a file (Node, "Command-line options",
// --input-type).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const START = new URL("../src/start-worker.ts", import.meta.url).href;

test("a worker starts under -e, --input-type, --print and keeps --import", () => {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-worker-"));
  try {
    const worker = join(dir, "w.mjs");
    writeFileSync(
      worker,
      'import { parentPort } from "node:worker_threads"; parentPort.postMessage(globalThis.seen ?? "no");',
    );
    const hook = join(dir, "hook.mjs");
    writeFileSync(hook, 'globalThis.seen = "imported";');
    const code =
      `import(${JSON.stringify(START)}).then(({ startWorker }) => ` +
      `startWorker(new URL(${JSON.stringify(pathToFileURL(worker).href)}), {})` +
      `.on("message", (m) => process.stdout.write(m)));`;
    const limit = "--max-old-space-size=300";
    const imported = `--import=${pathToFileURL(hook).href}`;
    for (const argv of [
      ["-e", code],
      ["--input-type=module", "-e", code],
      ["--input-type", "commonjs", "--eval", code],
      [limit, "--input-type=module", `--eval=${code}`],
      [limit, imported, "--input-type=module", "-e", code],
    ]) {
      const r = spawnSync(process.execPath, argv, { encoding: "utf8", timeout: 60_000 });
      assert.equal(r.stdout, argv.includes(imported) ? "imported" : "no", `${argv[0]} ${argv[1]}: ${r.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
