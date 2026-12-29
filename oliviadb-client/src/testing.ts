// SPDX-License-Identifier: Apache-2.0
/**
 * An OliviaDB server in a Docker container for tests, with Node's own modules and the `docker`
 * command (no dependency). Import it from `@olivia-db/client/testing`.
 *
 *     const db = new OliviaDbContainer("ghcr.io/oliviadb/oliviadb:0.7.1", { schema: "ledger.olv" });
 *     db.addKey("teller");
 *     db.addKey("support", { attrs: { branch: "B1" } });
 *     await db.start();
 *     const http = db.http("teller");            // OliviaDbClient
 *     const native = await db.connect("teller"); // NativeClient
 *     await db.restartWith("ledger-v2.olv");     // same ports, keys and data
 *     db.cli("schema", "check", "/data/schema.olv");
 *     db.stop();
 *
 * The server runs the image's `oliviadb-server` with a certificate made at the first start
 * (trusted by the clients this class returns); the network API and the native protocol keep
 * their ports across a restart. Keys are configuration: add them before `start()`.
 *
 * No Docker: `OliviaDbServer` runs the `oliviadb-server` binary as a process in its ephemeral mode (below).
 */
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, createSign, generateKeyPairSync, randomBytes, randomInt } from "node:crypto";
import type { KeyObject } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import net from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { sendBatch } from "./batching.ts";
import { OliviaDbClient } from "./index.ts";
import type { ClientOptions } from "./index.ts";
import { NativeClient } from "./native.ts";

const HTTP_PORT = 8443;
const NATIVE_PORT = 7655;
/** Label attached to every container created by {@link OliviaDbContainer} (OliviaDB/oliviadb#956).
 *  Reaping only ever inspects containers carrying this label. */
export const CONTAINER_LABEL = "org.olivia-db.testing";
/** `<host>/<pid>-<hex>`: a PID is looked up only on the host that wrote it, since one Docker daemon
 *  may serve several. */
const SESSION_LABEL = `${hostname()}/${process.pid}-${randomBytes(4).toString("hex")}`;
const activeContainers = new Set<string>();
let exitHookRegistered = false;

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    for (const cid of activeContainers) {
      spawnSync("docker", ["rm", "-f", "-v", cid], { stdio: "ignore" });
    }
    activeContainers.clear();
  });
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes containers carrying `org.olivia-db.testing=<host>/<pid>-<hex>` of this host whose
 *  owning test process is no longer alive. Containers without that label are never touched. */
export function reapDeadContainers(): string[] {
  const r = docker(
    ["ps", "-a", "--filter", `label=${CONTAINER_LABEL}`, "--format", `{{.ID}}\t{{.Label "${CONTAINER_LABEL}"}}`],
    false,
  );
  if (r.status !== 0) return [];
  const removed: string[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [cid, val] = trimmed.split("\t");
    if (!cid || !val) continue;
    const m = /^(.*)\/(\d+)-[0-9a-f]+$/.exec(val);
    if (!m || m[1] !== hostname()) continue;
    const ownerPid = Number(m[2]);
    if (ownerPid === process.pid || pidAlive(ownerPid)) continue;
    const rm = docker(["rm", "-f", "-v", cid], false);
    if (rm.status === 0) removed.push(cid);
  }
  return removed;
}

const JWT_ISSUER = "oliviadb-test";
const JWT_AUDIENCE = "oliviadb-test";
const JWT_TENANT_CLAIM = "oliviadb_tenant";
const JWT_KID = "test-1";
/** Operations per transaction of `loadNdjson` (the server's default `txn scope cross` bound). */
export const DEFAULT_BATCH_SIZE = 16;

const START =
  "set -e; umask 077; if [ ! -s /data/tls/server.pem ]; then mkdir -p /data/tls; " +
  "openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 -subj /CN=localhost " +
  "-addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -addext 'basicConstraints=critical,CA:FALSE' " +
  "-keyout /data/tls/server.key -out /data/tls/server.pem 2>/dev/null; fi; " +
  "exec oliviadb-server --config /data/config.json";

interface KeyEntry {
  tenant: string;
  principal: string;
  attrs: Record<string, string>;
  scopes: string[];
  secret: string;
}

/** The operations of an NDJSON fixture with their line numbers: one JSON object per line; blank
 *  lines and lines that start with `#` are skipped. */
