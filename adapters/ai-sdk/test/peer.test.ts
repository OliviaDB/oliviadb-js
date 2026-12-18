// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#404: the framework is a peer dependency with a range, not an exact dependency
// (an exact pin installs a second copy of `ai` beside the application's, and their types do not mix).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("ai is a peer dependency with a range, and not a dependency", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies?.ai, undefined);
  assert.equal(pkg.peerDependencies?.ai, ">=7.0.188 <8");
});
