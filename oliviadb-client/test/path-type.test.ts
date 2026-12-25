// SPDX-License-Identifier: Apache-2.0
// A typed path from text names its type or is refused (spec path-keys.md: levels alternate a type name
// and a key). OliviaDB/oliviadb#343, #356.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Path, RequestRefusedError } from "../src/dsl.ts";

test("the type names and the number of levels are checked", () => {
  for (const [text, node] of [
    ["Book/b/Chapter/~0001", true],
    ["Book/b/Chapter", false],
  ] as const)
    assert.equal(Path.fromText(text).requireType("Book/Chapter", node).text, text);
  for (const text of ["Book/b", "Book/b/Chapter", "Book/b/Page/1", "Shelf/b/Chapter/1", "Book/b/Chapter/1/Line/1", ""])
    assert.throws(() => Path.fromText(text).requireType("Book/Chapter", true), RequestRefusedError, text);
});