export function ndjsonOperations(text: string): { line: number; op: Record<string, unknown> }[] {
  const ops: { line: number; op: Record<string, unknown> }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const t = raw.trim();
    if (t === "" || t.startsWith("#")) return;
    let op: unknown;
    try {
      op = JSON.parse(t);
    } catch (e) {
      throw new Error(`fixture line ${i + 1}: ${(e as Error).message}`, { cause: e });
    }
    if (op === null || typeof op !== "object" || Array.isArray(op))
      throw new Error(`fixture line ${i + 1}: an operation must be a JSON object`);
    ops.push({ line: i + 1, op: op as Record<string, unknown> });
  });
  return ops;
}

/** Seeds an NDJSON fixture (a path, or the text itself when it holds a newline or starts with
 *  `{`) through `POST /v1/txn`, one atomic transaction per `batchSize` operations, so
 *  the data passes the schema's checks and the profile's grants as production writes do. Under
 *  `txn scope aggregate` a transaction may write one aggregate record only: a batch of several
 *  roots is refused (403, nothing applied) and is then sent as one transaction for each run of the
 *  same root. A refused transaction applies none of its operations and rejects with an error naming
 *  its first line. Resolves to the number of operations applied. */
export async function loadNdjson(
  client: OliviaDbClient,
  fixture: string,
  batchSize: number = DEFAULT_BATCH_SIZE,
): Promise<number> {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error(`batchSize must be at least 1, got ${batchSize}`);
  const text = fixture.includes("\n") || fixture.trimStart().startsWith("{") ? fixture : readFileSync(fixture, "utf8");
  const ops = ndjsonOperations(text);
  // The default `txn scope aggregate` refuses a transaction that writes two aggregate records (403,
  // nothing applied): a batch of several roots is then sent as one transaction for each run of the
  // same root, and later batches are cut that way at once (OliviaDB/oliviadb#269).
  const paths = ops.map((o) => (typeof o.op.path === "string" ? o.op.path : ""));
  const byRoot = { value: false };
  for (let i = 0; i < ops.length; i += batchSize) {
    const sent = await sendBatch(
      paths,
      i,
      Math.min(i + batchSize, ops.length),
      (a, b) => client.request("POST", "/v1/txn", { ops: ops.slice(a, b).map((x) => x.op) }),
      byRoot,
      true,
    );
    for (const r of sent) {
      if (r.error === undefined) continue;
      throw new Error(`fixture lines from ${ops[r.start].line}: ${(r.error as Error).message}`, { cause: r.error });
    }
  }
  return ops.length;
}

function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function docker(args: string[], check = true): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.error) throw new Error(`OliviaDbContainer needs the docker command: ${r.error.message}`);
  if (check && r.status !== 0) throw new Error(`docker ${args.slice(0, 2).join(" ")}: ${r.stderr.trim()}`);
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

/** A port below the system's ephemeral range, free on 127.0.0.1. */
async function freePort(from = 20000, to = 30000, not = 0): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const p = randomInt(from, to);
    if (p === not) continue;
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(false));
      s.listen(p, "127.0.0.1", () => s.close(() => resolve(true)));
    });
    if (ok) return p;
  }
  throw new Error(`no free port in ${from}-${to - 1}`);
}

/** Configuration options for {@link OliviaDbContainer}. */
export interface ContainerOptions {
  /** The schema (`.olv` file) the server enforces. */
  schema?: string;
  /** The tenant of keys added without one (default `test`). */
  tenant?: string;
  /** Seconds the server may take to be ready (default 120). */
  startupTimeoutSeconds?: number;
  /** Run the server in its ephemeral mode (see `OliviaDbContainer.ephemeral()`). */
  ephemeral?: boolean;
  /** The host ports (on 127.0.0.1) of the HTTP and the native port, instead of free ports picked at random from
   *  20000-29999: for a CI that assigns a container its ports. A port that is taken fails `start()` as Docker says. */
  ports?: { http: number; native: number };
  /** Pick both host ports at random from `[from, to)` (free when picked) instead of 20000-29999. */
  portRange?: { from: number; to: number };
  /** The Docker container's name (`docker create --name`), for a CI that tells its containers by name. */
  name?: string;
}

function checkPort(p: number): void {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`not a port: ${p}`);
}

function checkName(name: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name))
    throw new Error(`a container name is letters, digits, _ . - and starts with a letter or digit: ${name}`);
}

