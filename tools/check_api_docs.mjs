#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Walk every exported TypeScript symbol across all workspaces in this repository,
 * verify every non-hidden export (and every public member of an exported class) has a JSDoc
 * description, and typecheck every fenced ```ts block inside `@example` tags.
 *
 * Usage:
 *   node tools/check_api_docs.mjs [--root DIR] [--stats] [--no-examples]
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Entry points of every published workspace package, relative to the repository root. */
const WORKSPACE_ENTRIES = [
  "oliviadb-client/src/index.ts",
  "oliviadb-client/src/native.ts",
  "oliviadb-client/src/testing.ts",
  "oliviadb-client/src/dsl.ts",
  "oliviadb-client/src/schema.ts",
  "oliviadb-client/src/schema-tools.ts",
  "oliviadb-client/src/v2.ts",
  "oliviadb-client/src/model.ts",
  "oliviadb-embedded/src/index.ts",
  "oliviadb-dli/src/index.ts",
  "adapters/ai-sdk/src/index.ts",
  "adapters/langgraph/src/index.ts",
  "adapters/mastra/src/index.ts",
  "adapters/letta-code/src/index.ts",
  "adapters/n8n/credentials/OliviaDbApi.credentials.ts",
  "adapters/n8n/nodes/OliviaDb/OliviaDb.node.ts",
];

function isHiddenDecl(decl) {
  const tags = ts.getJSDocTags(decl);
  return tags.some((tag) => tag.tagName.text === "internal" || tag.tagName.text === "hidden");
}

function isHiddenSymbol(sym) {
  return (sym.declarations ?? []).some((d) => isHiddenDecl(d));
}

function declHasJsDocText(decl, sf) {
  const full = sf.getFullText();
  const ranges = ts.getLeadingCommentRanges(full, decl.getFullStart()) ?? [];
  for (const r of ranges) {
    if (r.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const raw = full.slice(r.pos, r.end);
    if (!raw.startsWith("/**")) continue;
    // Strip delimiters, leading `*` per line, and @tag lines to see if prose exists.
    const body = raw
      .slice(3, -2)
      .split("\n")
      .map((line) => line.replace(/^\s*\*?\s?/, ""))
      .filter((line) => !line.startsWith("@"))
      .join(" ")
      .trim();
    if (body.length > 0) return true;
  }
  // For variable declarations (`export const X = ...`), the JSDoc sits on the parent VariableStatement.
  if (ts.isVariableDeclaration(decl) && decl.parent && ts.isVariableDeclarationList(decl.parent)) {
    const stmt = decl.parent.parent;
    if (stmt && ts.isVariableStatement(stmt)) {
      return declHasJsDocText(stmt, sf);
    }
  }
  return false;
}

function symbolHasDescription(sym, checker) {
  const doc = ts.displayPartsToString(sym.getDocumentationComment(checker)).trim();
  if (doc.length > 0) return true;
  for (const decl of sym.declarations ?? []) {
    if (declHasJsDocText(decl, decl.getSourceFile())) return true;
  }
  return false;
}

function isPrivateOrProtected(member) {
  if (member.name && ts.isPrivateIdentifier(member.name)) return true;
  const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
  if (!mods) return false;
  return mods.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword);
}

function extractExamples(sf, relPath) {
  const full = sf.getFullText();
  const examples = [];
  const re = /\/\*\*[\s\S]*?\*\//g;
  let m;
  while ((m = re.exec(full)) !== null) {
    const comment = m[0];
    if (!comment.includes("@example")) continue;
    const stripped = comment
      .slice(3, -2)
      .split("\n")
      .map((line) => line.replace(/^\s*\* ?/, ""))
      .join("\n");
    const blockRe = /```(?:ts|typescript)\n([\s\S]*?)```/g;
    let bm;
    while ((bm = blockRe.exec(stripped)) !== null) {
      const lineNo = sf.getLineAndCharacterOfPosition(m.index).line + 1;
      examples.push({ file: relPath, line: lineNo, code: bm[1] });
    }
  }
  return examples;
}

function discoverEntries(root) {
  const found = WORKSPACE_ENTRIES.map((rel) => join(root, rel)).filter((p) => existsSync(p));
  if (found.length > 0) return found;
  // Synthetic test directory fallback: check all .ts files directly under root.
  const idx = join(root, "index.ts");
  if (existsSync(idx)) return [idx];
  return [];
}

export function checkRepo(root, { checkExamples = true } = {}) {
  const entries = discoverEntries(root);
  const compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: false,
    skipLibCheck: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    isolatedModules: true,
  };
  const program = ts.createProgram(entries, compilerOptions);
  const checker = program.getTypeChecker();

  const seenSymbols = new Set();
  const seenFiles = new Set();
  const missing = [];
  const hidden = [];
  const examples = [];
  let total = 0;
  let described = 0;

  for (const entry of entries) {
    const sf = program.getSourceFile(entry);
    if (!sf) continue;
    const modSym = checker.getSymbolAtLocation(sf);
    if (!modSym) continue;
    const exports = checker.getExportsOfModule(modSym);
    for (const rawSym of exports) {
      const sym = rawSym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(rawSym) : rawSym;
      const decls = (sym.declarations ?? []).filter((d) => {
        const fn = d.getSourceFile().fileName;
        return fn.startsWith(root) && !fn.includes("node_modules");
      });
      if (decls.length === 0) continue;
      const firstDecl = decls[0];
      const declSf = firstDecl.getSourceFile();
      const rel = relative(root, declSf.fileName);
      const key = `${rel}:${sym.name}`;
      if (seenSymbols.has(key)) continue;
      seenSymbols.add(key);

      if (!seenFiles.has(declSf.fileName)) {
        seenFiles.add(declSf.fileName);
        examples.push(...extractExamples(declSf, rel));
      }

      const line = declSf.getLineAndCharacterOfPosition(firstDecl.getStart(declSf)).line + 1;
      total += 1;
      if (isHiddenSymbol(sym)) {
        hidden.push(`${rel}: ${sym.name}`);
        continue;
      }
      if (!symbolHasDescription(sym, checker)) {
        missing.push(`${rel}:${line}: ${sym.name}`);
      } else {
        described += 1;
      }

      // Check public methods and getters of exported classes.
      for (const decl of decls) {
        if (!ts.isClassDeclaration(decl)) continue;
        const checkedMembers = new Set();
        for (const member of decl.members) {
          if (
            !ts.isMethodDeclaration(member) &&
            !ts.isGetAccessorDeclaration(member) &&
            !ts.isPropertyDeclaration(member)
          ) {
            continue;
          }
          if (isPrivateOrProtected(member)) continue;
          const mname = member.name.getText(declSf);
          if (mname.startsWith("_") || mname.startsWith("[")) continue;
          const isStatic = Boolean(
            ts.canHaveModifiers(member) && ts.getModifiers(member)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword),
          );
          const mkey = `${isStatic ? "static:" : ""}${mname}`;
          if (checkedMembers.has(mkey)) continue;
          checkedMembers.add(mkey);

          // Gather all overload/accessor declarations with the same name & staticness.
          const sameMembers = decl.members.filter((other) => {
            if (
              !ts.isMethodDeclaration(other) &&
              !ts.isGetAccessorDeclaration(other) &&
              !ts.isPropertyDeclaration(other)
            ) {
              return false;
            }
            if (isPrivateOrProtected(other)) return false;
            const oStatic = Boolean(
              ts.canHaveModifiers(other) && ts.getModifiers(other)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword),
            );
            return oStatic === isStatic && other.name.getText(declSf) === mname;
          });

          total += 1;
          if (sameMembers.some((m) => isHiddenDecl(m))) {
            hidden.push(`${rel}: ${sym.name}.${mname}`);
            continue;
          }
          const hasDoc = sameMembers.some((m) => declHasJsDocText(m, declSf));
          if (!hasDoc) {
            const mline = declSf.getLineAndCharacterOfPosition(member.getStart(declSf)).line + 1;
            missing.push(`${rel}:${mline}: ${sym.name}.${mname}`);
          } else {
            described += 1;
          }
        }
      }
    }
  }

  const exampleErrors = [];
  if (checkExamples && examples.length > 0) {
    const tmp = mkdtempSync(join(tmpdir(), "oliviadb-jsdoc-"));
    try {
      const snippetFiles = [];
      const clientPkg = join(root, "oliviadb-client");
      const embeddedPkg = join(root, "oliviadb-embedded");
      const dliPkg = join(root, "oliviadb-dli");
      const aiSdkPkg = join(root, "adapters/ai-sdk");
      const langgraphPkg = join(root, "adapters/langgraph");
      const mastraPkg = join(root, "adapters/mastra");
      const hasWorkspaces = existsSync(join(clientPkg, "dist/index.d.ts"));

      for (let i = 0; i < examples.length; i++) {
        const ex = examples[i];
        const sfPath = join(tmp, `ex_${i}.ts`);
        // Wrap as a module so top-level await and isolated bindings compile cleanly.
        const body = `${ex.code}\nexport {};\n`;
        writeFileSync(sfPath, body, "utf8");
        snippetFiles.push({ path: sfPath, ex });
      }

      const paths = hasWorkspaces
        ? {
            "@olivia-db/client": [join(clientPkg, "dist/index.d.ts")],
            "@olivia-db/client/*": [join(clientPkg, "dist/*.d.ts")],
            "@olivia-db/client/schema/tools": [join(clientPkg, "dist/schema-tools.d.ts")],
            "@olivia-db/embedded": [join(embeddedPkg, "dist/index.d.ts")],
            "@olivia-db/dli": [join(dliPkg, "dist/index.d.ts")],
            "@olivia-db/ai-sdk": [join(aiSdkPkg, "dist/index.d.ts")],
            "@olivia-db/langgraph": [join(langgraphPkg, "dist/index.d.ts")],
            "@olivia-db/mastra": [join(mastraPkg, "dist/index.d.ts")],
          }
        : undefined;

      const exProg = ts.createProgram(
        snippetFiles.map((s) => s.path),
        {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["node"],
          typeRoots: [join(root, "node_modules/@types"), join(DEFAULT_ROOT, "node_modules/@types")],
          paths,
        },
      );
      const diags = ts.getPreEmitDiagnostics(exProg);
      const byFile = new Map(snippetFiles.map((s) => [s.path, s.ex]));
      for (const d of diags) {
        const ex = d.file ? byFile.get(d.file.fileName) : undefined;
        const where = ex ? `${ex.file}:${ex.line}` : "<example>";
        const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
        exampleErrors.push(`${where}: TS${d.code}: ${msg}`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  return {
    total,
    described,
    hidden,
    missing,
    exampleCount: examples.length,
    exampleErrors,
  };
}

export function main(argv = process.argv.slice(2)) {
  let root = DEFAULT_ROOT;
  let stats = false;
  let checkExamples = true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1]) {
      root = resolve(argv[++i]);
    } else if (argv[i] === "--stats") {
      stats = true;
    } else if (argv[i] === "--no-examples") {
      checkExamples = false;
    }
  }
  const res = checkRepo(root, { checkExamples });
  for (const m of res.missing) console.log(`missing JSDoc: ${m}`);
  for (const e of res.exampleErrors) console.log(`example error: ${e}`);
  if (stats || res.missing.length > 0 || res.exampleErrors.length > 0) {
    console.log(
      `check_api_docs: ${res.total} public names, ${res.described} described, ` +
        `${res.hidden.length} hidden, ${res.missing.length} missing, ` +
        `${res.exampleCount} @example blocks, ${res.exampleErrors.length} example errors`,
    );
  }
  return res.missing.length > 0 || res.exampleErrors.length > 0 ? 1 : 0;
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  process.exit(main());
}
