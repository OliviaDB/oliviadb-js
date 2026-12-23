// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#955: on a Node.js without `process.getBuiltinModule` the error names the minimum.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtin } from "../src/builtin.ts";

test("an older Node.js is told which version it needs", () => {
  const real = Object.getOwnPropertyDescriptor(process, "getBuiltinModule");
  Object.defineProperty(process, "getBuiltinModule", { value: undefined, configurable: true });
  try {
    assert.throws(() => builtin("fs"), /need Node\.js 22\.18 or later.*this is Node\.js \d+\./);
  } finally {
    Object.defineProperty(process, "getBuiltinModule", real!);
  }
});
