// SPDX-License-Identifier: Apache-2.0
// A body the server refuses (413) is a 413, not "may have been applied" (OliviaDB/oliviadb#175,
// the point of #167). The stub answers and closes before it has read the body, as a server with
// a body limit does; the client's send then fails with EPIPE or a reset and the answer is still
// there. The rule is the network API's retry contract (core docs/network-api.md, "Errors"): an
// answer that says "not done" ends the request; with no answer the failure stands.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OliviaDbClient, OliviaDbError, OutcomeUnknownError } from "../src/index.ts";

const PROBLEM = JSON.stringify({
  type: "https://olivia-db.com/problems/payload-too-large",
  title: "too large",
  detail: "body",
  retryable: false,
});

async function refusing(answer: boolean): Promise<{ url: string; close: () => void }> {
  const srv = net.createServer((c) => {
    let buf = "";
    c.on("error", () => {});
    c.on("data", (d) => {
      buf += d.toString("latin1");
      if (!buf.includes("\r\n\r\n")) return;
      c.removeAllListeners("data");
      if (answer) {
        c.end(
          `HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/problem+json\r\nConnection: close\r\nContent-Length: ${PROBLEM.length}\r\n\r\n${PROBLEM}`,
        );
      } else {
        c.destroy();
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, close: () => srv.close() };
}

const big = { namespace: ["big"], key: "k", value: { c: "x".repeat(8_000_000) } };

test("a refusal is read before the send failure counts (#175)", async () => {
  const s = await refusing(true);
  try {
    const c = new OliviaDbClient({ baseUrl: s.url, apiKey: "k", retries: 1, timeoutMs: 5000 });
    await assert.rejects(c.statePut(big), (e: unknown) => {
      assert.ok(e instanceof OliviaDbError);
      assert.ok(!(e instanceof OutcomeUnknownError), String(e));
      assert.equal(e.status, 413);
      return true;
    });
  } finally {
    s.close();
  }
});

test("no answer stays unknown (#175)", async () => {
  const s = await refusing(false);
  try {
    const c = new OliviaDbClient({ baseUrl: s.url, apiKey: "k", retries: 1, timeoutMs: 5000 });
    await assert.rejects(c.statePut(big), OutcomeUnknownError);
  } finally {
    s.close();
  }
});

test("over TLS with the client's own CA, a refusal is read too (#175)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oliviadb-413-"));
  try {
    try {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          join(dir, "k.pem"),
          "-out",
          join(dir, "c.pem"),
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost,IP:127.0.0.1",
        ],
        { stdio: "ignore" },
      );
    } catch {
      t.skip("openssl is not available");
      return;
    }
    const refuse = (q: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      // refuse before the body is read, and close
      res.writeHead(413, { "content-type": "application/problem+json", connection: "close" });
      res.end(PROBLEM);
      q.socket.destroySoon();
    };
    const srv = https.createServer(
      { key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) },
      refuse,
    );
    srv.on("checkContinue", refuse); // a server with a body limit answers instead of saying 100
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const url = `https://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
      const c = new OliviaDbClient({
        baseUrl: url,
        apiKey: "k",
        retries: 1,
        timeoutMs: 5000,
        caFile: join(dir, "c.pem"),
      });
      await assert.rejects(c.statePut(big), (e: unknown) => {
        assert.ok(e instanceof OliviaDbError);
        assert.ok(!(e instanceof OutcomeUnknownError), String(e));
        assert.equal(e.status, 413);
        return true;
      });
      c.close();
    } finally {
      srv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