/**
 * Docker-backed OliviaDB server for integration tests, providing pre-trusted HTTP and native clients,
 * multi-tenant JWT sessions, schema restarts, and CLI execution.
 *
 * @example
 * ```ts
 * import { OliviaDbContainer } from "@olivia-db/client/testing";
 *
 * const box = new OliviaDbContainer("ghcr.io/oliviadb/oliviadb:0.7.1", { ephemeral: true });
 * box.addKey("app", { attrs: { branch: "B1" } });
 * await box.start();
 * try {
 *   const http = box.http("app");
 *   console.log(box.httpUrl, Boolean(http));
 * } finally {
 *   await box.stop();
 * }
 * ```
 */
export class OliviaDbContainer {
  /** Default tenant identifier configured for keys in this container (default `"test"`). */
  readonly tenant: string;
  private schema: string | undefined;
  private readonly keys: KeyEntry[] = [];
  private id: string | undefined;
  private dir: string | undefined;
  private httpPort = 0;
  private nativePort_ = 0;
  private readonly timeoutMs: number;
  private readonly jwtAttrClaims: string[] = [];
  private readonly jwtKey: KeyObject;
  private readonly jwks: string;
  private fresh = 0;
  private isEphemeral = false;
  private fixedPorts: { http: number; native: number } | undefined;
  private range: { from: number; to: number } | undefined;
  private containerName: string | undefined;

  /** Docker image name and tag launched by this container. */
  readonly image: string;

