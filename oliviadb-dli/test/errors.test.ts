// SPDX-License-Identifier: Apache-2.0
// The class of a library error, from the texts the engine and a DL/I server write.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ForbiddenError, LibraryError, libraryError, StoreDamagedError } from "../src/errors.ts";

test("a damaged store and a missing scope have their own classes", () => {
  const damaged = libraryError("schedule ABPSB: corruption: /srv/stores/b: CURRENT is missing");
  assert.ok(damaged instanceof StoreDamagedError && damaged instanceof LibraryError);
  assert.equal(damaged.path, "/srv/stores/b");
  const unnamed = libraryError("open: corruption: the log: bad record") as StoreDamagedError;
  assert.equal(unnamed.path, undefined);
  const forbidden = libraryError(
    "schedule READPSB: PSB READPSB can change data: it needs the write scope (oliviadb.write) (403)",
  );
  assert.ok(forbidden instanceof ForbiddenError);
  assert.equal(forbidden.scope, "oliviadb.write");
  assert.equal(forbidden.status, 403);
  const other = libraryError("define: invalid: x (400)");
  assert.equal(other.constructor, LibraryError);
  assert.equal(other.status, 400);
});
