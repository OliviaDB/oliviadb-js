// A label or a description with a line break or a tab is written with the schema language's
// escapes: the emitted text is one the command line reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate, f, k, schema, t } from "../src/schema.ts";

test("line breaks and tabs are escaped", () => {
  const Thing = aggregate("Thing", {
    key: [k("id", t.string(4))],
    fields: { name: f(1, t.string(8), { label: 'two\nlines\tand "quotes" \\' }) },
  });
  const text = schema("esc", 1, { aggregates: [Thing] }).olv();
  assert.ok(text.includes('"two\\nlines\\tand \\"quotes\\" \\\\"'), text);
});
