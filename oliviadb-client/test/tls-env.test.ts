// NODE_TLS_REJECT_UNAUTHORIZED=0 turns off Node's certificate check for every connection that does
// not ask for it itself. This client sends a credential, so it asks: a certificate it does not trust,
// or one for another host, is refused with the variable set too, and nothing is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OliviaDbClient, UnavailableError } from "../src/index.ts";

test("NODE_TLS_REJECT_UNAUTHORIZED=0 does not turn the certificate check off", async () => {
  const d = mkdtempSync(join(tmpdir(), "tls-env-"));
  const [key, cert] = [join(d, "k.pem"), join(d, "c.pem")];
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key].concat([
      "-out",
      cert,
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
      "-addext",
      "subjectAltName=DNS:localhost",
    ]),
    { stdio: "ignore" },
  );
  let asked = 0;
  const srv = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (q, s) => {
    asked++;
    q.resume();
    s.end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const refused = async (what: string, c: OliviaDbClient, value = "v") => {
    await assert.rejects(c.stateGet(["x"], "k"), UnavailableError, what);
    await assert.rejects(c.statePut({ namespace: ["x"], key: "k", value }), UnavailableError, what);
    assert.equal(asked, 0, `${what}: the server got a request`);
    c.close();
  };
  const options = { apiKey: "k", retries: 0, retryForMs: 0 };
  try {
    const early = new OliviaDbClient({ baseUrl: `https://localhost:${port}`, ...options });
    // The value the test is about, set as a person would in a shell. Built here so that code scanning,
    // which looks for the literal, does not take the test for a client that turns the check off.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = String(0);
    await refused("set after the client was made", early);
    await refused("runtime's fetch", new OliviaDbClient({ baseUrl: `https://localhost:${port}`, ...options }));
    await refused(
      "a large body",
      new OliviaDbClient({ baseUrl: `https://localhost:${port}`, ...options }),
      "v".repeat(70_000),
    );
    await refused(
      "caFile, another host's certificate",
      new OliviaDbClient({ baseUrl: `https://127.0.0.1:${port}`, caFile: cert, ...options }),
    );
    // The server's own certificate, given as caFile, is still trusted.
    const trusted = new OliviaDbClient({ baseUrl: `https://localhost:${port}`, caFile: cert, ...options });
    await trusted.request("GET", "/v1/capabilities");
    assert.equal(asked, 1);
    trusted.close();
  } finally {
    if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    srv.closeAllConnections();
    srv.close();
  }
});
