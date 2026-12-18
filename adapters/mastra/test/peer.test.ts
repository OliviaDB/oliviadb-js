// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#404: Mastra is a peer dependency with a range, not an exact dependency
// (an exact pin installs a second copy of @mastra/core, whose MemoryStorage class is nominal).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("@mastra/core and @mastra/memory are peer dependencies with ranges, and not dependencies", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies?.["@mastra/core"], undefined);
  assert.equal(pkg.dependencies?.["@mastra/memory"], undefined);
  assert.equal(pkg.peerDependencies?.["@mastra/core"], ">=1.87.0 <2");
  assert.equal(pkg.peerDependencies?.["@mastra/memory"], ">=1.42.0 <2");
});