  constructor(image: string, options: ContainerOptions = {}) {
    this.image = image;
    this.schema = options.schema;
    this.tenant = options.tenant ?? "test";
    this.isEphemeral = options.ephemeral ?? false;
    if (options.ports !== undefined) this.ports(options.ports.http, options.ports.native);
    if (options.portRange !== undefined) this.portRange(options.portRange.from, options.portRange.to);
    if (options.name !== undefined) this.name(options.name);
    this.timeoutMs = (options.startupTimeoutSeconds ?? 120) * 1000;
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.jwtKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: "jwk" });
    this.jwks = JSON.stringify({
      keys: [{ kty: "EC", crv: "P-256", alg: "ES256", use: "sig", kid: JWT_KID, x: jwk.x, y: jwk.y }],
    });
  }

  /** Attribute names the test JWT issuer forwards to the server's row predicates for `freshTenant`
   *  sessions (the attributes of `addKey` are included). Configuration: give them before `start()`. */
  jwtClaims(...names: string[]): this {
    if (this.id !== undefined) throw new Error("jwtClaims: the container is started; it is configuration");
    for (const n of names) if (!this.jwtAttrClaims.includes(n)) this.jwtAttrClaims.push(n);
    return this;
  }

  /** A random key for a principal; returns it. Keys are configuration: add them before `start()`. */
  addKey(
    principal: string,
    o: {
      attrs?: Record<string, string>;
      tenant?: string;
      scopes?: string[];
      /** @deprecated since 0.6.0: use `scopes`. */
      profiles?: string[];
    } = {},
  ): string {
    if (this.id !== undefined) throw new Error("addKey: the container is started; keys are configuration");
    const tenant = o.tenant ?? this.tenant;
    if (this.keys.some((k) => k.tenant === tenant && k.principal === principal))
      throw new Error(`key for ${tenant}/${principal} given twice`);
    const secret = "olv-test-" + randomBytes(18).toString("hex");
    this.jwtClaims(...Object.keys(o.attrs ?? {}));
    this.keys.push({
      tenant,
      principal,
      attrs: o.attrs ?? {},
      scopes: o.scopes ?? o.profiles ?? ["read", "write"],
      secret,
    });
    return secret;
  }

  /** Return the generated API key secret for `principal`. Throws `Error` if unknown. */
  key(principal: string): string {
    const k = this.keys.find((e) => e.principal === principal);
    if (k === undefined) throw new Error(`no key for principal ${principal}`);
    return k.secret;
  }

  /** Runs the server in its ephemeral mode for faster tests: the store is a temporary directory inside the
   *  container, not synced to disk and thrown away when the server ends. Needs OliviaDB 0.6.0 or newer
   *  (`start()` fails with the server's log otherwise). Data does not survive a restart, so `restartWith` is
   *  refused; use a normal container for tests of a schema's evolution. Give it before `start()`. */
  ephemeral(): this {
    if (this.id !== undefined) throw new Error("ephemeral() is given before start()");
    this.isEphemeral = true;
    return this;
  }

  /** Publishes the HTTP and the native port on these host ports (on 127.0.0.1) instead of random ones. Give it
   *  before `start()`. */
  ports(http: number, native: number): this {
    if (this.id !== undefined) throw new Error("ports() is given before start()");
    checkPort(http);
    checkPort(native);
    if (http === native) throw new Error(`the HTTP and the native port must differ: ${http}`);
    this.fixedPorts = { http, native };
    this.range = undefined;
    return this;
  }

  /** Picks both host ports at random from `[from, to)` instead of from 20000-29999. Give it before `start()`. */
  portRange(from: number, to: number): this {
    if (this.id !== undefined) throw new Error("portRange() is given before start()");
    checkPort(from);
    checkPort(to - 1);
    if (to - from < 2) throw new Error(`a range of two ports at least is needed: [${from}, ${to})`);
    this.range = { from, to };
    this.fixedPorts = undefined;
    return this;
  }

  /** Names the Docker container (`docker create --name`). Give it before `start()`. */
  name(name: string): this {
    if (this.id !== undefined) throw new Error("name() is given before start()");
    checkName(name);
    this.containerName = name;
    return this;
  }

  /** The arguments of `docker create` for these host ports. */
  createArgs(http: number, native: number): string[] {
    return [
      "create", "--entrypoint", "/usr/bin/tini", "--no-healthcheck",
      "--label", `${CONTAINER_LABEL}=${SESSION_LABEL}`,
      ...(this.containerName === undefined ? [] : ["--name", this.containerName]),
      "-p", `127.0.0.1:${http}:${HTTP_PORT}`,
      "-p", `127.0.0.1:${native}:${NATIVE_PORT}`,
      this.image, "--", "sh", "-c", START,
    ]; // prettier-ignore
  }

  /** The configuration file's text (keys as digests). */
  config(): string {
    const cfg: Record<string, unknown> = {
      listen: `0.0.0.0:${HTTP_PORT}`,
      dir: this.isEphemeral ? ":memory:" : "store",
      ...(this.isEphemeral ? { ephemeral: true } : {}),
      native_listen: `0.0.0.0:${NATIVE_PORT}`,
      tls: { cert: "tls/server.pem", key: "tls/server.key" },
      jwt: {
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        jwks_file: "jwks.json",
        tenant_claim: JWT_TENANT_CLAIM,
        attr_claims: Object.fromEntries(this.jwtAttrClaims.map((a) => [a, a])),
      },
      api_keys: this.keys.map((k) => ({
        sha256: createHash("sha256").update(k.secret).digest("hex"),
        tenant: k.tenant,
        principal: k.principal,
        scopes: k.scopes,
        attrs: k.attrs,
      })),
    };
    if (this.schema !== undefined) cfg.schema = "schema.olv";
    return JSON.stringify(cfg);
  }

  private put(): void {
    const d = mkdtempSync(join(tmpdir(), "oliviadb-put-"));
    try {
      chmodSync(d, 0o755);
      writeFileSync(join(d, "config.json"), this.config(), { mode: 0o644 });
      writeFileSync(join(d, "jwks.json"), this.jwks, { mode: 0o644 });
      if (this.schema !== undefined) writeFileSync(join(d, "schema.olv"), readFileSync(this.schema), { mode: 0o644 });
      docker(["cp", `${d}/.`, `${this.id}:/data`]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }

  /** Create and start the container, wait until `/readyz` returns 200, and copy out the TLS CA certificate. */
  async start(): Promise<this> {
    if (this.keys.length === 0) throw new Error("OliviaDbContainer: give at least one key with addKey");
    reapDeadContainers();
    ensureExitHook();
    if (this.fixedPorts !== undefined) {
      this.httpPort = this.fixedPorts.http;
      this.nativePort_ = this.fixedPorts.native;
    } else {
      this.httpPort = await freePort(this.range?.from, this.range?.to);
      this.nativePort_ = await freePort(this.range?.from, this.range?.to, this.httpPort);
    }
    this.id = docker(this.createArgs(this.httpPort, this.nativePort_)).stdout.trim();
    activeContainers.add(this.id);
    try {
      this.put();
      docker(["start", this.id]);
      await this.wait();
      if (this.isEphemeral && !this.logs().includes("EPHEMERAL mode"))
        throw new Error(
          `OliviaDbContainer ephemeral: the server did not start in its ephemeral mode (it needs OliviaDB 0.6.0 or newer):\n${this.logs()}`,
        );
      this.dir = mkdtempSync(join(tmpdir(), "oliviadb-test-"));
      mkdirSync(this.dir, { recursive: true });
      docker(["cp", `${this.id}:/data/tls/server.pem`, this.caFile]);
    } catch (e) {
      this.stop();
      throw e;
    }
    return this;
  }

  /** GET /readyz on the mapped port, from the host: the core image holds no curl, so nothing is run in the
   *  container. The certificate is made at the first start and fetched after it, so it is not checked here
   *  (only readiness is asked); the clients this class returns do trust it. */
  private ready(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = https.request(
        { host: "127.0.0.1", port: this.httpPort, path: "/readyz", method: "GET", rejectUnauthorized: false, timeout: 2000 },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        },
      ); // prettier-ignore
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
      req.end();
    });
  }

  private async wait(): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      if (await this.ready()) return;
      if (docker(["inspect", "-f", "{{.State.Running}}", this.id!], false).stdout.trim() !== "true")
        throw new Error(`OliviaDB exited at start:\n${this.logs()}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`OliviaDB not ready after ${this.timeoutMs / 1000}s:\n${this.logs()}`);
  }

  /** Stops the server, replaces the schema (none given: the same file is read again) and starts it
   *  on the same data directory, ports and keys; resolves when it is ready. */
  async restartWith(schema?: string): Promise<this> {
    if (this.isEphemeral)
      throw new Error(
        "restartWith: an ephemeral container forgets its data at a restart; use a container without ephemeral to test a schema's evolution",
      );
    if (this.id === undefined) throw new Error("restartWith: the container is not started");
    if (schema !== undefined) this.schema = schema;
    docker(["stop", "-t", "10", this.id]);
    this.put();
    docker(["start", this.id]);
    try {
      await this.wait();
    } catch (e) {
      throw new Error(`OliviaDB did not come up after the restart: ${(e as Error).message}`, { cause: e });
    }
    return this;
  }

  /** Remove the container, its anonymous volumes, and the temporary certificate directory. Safe to call twice. */
  stop(): void {
    if (this.id !== undefined) {
      activeContainers.delete(this.id);
      docker(["rm", "-f", "-v", this.id], false);
      this.id = undefined;
    }
    if (this.dir !== undefined) {
      rmSync(this.dir, { recursive: true, force: true });
      this.dir = undefined;
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    this.stop();
    return Promise.resolve();
  }

  /** The server's certificate (PEM file), the trust anchor of `http()` and `connect()`. */
  get caFile(): string {
    if (this.dir === undefined) throw new Error("the container is not started");
    return join(this.dir, "ca.pem");
  }

  /** Base HTTPS URL of the container's network API (`https://localhost:<port>`). */
  get httpUrl(): string {
    return `https://localhost:${this.httpPort}`;
  }

  /** Host TCP port mapped to the container's native TLS listener. */
  get nativePort(): number {
    return this.nativePort_;
  }

  /** Create an {@link OliviaDbClient} authenticated as `principal` and trusting the container's certificate. */
  http(principal: string, options: Partial<ClientOptions> = {}): OliviaDbClient {
    return new OliviaDbClient({ baseUrl: this.httpUrl, apiKey: this.key(principal), caFile: this.caFile, ...options });
  }

  /** Open a TLS {@link NativeClient} authenticated as `principal`. */
  connect(principal: string): Promise<NativeClient> {
    return NativeClient.connectTls("localhost", this.nativePort_, "token", this.key(principal), {
      caFile: this.caFile,
    });
  }

  /** Seeds an NDJSON fixture as `principal` (see `loadNdjson`); resolves to the operations applied. */
  async loadNdjson(principal: string, fixture: string, batchSize = DEFAULT_BATCH_SIZE): Promise<number> {
    const h = this.http(principal);
    try {
      return await loadNdjson(h, fixture, batchSize);
    } finally {
      h.close();
    }
  }

  /** A session of a brand-new tenant (`test-1`, `test-2`, ...) for one test, without a new key in
   *  the configuration or a restart: a bearer JWT signed by this container's own test key (the
   *  server trusts it through its `jwt` configuration). Attribute names beyond those of `addKey`
   *  must be declared with `jwtClaims` before `start()`. */
  freshTenant(principal: string, o: { attrs?: Record<string, string>; profiles?: string[] } = {}): TenantSession {
    this.fresh += 1;
    return this.tenantSession(`test-${this.fresh}`, principal, o);
  }

  /** A session of a named tenant (a bearer JWT; see `freshTenant`). */
  tenantSession(
    tenant: string,
    principal: string,
    o: { attrs?: Record<string, string>; profiles?: string[] } = {},
  ): TenantSession {
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      sub: principal,
      [JWT_TENANT_CLAIM]: tenant,
      iat: now,
      exp: now + 3600,
      scope: (o.profiles ?? ["read", "memory"]).map((p) => (p.startsWith("oliviadb.") ? p : `oliviadb.${p}`)).join(" "),
    };
    for (const [k, v] of Object.entries(o.attrs ?? {})) if (!(k in claims)) claims[k] = v;
    const signing = `${b64u(JSON.stringify({ alg: "ES256", typ: "JWT", kid: JWT_KID }))}.${b64u(JSON.stringify(claims))}`;
    const sig = createSign("SHA256").update(signing).sign({ key: this.jwtKey, dsaEncoding: "ieee-p1363" });
    return new TenantSession(this, tenant, principal, `${signing}.${b64u(sig)}`);
  }

  /** Runs `oliviadb ARGS...` in the container. */
  cli(...args: string[]): { status: number; stdout: string; stderr: string } {
    if (this.id === undefined) throw new Error("cli: the container is not started");
    return docker(["exec", this.id, "oliviadb", ...args], false);
  }

  /** Return the last 50 lines of container stdout and stderr, or `""` when not started. */
  logs(): string {
    if (this.id === undefined) return "";
    const r = docker(["logs", "--tail", "50", this.id], false);
    return r.stdout + r.stderr;
  }
}

