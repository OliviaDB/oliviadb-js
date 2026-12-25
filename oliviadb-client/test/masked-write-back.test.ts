// SPDX-License-Identifier: Apache-2.0
// A node with a masked field (tools/sdk.olv: Account.secret) is not put back as it was read: the
// server answers 422 `masked-value` naming the field, whether the replacement sends the mask or
// leaves the field out; a PATCH of the other fields is the way out. Needs OLIVIADB_SERVER_URL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient, OliviaDbError } from "../src/index.ts";

const url = process.env.OLIVIADB_SERVER_URL;
const skip = url ? false : "OLIVIADB_SERVER_URL not set";

test("a masked field is not written back", { skip }, async () => {
  const c = new OliviaDbClient({ baseUrl: url!, apiKey: process.env.OLIVIADB_API_KEY });
  const path = `/v1/aggregates/Account/j${Date.now().toString(36).slice(-8)}`;
  type Node = { fields: { label: string; secret: string } };
  await c.request("POST", path, { fields: { label: "one", secret: "s3cret-123" } });
  const read = (await c.request<Node>("GET", path)).fields;
  assert.notEqual(read.secret, "s3cret-123");

  for (const fields of [{ label: "two", secret: read.secret }, { label: "two" }]) {
    await assert.rejects(c.request("PUT", path, { fields }), (e: unknown) => {
      assert.ok(e instanceof OliviaDbError);
      assert.equal(e.status, 422);
      assert.equal(e.problem.reason, "masked-value");
      assert.equal(e.problem.field, "secret");
      return true;
    });
  }

  await c.request("PATCH", path, { fields: { label: "three" } });
  const after = (await c.request<Node>("GET", path)).fields;
  assert.equal(after.label, "three");
  assert.equal(after.secret, read.secret);
});
