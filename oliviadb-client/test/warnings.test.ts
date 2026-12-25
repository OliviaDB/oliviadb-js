// What the client writes to the console and into its errors: no record key and no looked up value,
// and one warning when the key goes unencrypted to another host (OliviaDB/oliviadb#1096).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";

function warnings(run: () => void): string[] {
  const seen: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void seen.push(a.join(" "));
  try {
    run();
  } finally {
    console.warn = warn;
  }
  return seen;
}

test("a failed request's error names the route without keys", async () => {
  const c = new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", token: "t", retries: 0, retryForMs: 0 });
  await assert.rejects(
    c.request("GET", "/v1/Customer/secret-key/Account/A1?email=someone%40example.org"),
    (e: Error) => {
      assert.doesNotMatch(e.message, /secret-key|example\.org/);
      assert.match(e.message, /\/v1\/Customer\/\{\.\.\.\}/);
      return true;
    },
  );
});

test("clear text to another host is said once; loopback and TLS are quiet", () => {
  const make = (baseUrl: string) => new OliviaDbClient({ baseUrl, token: "t" });
  const said = warnings(() => {
    make("http://db.example.invalid:8080");
    make("http://db.example.invalid:8080");
  });
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], /not encrypted/);
  const quiet = warnings(() => {
    for (const u of [
      "http://127.0.0.1:8080",
      "http://localhost:8080",
      "http://[::1]:8080",
      "https://db.example.invalid",
    ])
      make(u);
  });
  assert.deepEqual(quiet, []);
});