/** A tenant of its own, authenticated by a bearer JWT of the container's test issuer. */
export class TenantSession {
  private readonly container: OliviaDbContainer;
  /** Isolated tenant identifier issued for this session. */
  readonly tenant: string;
  /** Principal name encoded in the session's bearer JWT. */
  readonly principal: string;
  /** Signed ES256 bearer JWT accepted by the container's test JWKS. */
  readonly token: string;

  constructor(container: OliviaDbContainer, tenant: string, principal: string, token: string) {
    this.container = container;
    this.tenant = tenant;
    this.principal = principal;
    this.token = token;
  }

  /** Create an {@link OliviaDbClient} authenticated with this tenant session's bearer JWT. */
  http(options: Partial<ClientOptions> = {}): OliviaDbClient {
    return new OliviaDbClient({
      baseUrl: this.container.httpUrl,
      token: this.token,
      caFile: this.container.caFile,
      ...options,
    });
  }

  /** Open a TLS {@link NativeClient} authenticated with this tenant session's bearer JWT. */
  connect(): Promise<NativeClient> {
    return NativeClient.connectTls("localhost", this.container.nativePort, "bearer", this.token, {
      caFile: this.container.caFile,
    });
  }

  /** Seeds an NDJSON fixture into this tenant (see `loadNdjson`). */
  async loadNdjson(fixture: string, batchSize = DEFAULT_BATCH_SIZE): Promise<number> {
    const h = this.http();
    try {
      return await loadNdjson(h, fixture, batchSize);
    } finally {
      h.close();
    }
  }
}

