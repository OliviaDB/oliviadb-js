// SPDX-License-Identifier: Apache-2.0
// Verifies every deprecated TypeScript symbol in the 0.7.1 inventory carries a `@deprecated` JSDoc
// tag that the TypeScript language service flags with diagnostic 6385 (`ts.DiagnosticCategory.Suggestion`).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..");

const PROBE_PATH = resolve(PKG_ROOT, "src/__deprecation_probe__.ts");
const PROBE_SOURCE = `
import { OliviaDbClient, type StateItem } from "./index.ts";
import { Db, Ref, type Twin, type WatchStarted } from "./dsl.ts";
import { RetryBudgets, runRetry, type RetryBudget } from "./v2.ts";
import { OliviaDbContainer, type ServerOptions } from "./testing.ts";

export async function probe(
  client: OliviaDbClient,
  item: StateItem,
  ref: Ref<unknown>,
  putArg: Parameters<OliviaDbClient["statePut"]>[0],
  addKeyOpts: NonNullable<Parameters<OliviaDbContainer["addKey"]>[1]>,
) {
  const db = new Db(client);
  const none = ref.isNone();
  const twin: Twin = { at: 0 };
  const twinAt = "at" in twin ? twin.at : 0;
  let ws: WatchStarted<unknown> | undefined;
  const budget: RetryBudget = RetryBudgets.single;
  const retried = runRetry("read", budget, async () => 1);
  const v = item.version;
  const expVer = putArg.expected_version;
  const putRes = await client.statePut({ namespace: ["n"], key: "k", value: 1, expected_version: expVer });
  const putVer = putRes.version;
  const opts: ServerOptions = { profiles: ["read"] };
  const srvProfiles = opts.profiles;
  const keyProfiles = addKeyOpts.profiles;
  const ctr = new OliviaDbContainer("oliviadb:test");
  ctr.addKey("p", { profiles: ["read"] });
  return { db, none, twinAt, ws, retried, v, putVer, srvProfiles, keyProfiles };
}
`;

function deprecationDiagnostics(): ts.DiagnosticWithLocation[] {
  const files = new Map<string, string>([[PROBE_PATH, PROBE_SOURCE]]);
  const options: ts.CompilerOptions = {
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    typeRoots: [resolve(REPO_ROOT, "node_modules/@types")],
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [PROBE_PATH],
    getScriptVersion: () => "1",
    getScriptSnapshot: (fileName) => {
      const mem = files.get(fileName);
      if (mem !== undefined) return ts.ScriptSnapshot.fromString(mem);
      try {
        return ts.ScriptSnapshot.fromString(readFileSync(fileName, "utf8"));
      } catch {
        return undefined;
      }
    },
    getCurrentDirectory: () => PKG_ROOT,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: (f) => files.has(f) || ts.sys.fileExists(f),
    readFile: (f) => files.get(f) ?? ts.sys.readFile(f),
    readDirectory: ts.sys.readDirectory.bind(ts.sys),
    directoryExists: ts.sys.directoryExists.bind(ts.sys),
    getDirectories: ts.sys.getDirectories.bind(ts.sys),
  };
  const ls = ts.createLanguageService(host, ts.createDocumentRegistry());
  const syntactic = ls.getSyntacticDiagnostics(PROBE_PATH);
  assert.equal(
    syntactic.length,
    0,
    syntactic.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"),
  );
  const semantic = ls.getSemanticDiagnostics(PROBE_PATH);
  assert.equal(
    semantic.length,
    0,
    semantic.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"),
  );
  // TypeScript language service reports `@deprecated` uses with suggestion diagnostics 6385 (symbol) and 6387 (call signature).
  return ls.getSuggestionDiagnostics(PROBE_PATH).filter((d) => d.code === 6385 || d.code === 6387);
}

