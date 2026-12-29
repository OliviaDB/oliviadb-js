// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#315: the package works from a CommonJS project (the NestJS CLI default):
// `require` finds the `/native`, `/dsl`, `/schema` and `/testing` subpaths at run time, and the
// declarations resolve under `module: commonjs` with `moduleResolution: node10` (through
// `typesVersions`) and under `module: node16` in a `"type": "commonjs"` package (through the
// `require` condition of `exports`). Needs the built package (`npm run build`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));

function project(): string {
  assert.ok(existsSync(join(pkg, "dist", "cjs", "index.js")), "dist/cjs is missing: run `npm run build` first");
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-cjs-"));
  mkdirSync(join(dir, "node_modules", "@olivia-db"), { recursive: true });
  symlinkSync(pkg, join(dir, "node_modules", "@olivia-db", "client"), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "consumer", type: "commonjs" }));
  return dir;
}

const USES = `
import { OliviaDbClient } from "@olivia-db/client";
import { NativeClient, ReconnectingNativeClient } from "@olivia-db/client/native";
import { Db, Path, enc } from "@olivia-db/client/dsl";
import { schema } from "@olivia-db/client/schema";
import { EntityDb } from "@olivia-db/client/model";
import { RUNTIME_ABI, VERSION } from "@olivia-db/client/v2";
export const names = [
  OliviaDbClient,
  NativeClient,
  ReconnectingNativeClient,
  Db,
  Path,
  enc,
  schema,
  EntityDb,
  VERSION,
  RUNTIME_ABI,
];
// A reconnecting client is a NativeConn: the documented production setup compiles without a cast.
export const make = (conn: ReconnectingNativeClient): Db => new Db(conn);
`;

test("a CommonJS project can require every subpath", () => {
  const pkgVersion = (JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string }).version;
  const dir = project();
  try {
    writeFileSync(
      join(dir, "main.cjs"),
      `const c = require("@olivia-db/client");
const n = require("@olivia-db/client/native");
const d = require("@olivia-db/client/dsl");
const s = require("@olivia-db/client/schema");
const t = require("@olivia-db/client/testing");
const m = require("@olivia-db/client/model");
const v2 = require("@olivia-db/client/v2");
const ok = [c.OliviaDbClient, n.NativeClient, n.ReconnectingNativeClient, d.Db, d.Path, d.enc, s.schema, t, m.EntityDb]
  .every((x) => typeof x === "function" || typeof x === "object");
if (!ok || d.enc("a b") !== "a%20b" || d.Path.root("Customer").level("*").text !== "Customer/*") process.exit(3);
if (v2.VERSION !== ${JSON.stringify(pkgVersion)} || v2.RUNTIME_ABI !== 2) process.exit(4);
console.log("ok");
`,
    );
    const out = execFileSync(process.execPath, ["main.cjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(out.trim(), "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [name, options] of [
  ["commonjs with moduleResolution node10", { module: "commonjs", moduleResolution: "node10" }],
  ["node16 in a commonjs package", { module: "node16", moduleResolution: "node16" }],
] as const) {
  test(`the declarations resolve under ${name}`, () => {
    const dir = project();
    try {
      writeFileSync(join(dir, "uses.ts"), USES);
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            ...options,
            // TypeScript 6 wants node10, which such a consumer still uses, to be asked for by name.
            ...(options.moduleResolution === "node10" ? { ignoreDeprecations: "6.0" } : {}),
            target: "ES2022",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            esModuleInterop: true,
            types: [],
          },
          files: ["uses.ts"],
        }),
      );
      execFileSync(process.execPath, [tsc, "-p", dir], { encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
