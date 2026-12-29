// SPDX-License-Identifier: Apache-2.0
// `OliviaDbServer` tries other ports when a chosen one is taken before the server binds it. The server
// here is a script that always says so.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OliviaDbServer } from "../src/testing.ts";

const skip = process.platform === "win32" ? "the stand-in server is a shell script" : false;

async function attempts(portRange: { from: number; to: number } | undefined, message: RegExp): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-ports-"));
  try {
    const runs = join(dir, "runs");
    const binary = join(dir, "server");
    writeFileSync(binary, `#!/bin/sh\necho run >> '${runs}'\necho 'fatal: Address already in use'\nexit 1\n`);
    chmodSync(binary, 0o755);
    await assert.rejects(OliviaDbServer.start({ binary, portRange }), message);
    return readFileSync(runs, "utf8").trim().split("\n").length;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("chosen ports are tried three times", { skip }, async () => {
  assert.equal(await attempts(undefined, /Address already in use/), 3);
});

test("a range of two ports fails at once", { skip }, async () => {
  assert.equal(await attempts({ from: 29992, to: 29993 }, /the range 29992-29993 you gave is in use/), 1);
});
