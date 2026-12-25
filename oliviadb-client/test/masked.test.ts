// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { Masked } from "../src/v2.ts";

test("a masked value prints and serialises as the text the server sent, and equals only a Masked", () => {
  const m = new Masked("***-**-1234");
  assert.equal(m.display(), "***-**-1234");
  // eslint-disable-next-line @typescript-eslint/restrict-template-expressions -- the template is what is tested
  assert.equal(`${m}`, "***-**-1234");
  assert.equal(JSON.stringify({ taxId: m }), '{"taxId":"***-**-1234"}');
  assert.ok(m.equals(new Masked("***-**-1234")));
  assert.ok(!m.equals(new Masked("***-**-5678")));
});
