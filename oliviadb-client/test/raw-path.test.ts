// A raw path that a URL would carry differently from how it is written is not sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OliviaDbClient } from "../src/index.ts";

const client = () => new OliviaDbClient({ baseUrl: "http://127.0.0.1:1", token: "t", retries: 0, retryForMs: 0 });

test("what would reach another node is refused", async () => {
  const bad = [
    "C/../A",
    "C\\..\\A",
    "C/.\t./A",
    "C/.\n./A",
    "C/A\r1",
    "C/..#x",
    "C/%2E%2e/A",
    "C/..\\A",
    "C/A ",
    "C/A\u0001",
    "C/A?x=1#y",
  ];
  for (const p of bad)
    await assert.rejects(client().request("DELETE", "/v1/aggregates/Customer/" + p), RangeError, JSON.stringify(p));
});

test("an encoded key and dots inside a key are carried", async () => {
  // These fail only for want of a server.
  for (const p of ["a..b", "...", "A%231%5C%09%20", "%252e", "A?q=a%5Cb/.."])
    await assert.rejects(
      client().request("GET", "/v1/aggregates/Customer/" + p),
      (e: Error) => !(e instanceof RangeError),
      p,
    );
});
