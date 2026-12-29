// SPDX-License-Identifier: Apache-2.0

/**
 * Tools for code-first schemas (schema.ts): emit the `.olv`, plan it against the deployed schema
 * with `oliviadb schema plan`, and the opt-in, development-only deploy. Node.js only.
 *
 * `oliviadb-schema MODULE [--out FILE] [--plan DEPLOYED]` loads MODULE (a `.ts` or `.js` file whose
 * default export, or export `schema`, is a Schema; Node.js 22.18 or later runs `.ts` as it is).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SchemaError, type Schema } from "./schema.ts";

/** The variable that switches the development-only deploy on. */
export const DEV_DEPLOY_ENV = "OLIVIADB_DEV_AUTO_DEPLOY";

/** `plan` refused the change, or the development deploy is off. */
export class DeployRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeployRefused";
  }
}

function cli(oliviadb?: string): string {
  return oliviadb ?? process.env.OLIVIADB_CLI ?? "oliviadb";
}

/**
 * `oliviadb schema plan` of the schema against a deployed file or store: exit code and text.
 *
 * @example
 * ```ts
 * import { schema } from "@olivia-db/client/schema";
 * import { plan } from "@olivia-db/client/schema/tools";
 * const s = schema("app", 1, { aggregates: [] });
 * const res = plan(s, "deployed.olv");
 * console.log(res.code, res.text);
 * ```
 */
export function plan(s: Schema, deployed: string, oliviadb?: string): { code: number; text: string } {
  const dir = mkdtempSync(join(tmpdir(), "olv-"));
  try {
    const file = join(dir, "new.olv");
    writeFileSync(file, s.olv());
    const r = spawnSync(cli(oliviadb), ["schema", "plan", file, "--against", deployed], { encoding: "utf8" });
    if (r.error) throw new Error(`oliviadb-schema: cannot run ${cli(oliviadb)} (set OLIVIADB_CLI): ${r.error.message}`);
    return { code: r.status ?? 1, text: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * DEVELOPMENT ONLY. Writes the schema to `target` (the file a development server names as its
 * `schema`) when `OLIVIADB_DEV_AUTO_DEPLOY=1` is set and the plan against the file already there
 * has no breaking change; throws DeployRefused otherwise. Returns whether it wrote.
 * Production goes through `oliviadb schema plan` and a reviewed deploy.
 */
export function deployDev(s: Schema, target: string, options: { oliviadb?: string } = {}): boolean {
  if (process.env[DEV_DEPLOY_ENV] !== "1") {
    throw new DeployRefused(`dev auto-deploy is off: set ${DEV_DEPLOY_ENV}=1 (development only)`);
  }
  if (existsSync(target)) {
    const p = plan(s, target, options.oliviadb);
    if (p.code !== 0) throw new DeployRefused(`schema plan refused the change:\n${p.text}`);
    if (readFileSync(target, "utf8") === s.olv()) return false;
  }
  writeFileSync(target, s.olv());
  return true;
}

const USAGE = "usage: oliviadb-schema MODULE [--out FILE] [--plan DEPLOYED]\n";

/** The command line: returns the exit code (0 ok, 1 failure, 2 usage, 3 schema/plan refused). */
export async function main(argv: string[]): Promise<number> {
  let module: string | undefined;
  let out: string | undefined;
  let planAgainst: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      process.stdout.write(USAGE);
      return 0;
    }
    if (a === "--out" || a === "--plan") {
      const val = argv[++i];
      if (!val) {
        process.stderr.write(`oliviadb-schema: ${a} needs a value\n`);
        return 2;
      }
      if (a === "--out") out = val;
      else planAgainst = val;
    } else if (a.startsWith("-")) {
      process.stderr.write(`oliviadb-schema: unknown argument ${a}\n${USAGE}`);
      return 2;
    } else {
      module = a;
    }
  }
  if (!module) {
    process.stderr.write(USAGE);
    return 2;
  }
  let mod: { default?: Schema; schema?: Schema };
  try {
    mod = (await import(pathToFileURL(resolve(module)).href)) as { default?: Schema; schema?: Schema };
  } catch (err) {
    if (err instanceof SchemaError) {
      process.stderr.write(`oliviadb-schema: ${err.message}\n`);
      return 3;
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`oliviadb-schema: ${module}: ${msg}\n`);
    return 1;
  }
  const s = mod.default ?? mod.schema;
  if (!s || typeof s.olv !== "function") {
    process.stderr.write(`oliviadb-schema: ${module}: no Schema (default export or \`schema\`)\n`);
    return 3;
  }
  let olv: string;
  try {
    olv = s.olv();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`oliviadb-schema: ${msg}\n`);
    return err instanceof SchemaError ? 3 : 1;
  }
  try {
    if (out) writeFileSync(out, olv);
    else process.stdout.write(olv);
    if (planAgainst) {
      const p = plan(s, planAgainst);
      (out ? process.stdout : process.stderr).write(p.text);
      return p.code;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(msg.startsWith("oliviadb-schema:") ? `${msg}\n` : `oliviadb-schema: ${msg}\n`);
    return err instanceof SchemaError ? 3 : 1;
  }
  return 0;
}