/** Configuration options for {@link OliviaDbServer}. */
export interface ServerOptions {
  /** The `oliviadb-server` file (default: the environment variable `OLIVIADB_SERVER_BIN`). */
  binary?: string;
  /** The schema (`.olv` file) the server loads. */
  schema?: string;
  /** Names the temporary directory and the process's log, for a CI that tells its servers apart (default `oliviadb-test`). */
  name?: string;
  /** The two ports (HTTP, native) are picked free from `from` to `to`, both included (default 20000-29999):
   *  `{ from: 18592, to: 18593 }` is a range of exactly two ports. */
  portRange?: { from: number; to: number };
  /** The principal of the key: for a typed schema, the service its profile is written for (default `tester`). */
  principal?: string;
  /** The scopes of the key: `read`, `write`, `admin` (default `read`, `write`). */
  scopes?: string[];
  /** @deprecated since 0.6.0: use `scopes`; `scopes` wins when both are given. */
  profiles?: string[];
  /** How long `start()` waits for both ports, in milliseconds (default 20000). */
  readyTimeoutMs?: number;
}

/** The configuration `OliviaDbServer` writes: the ephemeral store, one key (as a digest) of one tenant. */
export function serverConfig(
  httpPort: number,
  nativePort: number,
  key: string,
  options: Pick<ServerOptions, "principal" | "scopes" | "profiles"> & { schema?: boolean } = {},
): string {
  return JSON.stringify({
    listen: `127.0.0.1:${httpPort}`,
    dir: ":memory:",
    ephemeral: true,
    native_listen: `127.0.0.1:${nativePort}`,
    tls: { cert: "server.pem", key: "server.key" },
    ...(options.schema ? { schema: "schema.olv" } : {}),
    api_keys: [
      {
        sha256: createHash("sha256").update(key).digest("hex"),
        tenant: "test",
        principal: options.principal ?? "tester",
        scopes: options.scopes ?? options.profiles ?? ["read", "write"],
        attrs: {},
      },
    ],
  });
}

