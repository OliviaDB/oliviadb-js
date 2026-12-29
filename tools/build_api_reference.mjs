#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Write the API reference page of `@olivia-db/client` from its JSDoc: every export of each entry
 * point and every public member of an exported class, the names `check_api_docs.mjs` checks.
 *
 * Usage: node tools/build_api_reference.mjs OUTPUT.md
 */

import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = "@olivia-db/client";
const ENTRIES = ["index", "model", "v2", "dsl", "native", "schema", "schema-tools", "testing"];

const HEAD = `<!-- SPDX-License-Identifier: Apache-2.0 -->
# TypeScript: API reference

Every public name of \`${PACKAGE}\`, by entry point, made from its JSDoc (your editor shows the same
text). Start with the [guide](start.md); this page is for looking a name up. The DL/I package is in
[DL/I by language](../../dli-api-by-language.md), the framework adapters on
[their pages](../../framework-adapters.md).
`;

/** JSDoc text as Markdown: fenced blocks stay, HTML and link brackets outside code are text. */
function prose(text) {
  let fence = false;
  return text
    .split("\n")
    .map((line) => {
      if (line.trimStart().startsWith("```")) {
        fence = !fence;
        return line.trim();
      }
      if (fence) return line;
      const parts = line.split(/(``[^`]+``|`[^`]+`)/);
      for (let i = 0; i < parts.length; i += 2)
        parts[i] = parts[i].replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\[/g, "\\[");
      const out = parts.join("");
      return out.startsWith("#") ? "\\" + out : out;
    })
    .join("\n");
}

const hidden = (decl) =>
  ts.getJSDocTags(decl).some((t) => t.tagName.text === "internal" || t.tagName.text === "hidden");

/** The description and the `@example` blocks of the declarations of one name. */
function docs(decls) {
  const seen = new Set();
  const out = [];
  for (const decl of decls) {
    const node = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl;
    for (const c of ts.getJSDocCommentsAndTags(node)) {
      if (!ts.isJSDoc(c)) continue;
      const parts = [ts.getTextOfJSDocComment(c.comment) ?? ""];
      for (const tag of c.tags ?? []) {
        const text = ts.getTextOfJSDocComment(tag.comment) ?? "";
        if (tag.tagName.text === "example") parts.push("Example:\n\n" + text);
        if (tag.tagName.text === "deprecated") parts.push("Deprecated: " + text);
      }
      const all = parts
        .map((p) => p.trim())
        .filter(Boolean)
        .join("\n\n");
      if (all && !seen.has(all)) {
        seen.add(all);
        out.push(all);
      }
    }
  }
  return prose(out.join("\n\n"));
}

/** A declaration as it is written, without comments and bodies. */
function signature(decl, checker) {
  const sf = decl.getSourceFile();
  const text = (from, to) =>
    sf.text
      .slice(from, to)
      .trim()
      .replace(/^export\s+(default\s+)?/, "");
  if (ts.isVariableDeclaration(decl))
    return `const ${decl.name.getText(sf)}: ${checker.typeToString(checker.getTypeAtLocation(decl))}`;
  if (ts.isClassDeclaration(decl)) {
    const brace = sf.text.indexOf("{", decl.heritageClauses?.end ?? decl.typeParameters?.end ?? decl.name.end);
    return text(decl.getStart(sf), brace);
  }
  if (decl.body && !ts.isModuleDeclaration(decl)) return text(decl.getStart(sf), decl.body.getStart(sf));
  if (ts.isPropertyDeclaration(decl)) {
    const type = checker.typeToString(checker.getTypeAtLocation(decl));
    const mods = (ts.getModifiers(decl) ?? []).map((m) => m.getText(sf)).join(" ");
    return `${mods} ${decl.name.getText(sf)}: ${type}`.trim();
  }
  const printer = ts.createPrinter({ removeComments: true });
  return printer.printNode(ts.EmitHint.Unspecified, decl, sf).replace(/^export\s+/, "");
}

const entry = (level, name, decls, checker) => {
  // An implementation signature behind overloads is not callable: list the overloads.
  const overloads = decls.filter((d) => (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && !d.body);
  const listed = overloads.length ? overloads : decls;
  const code = [...new Set(listed.map((d) => signature(d, checker)))].join("\n");
  return `${level} \`${name}\`\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${docs(decls)}\n`;
};

const isPublicMember = (m) =>
  (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isPropertyDeclaration(m)) &&
  !ts.isPrivateIdentifier(m.name) &&
  !(ts.getModifiers(m) ?? []).some(
    (x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword,
  ) &&
  !/^[_[]/.test(m.name.getText());

const files = ENTRIES.map((e) => join(ROOT, "oliviadb-client/src", `${e}.ts`));
const program = ts.createProgram(files, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  skipLibCheck: true,
  noEmit: true,
  allowImportingTsExtensions: true,
});
const checker = program.getTypeChecker();
const pages = [HEAD];
const written = new Map(); // declaration key -> the entry point that lists it
let count = 0;

for (const [i, file] of files.entries()) {
  const module = ENTRIES[i] === "index" ? PACKAGE : `${PACKAGE}/${ENTRIES[i].replace("-", "/")}`;
  const sf = program.getSourceFile(file);
  const symbols = checker.getExportsOfModule(checker.getSymbolAtLocation(sf));
  const out = [`## \`${module}\`\n`];
  const elsewhere = [];
  for (const raw of symbols.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const sym = raw.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(raw) : raw;
    const decls = (sym.declarations ?? []).filter((d) => d.getSourceFile().fileName.startsWith(ROOT + "/oliviadb"));
    if (!decls.length || decls.some(hidden)) continue;
    const key = `${decls[0].getSourceFile().fileName}:${sym.name}`;
    if (written.has(key)) {
      elsewhere.push(`\`${raw.name}\` (\`${written.get(key)}\`)`);
      continue;
    }
    written.set(key, module);
    out.push(entry("###", raw.name, decls, checker));
    count += 1;
    for (const cls of decls.filter(ts.isClassDeclaration)) {
      const members = new Map();
      for (const m of cls.members.filter(isPublicMember)) {
        const isStatic = (ts.getModifiers(m) ?? []).some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
        const k = `${isStatic ? "static " : ""}${m.name.getText()}`;
        members.set(k, [...(members.get(k) ?? []), m]);
      }
      for (const group of members.values()) {
        if (group.some(hidden)) continue;
        out.push(entry("####", `${raw.name}.${group[0].name.getText()}`, group, checker));
        count += 1;
      }
    }
  }
  if (elsewhere.length) out.push(`Also exported here, listed above: ${elsewhere.join(", ")}.\n`);
  pages.push(out.join("\n"));
}

writeFileSync(process.argv[2], pages.join("\n").trimEnd() + "\n");
console.log(`${count} names written`);
