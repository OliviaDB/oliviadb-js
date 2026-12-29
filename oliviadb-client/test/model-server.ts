// SPDX-License-Identifier: Apache-2.0
// A development server for the model tests: OLIVIADB_SERVER_BIN, as the other live tests.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, openSync, closeSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const BIN = process.env.OLIVIADB_SERVER_BIN;
export const skip = BIN ? false : "no server to start (OLIVIADB_SERVER_BIN)";

const freePort = (): Promise<number> =>
  new Promise((done, fail) => {
    const s = createServer();
    s.on("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });

export class ModelServer {
  readonly url: string;
  readonly #dir: string;
  readonly #process: ChildProcess;

  private constructor(url: string, dir: string, process: ChildProcess) {
    this.url = url;
    this.#dir = dir;
    this.#process = process;
  }

  /** A server of the schema with the API keys `k-rw` (read, write) and `k-read` (read). */
  static async start(schema: string, principal = "app", extra: object = {}): Promise<ModelServer> {
    const dir = mkdtempSync(join(tmpdir(), "oliviadb-model-"));
    const api_keys = [
      ["k-rw", ["read", "write"]],
      ["k-read", ["read"]],
    ].map(([text, scopes]) => {
      const r = spawnSync(BIN!, ["--hash-key", "-"], { input: text as string, encoding: "utf8", timeout: 60_000 });
      return { sha256: r.stdout.trim(), tenant: "t", principal, scopes };
    });
    writeFileSync(join(dir, "schema.olv"), schema);
    // A port can be taken between its choice and the server's bind: then another one, three times in all.
    for (let attempt = 1; ; attempt++) {
      const port = await ModelServer.freePort();
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ listen: `127.0.0.1:${port}`, dir: "data", schema: "schema.olv", api_keys, ...extra }),
      );
      const log = openSync(join(dir, "server.log"), "w");
      const proc = spawn(BIN!, ["--config", "config.json"], { cwd: dir, stdio: ["ignore", log, log] });
      closeSync(log);
      const server = new ModelServer(`http://127.0.0.1:${port}`, dir, proc);
      for (let i = 0; i < 300 && proc.exitCode === null; i++) {
        try {
          if ((await fetch(`${server.url}/readyz`, { signal: AbortSignal.timeout(2000) })).ok) return server;
        } catch {
          // not listening yet
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      const text = readFileSync(join(dir, "server.log"), "utf8");
      if (attempt < 3 && text.includes("Address already in use")) continue;
      await server.close();
      throw new Error(`the server did not start: ${text}`);
    }
  }

  /** Where the port of a start comes from; a test gives a taken one. */
  static freePort: () => Promise<number> = freePort;

  /** `kill -9`: the connections are cut without a word. */
  async kill(): Promise<void> {
    const gone = new Promise((done) => this.#process.once("exit", done));
    this.#process.kill("SIGKILL");
    await gone;
  }

  async close(): Promise<void> {
    if (this.#process.exitCode === null && this.#process.signalCode === null) {
      const gone = new Promise((done) => this.#process.once("exit", done));
      this.#process.kill("SIGTERM");
      const t = setTimeout(() => this.#process.kill("SIGKILL"), 30_000);
      await gone;
      clearTimeout(t);
    }
    rmSync(this.#dir, { recursive: true, force: true });
  }
}