/**
 * An `oliviadb-server` process in its ephemeral mode, for tests on a machine without Docker or where the
 * Docker daemon is the slow part (OliviaDB/oliviadb#119): the store is a temporary directory (nothing is
 * synced), the server is ready in a fraction of a second, and `stop()` stops it and removes the directory.
 * It has the connection side of `OliviaDbContainer` (`http()`, `connect()`, `caFile`, `httpUrl`, `nativePort`,
 * `key`) for one tenant (`test`) and one principal. `openssl` on the path makes the test certificate.
 *
 * @example
 * ```ts
 * import { OliviaDbServer } from "@olivia-db/client/testing";
 * const srv = await OliviaDbServer.start({ name: "ledger-it-1", schema: "bank.olv" });
 * try {
 *   const http = srv.http();
 *   console.log(srv.httpUrl, Boolean(http));
 * } finally {
 *   await srv.stop();
 * }
 * ```
 */
export class OliviaDbServer {
  /** Generated API key secret for the test principal. */
  readonly key: string;
  private proc: ChildProcess;
  private dir: string;
  private httpPort: number;
  private nativePort_: number;

  private constructor(proc: ChildProcess, dir: string, httpPort: number, nativePort: number, key: string) {
    this.proc = proc;
    this.dir = dir;
    this.httpPort = httpPort;
    this.nativePort_ = nativePort;
    this.key = key;
  }

