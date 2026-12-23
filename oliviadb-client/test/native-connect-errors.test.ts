// SPDX-License-Identifier: Apache-2.0
// A failed connect of the native client is an OliviaDbError with the right `retryable` (OliviaDB/oliviadb#944).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as tls from "node:tls";
import { NativeClient } from "../src/native.ts";
import { OliviaDbError } from "../src/index.ts";

const failure = (retryable: boolean) => (e: unknown) => e instanceof OliviaDbError && e.retryable === retryable;

const listen = (server: net.Server) =>
  new Promise<number>((res) => server.listen(0, "127.0.0.1", () => res((server.address() as net.AddressInfo).port)));

test("a closed port is retryable", async () => {
  const server = net.createServer();
  const port = await listen(server);
  server.close();
  await assert.rejects(NativeClient.connectTcp("127.0.0.1", port, "token", "k"), failure(true));
  await assert.rejects(NativeClient.connectTls("127.0.0.1", port, "token", "k"), failure(true));
  await assert.rejects(NativeClient.connectUnix(join(tmpdir(), "no-such-oliviadb.sock"), "token", "k"), failure(true));
});

test("an untrusted certificate is not retryable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "olv"));
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2"],
      ...["-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"],
      ...["-keyout", join(dir, "server.key"), "-out", join(dir, "server.pem")],
    ],
    { stdio: "ignore" },
  );
  const server = tls.createServer({
    key: readFileSync(join(dir, "server.key")),
    cert: readFileSync(join(dir, "server.pem")),
  });
  server.on("tlsClientError", () => {});
  const port = await listen(server);
  try {
    await assert.rejects(NativeClient.connectTls("127.0.0.1", port, "token", "k"), failure(false));
  } finally {
    server.close();
    rmSync(dir, { recursive: true });
  }
});