test("TypeScript language service flags every deprecated API symbol (diagnostic 6385)", () => {
  const diags = deprecationDiagnostics();
  const messages = diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  const expected = [
    "'Db'",
    "'ref.isNone'",
    "'at'",
    "'WatchStarted'",
    "'RetryBudget'",
    "'RetryBudgets'",
    "'runRetry'",
    "'version'",
    "'expected_version'",
    "'profiles'",
  ];
  for (const sym of expected) {
    assert.ok(
      messages.some((m) => m.includes(sym) && m.includes("deprecated")),
      `expected TS deprecation diagnostic for ${sym}, got:\n${messages.join("\n")}`,
    );
  }
  // `version` appears twice (StateItem.version and statePut().version), `profiles` twice (ServerOptions and addKey).
  assert.ok(
    messages.filter((m) => m.includes("'version'")).length >= 2,
    `expected >=2 diagnostics for 'version':\n${messages.join("\n")}`,
  );
  assert.ok(
    messages.filter((m) => m.includes("'profiles'")).length >= 2,
    `expected >=2 diagnostics for 'profiles':\n${messages.join("\n")}`,
  );
});

test("0.7.0-generated API 1 TypeScript code typechecks and runs against 0.7.1 client", async () => {
  const fixture = readFileSync(resolve(HERE, "fixtures/compat_070_api1.ts.txt"), "utf8");
  const dslPath = resolve(PKG_ROOT, "src/dsl.ts");
  const dir = mkdtempSync(join(tmpdir(), "olv-compat-070-"));
  try {
    const modFile = join(dir, "compat_app.ts");
    // Point the package specifier to the 0.7.1 source module directly so this runs without publishing.
    writeFileSync(modFile, fixture.replaceAll('"@olivia-db/client/dsl"', JSON.stringify(dslPath)));
    const program = ts.createProgram([modFile], {
      strict: true,
      target: ts.ScriptTarget.ES2022,
      lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowImportingTsExtensions: true,
      noEmit: true,
      skipLibCheck: true,
      types: ["node"],
      typeRoots: [resolve(REPO_ROOT, "node_modules/@types")],
    });
    const errs = ts.getPreEmitDiagnostics(program);
    assert.equal(errs.length, 0, errs.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));

    const compat = (await import(pathToFileURL(modFile).href)) as {
      Db: new (client: unknown) => {
        insert(coll: unknown, body: unknown): Promise<unknown>;
        get(path: unknown): Promise<{ id: string; body: string }>;
        list(coll: unknown): Promise<{ nodes: Array<{ id: string; body: string }> }>;
      };
      Note: {
        all(): unknown;
        key(id: string): unknown;
        type: { layout: string };
      };
    };
    const layout = compat.Note.type.layout;
    const store = new Map<string, { id: string; body: string }>();
    const transport = {
      async request(method: string, path: string, body?: { fields?: { body?: string } }) {
        if (method === "POST" && path.startsWith("/v1/aggregates/Note/")) {
          const id = decodeURIComponent(path.slice("/v1/aggregates/Note/".length));
          store.set(id, { id, body: body?.fields?.body ?? "" });
          return { path: `Note/${id}`, version: "1" };
        }
        if (method === "GET" && path.startsWith("/v1/aggregates/Note/")) {
          const id = decodeURIComponent(path.slice("/v1/aggregates/Note/".length));
          const row = store.get(id)!;
          return { path: `Note/${id}`, type: "Note", key: { id }, fields: { body: row.body }, layout, version: "1" };
        }
        if (method === "GET" && path.startsWith("/v1/aggregates/Note")) {
          const nodes = [...store.values()].map((r) => ({
            path: `Note/${r.id}`,
            type: "Note",
            key: { id: r.id },
            fields: { body: r.body },
            layout,
          }));
          return { nodes, next: null, version: "1" };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
      async requestRead() {
        throw new Error("unused");
      },
    };
    const db = new compat.Db(transport);
    await db.insert(compat.Note.all(), { id: "n1", body: "hello from 0.7.0" });
    const got = await db.get(compat.Note.key("n1"));
    assert.deepEqual({ id: got.id, body: got.body }, { id: "n1", body: "hello from 0.7.0" });
    const page = await db.list(compat.Note.all());
    assert.equal(page.nodes.length, 1);
    assert.equal(page.nodes[0].body, "hello from 0.7.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