  /** Generate a self-signed TLS certificate, spawn the ephemeral server binary, and wait until both ports listen. */
  static async start(options: ServerOptions = {}): Promise<OliviaDbServer> {
    const range = options.portRange;
    // A port can be taken between its choice here and the server's bind: then other ports, three
    // times in all. A range of two ports leaves no other choice.
    for (let attempt = 1; ; attempt++) {
      try {
        return await OliviaDbServer.launch(options);
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes("Address already in use")) throw e;
        if (range !== undefined && range.to - range.from === 1)
          throw new Error(
            `OliviaDbServer: a port of the range ${range.from}-${range.to} you gave is in use: ${e.message}`,
            { cause: e },
          );
        if (attempt === 3) throw e;
      }
    }
  }

  private static async launch(options: ServerOptions): Promise<OliviaDbServer> {
    const range = options.portRange;
    if (
      range !== undefined &&
      !(
        Number.isInteger(range.from) &&
        Number.isInteger(range.to) &&
        range.from >= 1 &&
        range.from < range.to &&
        range.to <= 65535
      )
    )
      throw new Error(`portRange ${range.from}-${range.to} (both included): need 1 <= from < to <= 65535`);
    const name = options.name ?? "oliviadb-test";
    checkName(name);
    const binary = options.binary ?? process.env.OLIVIADB_SERVER_BIN ?? "";
    if (binary === "")
      throw new Error("OliviaDbServer: give the oliviadb-server file with binary or OLIVIADB_SERVER_BIN");
    const dir = mkdtempSync(join(tmpdir(), `${name}-`));
    let proc: ChildProcess | undefined;
    const cleanup = async (): Promise<void> => {
      if (proc !== undefined && proc.exitCode === null) {
        const ended = new Promise<void>((resolve) => proc!.once("exit", () => resolve()));
        proc.kill();
        await ended;
      }
      rmSync(dir, { recursive: true, force: true });
    };
    try {
      // freePort takes a half-open range; the server's range includes its upper bound (#571)
      const upper = range === undefined ? undefined : range.to + 1;
      const http = await freePort(range?.from, upper);
      const native = await freePort(range?.from, upper, http);
      const key = `olv-test-${randomBytes(18).toString("hex")}`;
      const ssl = spawnSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:P-256",
          "-nodes",
          "-days",
          "2",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost,IP:127.0.0.1",
          "-addext",
          "basicConstraints=critical,CA:FALSE",
          "-keyout",
          "server.key",
          "-out",
          "server.pem",
        ],
        { cwd: dir, stdio: "ignore", timeout: 30000 },
      );
      if (ssl.error || ssl.status !== 0)
        throw new Error(
          `OliviaDbServer: openssl did not make the certificate${ssl.error ? `: ${ssl.error.message}` : ""}`,
        );
      if (options.schema !== undefined) copyFileSync(options.schema, join(dir, "schema.olv"));
      writeFileSync(
        join(dir, "config.json"),
        serverConfig(http, native, key, { ...options, schema: options.schema !== undefined }),
      );
      const log = openSync(join(dir, "server.log"), "w");
      proc = spawn(binary, ["--config", "config.json"], { cwd: dir, stdio: ["ignore", log, log] });
      let spawnError: Error | undefined;
      proc.once("error", (e) => (spawnError = e));
      const logText = (): string => {
        try {
          return readFileSync(join(dir, "server.log"), "utf8");
        } catch {
          return "(no log)";
        }
      };
      const end = Date.now() + (options.readyTimeoutMs ?? 20000);
      for (;;) {
        if (spawnError !== undefined) throw new Error(`OliviaDbServer: ${spawnError.message}`);
        if (proc.exitCode !== null)
          throw new Error(`OliviaDbServer: the server ended with ${proc.exitCode}:\n${logText()}`);
        // The server's own line too: an open port may be another process's, ours not yet ended.
        const listening = logText().includes(`listening on 127.0.0.1:${http} `);
        if (listening && (await portOpen(http)) && (await portOpen(native))) {
          if (!logText().includes("EPHEMERAL mode"))
            throw new Error(
              `OliviaDbServer: the server did not start in its ephemeral mode (it needs OliviaDB 0.6.0 or newer):\n${logText()}`,
            );
          return new OliviaDbServer(proc, dir, http, native, key);
        }
        if (Date.now() > end)
          throw new Error(
            `OliviaDbServer: not listening after ${(options.readyTimeoutMs ?? 20000) / 1000} s:\n${logText()}`,
          );
        await new Promise((r) => setTimeout(r, 20));
      }
    } catch (e) {
      await cleanup();
      throw e;
    }
  }

  /** Base HTTPS URL of the server's network API (`https://localhost:<port>`). */
  get httpUrl(): string {
    return `https://localhost:${this.httpPort}`;
  }

  /** TCP port of the server's native TLS listener. */
  get nativePort(): number {
    return this.nativePort_;
  }

  /** The server's certificate (PEM file), the trust anchor of `http()` and `connect()`. */
  get caFile(): string {
    return join(this.dir, "server.pem");
  }

  /** Create an {@link OliviaDbClient} connected to this server and trusting its certificate. */
  http(options: Partial<ClientOptions> = {}): OliviaDbClient {
    return new OliviaDbClient({ baseUrl: this.httpUrl, apiKey: this.key, caFile: this.caFile, ...options });
  }

  /** Open a TLS {@link NativeClient} connected to this server. */
  connect(): Promise<NativeClient> {
    return NativeClient.connectTls("localhost", this.nativePort_, "token", this.key, { caFile: this.caFile });
  }

  /** Stops the server and removes its directory; safe to call twice. */
  async stop(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      const ended = new Promise<void>((resolve) => this.proc.once("exit", () => resolve()));
      this.proc.kill();
      await ended;
    }
    rmSync(this.dir, { recursive: true, force: true });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.stop();
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.setTimeout(200);
    s.once("connect", () => s.end(() => resolve(true)));
    s.once("error", () => resolve(false));
    s.once("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}
