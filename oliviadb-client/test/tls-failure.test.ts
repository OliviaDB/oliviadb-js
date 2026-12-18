// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#400: a certificate the client does not trust means the request never reached the
// server. It is an UnavailableError that says so and is not retryable; it was OutcomeUnknownError
// ("may have been applied"), also for reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OliviaDbClient, UnavailableError } from "../src/index.ts";

test("an untrusted server certificate is not 'outcome unknown'", async () => {
  const d = mkdtempSync(join(tmpdir(), "tls-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      join(d, "k.pem"),
      "-out",
      join(d, "c.pem"),
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  const srv = createServer({ key: readFileSync(join(d, "k.pem")), cert: readFileSync(join(d, "c.pem")) }, (_q, s) =>
    s.end("{}"),
  );
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const c = new OliviaDbClient({ baseUrl: `https://localhost:${port}`, apiKey: "k" });
    await assert.rejects(c.stateGet(["x"], "k"), (e: unknown) => {
      assert.ok(e instanceof UnavailableError, String(e));
      assert.equal(e.retryable, false);
      assert.match((e as Error).message, /did not reach the server/);
      return true;
    });
    await assert.rejects(c.statePut({ namespace: ["x"], key: "k", value: 1 }), UnavailableError);
  } finally {
    srv.close();
  }
});
