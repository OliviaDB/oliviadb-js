// SPDX-License-Identifier: Apache-2.0
// What musl's loader says is recognised, what glibc's says is not (OliviaDB/oliviadb#943).
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isMuslRefusal, NO_MUSL_LIBRARY } from "../src/musl.ts";

test("musl's refusal of a glibc library is recognised", () => {
  const alpine = "Error loading shared library ld-linux-x86-64.so.2: No such file or directory (needed by /n/x.node)";
  assert.ok(isMuslRefusal(alpine));
  assert.ok(isMuslRefusal("Error relocating /n/x.node: __register_atfork: symbol not found"));
  assert.ok(!isMuslRefusal("/lib64/ld-linux-x86-64.so.2: version `GLIBC_2.35' not found (required by /n/x.node)"));
  assert.ok(!isMuslRefusal("/n/x.node: cannot open shared object file: No such file or directory"));
  for (const part of ["musl", "glibc 2.28", "macOS", "ghcr.io/oliviadb/oliviadb"])
    assert.ok(NO_MUSL_LIBRARY.includes(part));
});
