// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkRepo, main } from "./check_api_docs.mjs";

test("missing JSDoc on exported function or class method fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-api-docs-test-"));
  try {
    writeFileSync(
      join(dir, "index.ts"),
      [
        "export function bare(): number { return 1; }",
        "/** A documented class. */",
        "export class Widget {",
        "  undocumentedMethod(): number { return 2; }",
        "}",
      ].join("\n"),
      "utf8",
    );
    const res = checkRepo(dir, { checkExamples: false });
    assert.equal(res.missing.length, 2);
    assert.ok(res.missing.some((m) => m.endsWith(": bare")));
    assert.ok(res.missing.some((m) => m.endsWith(": Widget.undocumentedMethod")));
    assert.equal(main(["--root", dir, "--no-examples"]), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("documented exports, @internal/@hidden tags, and valid @example pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-api-docs-test-"));
  try {
    writeFileSync(
      join(dir, "index.ts"),
      [
        "/**",
        " * Double a number.",
        " * @example",
        " * ```ts",
        " * const n: number = 2 * 3;",
        " * console.log(n);",
        " * ```",
        " */",
        "export function twice(n: number): number { return n * 2; }",
        "/** @internal */",
        "export class InternalHook {",
        "  raw(): void {}",
        "}",
        "/** Public widget. */",
        "export class Widget {",
        "  /** @hidden */",
        "  techHelper(): void {}",
        "  /** Return current value. */",
        "  get value(): number { return 1; }",
        "}",
      ].join("\n"),
      "utf8",
    );
    const res = checkRepo(dir, { checkExamples: true });
    assert.deepEqual(res.missing, []);
    assert.deepEqual(res.exampleErrors, []);
    assert.equal(res.exampleCount, 1);
    assert.equal(res.hidden.length, 2);
    assert.equal(main(["--root", dir]), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("broken @example block fails typecheck", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-api-docs-test-"));
  try {
    writeFileSync(
      join(dir, "index.ts"),
      [
        "/**",
        " * Broken example.",
        " * @example",
        " * ```ts",
        ' * const n: number = "not a number";',
        " * ```",
        " */",
        "export function ok(): number { return 1; }",
      ].join("\n"),
      "utf8",
    );
    const res = checkRepo(dir, { checkExamples: true });
    assert.deepEqual(res.missing, []);
    assert.equal(res.exampleErrors.length, 1);
    assert.equal(main(["--root", dir]), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
