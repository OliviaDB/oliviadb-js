// SPDX-License-Identifier: Apache-2.0
/**
 * OliviaDB in this Node.js process, as SQLite is for relational code: no socket, no container, no
 * server process, never a network listener (core `docs/embedded-database.md`).
 *
 * A database on disk, which stays, in the layout of a server's data directory:
 *
 *     const db = await Embedded.openAt("ledger.db", readFileSync("ledger.olv", "utf8"));
 *     const client = db.client("acme", "svc"); // tenant, principal
 *     await client.request("POST", "/v1/aggregates/Account/A1", { fields: { balance: "10.50" } });
 *     await db.close();
 *
 * Its calls wait for the disk, so they run on Node's thread pool (`UV_THREADPOOL_SIZE`, 4 by
 * default). A database belongs to the thread that opened it: it cannot be posted to a worker, and a
 * second open of its directory, by a worker or a `cluster` process, is refused. Send the requests to
 * the thread that has it.
 *
 * A temporary database for tests, one tenant per `freshTenant`, removed when it is closed:
 *
 *     const store = Embedded.open(readFileSync("ledger.olv", "utf8"));
 *     const client = store.freshTenant("svc"); // a tenant no other client sees
 *     client.loadNdjson(readFileSync("seed.ndjson", "utf8"));
 *     const db = new Db(client);               // generated typed code runs unchanged
 *     store.close();
 *
 * Its calls are synchronous (the engine answers in memory); the methods that answer a request are
 * `async` so the client is a drop-in for `OliviaDbClient` in `Db`.
 *
 * The engine is an N-API addon (`embedded.node`, built from the core's `oliviadb-embedded-node`).
 * It is found at `OLIVIADB_EMBEDDED_LIB` (a file), else in this package's
 * `native/<os>-<arch>/embedded.node`.
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OliviaDbError } from "@olivia-db/client";
import type { HttpTransport } from "@olivia-db/client/dsl";
import { isMuslRefusal, NO_MUSL_LIBRARY } from "./musl.ts";

/** The C ABI version of the library this binding was written for. */
export const ABI_VERSION = 2;

interface Addon {
  abiVersion(): number;
  open(schema: string): number;
  freshTenant(handle: number): string;
  request(
    handle: number,
    tenant: string,
    principal: string,
    method: string,
    path: string,
    body: string | null,
  ): { status: number; body: string };
  loadNdjson(handle: number, tenant: string, principal: string, text: string): number;
  close(handle: number): void;
  openAt(dir: string, schema: string, mode: number, durability: number): Promise<number>;
  requestAsync(
    handle: number,
    admin: number,
    tenant: string,
    principal: string,
    method: string,
    path: string,
    body: string | null,
  ): Promise<{ status: number; body: string }>;
  loadNdjsonAsync(handle: number, tenant: string, principal: string, text: string): Promise<number>;
  shutdown(handle: number): Promise<null>;
  backup(handle: number, out: string): Promise<null>;
  restore(backup: string, dir: string): Promise<null>;
  releaseHistory(handle: number): Promise<string | null>;
}

/** What `openAt` may do: `create` needs a missing or empty directory, `open` an existing database. */
export type Mode = "create" | "open" | "openOrCreate";

/** `synced`: a commit is on disk before its call is answered. `mayLoseDataOnPowerFailure`: no sync; a
 *  crash of the system or a power failure can lose acknowledged writes and can leave a database that does
 *  not open. A killed process loses nothing with either. */
export type Durability = "synced" | "mayLoseDataOnPowerFailure";

/** Options controlling how {@link Embedded.openAt} opens or creates an on-disk database directory. */
export interface OpenOptions {
  /** Default `openOrCreate`. */
  mode?: Mode;
  /** Default `synced`. */
  durability?: Durability;
}

const MODES: Record<Mode, number> = { create: 0, open: 1, openOrCreate: 2 };
const DURABILITY: Record<Durability, number> = { synced: 0, mayLoseDataOnPowerFailure: 1 };

/** A failure of the embedded library itself (not found, another ABI version, a refused schema, a
 *  closed store). A refusal of a request is an `OliviaDbError`, as over HTTP. */
export class EmbeddedError extends Error {
  /** Standard error name (`"EmbeddedError"`). */
  override readonly name: string = "EmbeddedError";
}

/** The platform directory of the package's copies: linux-x86_64, linux-aarch64, macos-aarch64, macos-x86_64. */
export function platform(): string {
  const os = process.platform === "darwin" ? "macos" : process.platform;
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  return `${os}-${arch}`;
}

let loaded: { addon: Addon; source: string } | undefined;

/** Where the loaded library came from: "environment" or "package" (undefined before the first use). */
export function librarySource(): string | undefined {
  return loaded?.source;
}

function load(): Addon {
  if (loaded) return loaded.addon;
  const env = process.env.OLIVIADB_EMBEDDED_LIB;
  const packaged = fileURLToPath(new URL(`../native/${platform()}/embedded.node`, import.meta.url));
  let file: string;
  let source: string;
  if (env) {
    file = env;
    source = "environment";
  } else if (existsSync(packaged)) {
    file = packaged;
    source = "package";
  } else {
    throw new EmbeddedError(
      `oliviadb embedded: this package has no library for ${platform()}; set OLIVIADB_EMBEDDED_LIB to the file`,
    );
  }
  const mod = { exports: {} } as { exports: Addon };
  try {
    // dlopen takes any file name; the core's library is named liboliviadb_embedded_node.<so|dylib>.
    process.dlopen(mod, file);
  } catch (e) {
    const why = (e as Error).message;
    const sentence = isMuslRefusal(why) ? `${NO_MUSL_LIBRARY} ` : "";
    throw new EmbeddedError(`oliviadb embedded: ${sentence}cannot load ${file}: ${why}`, { cause: e });
  }
  const addon = mod.exports;
  const v = addon.abiVersion();
  if (v !== ABI_VERSION)
    throw new EmbeddedError(`oliviadb embedded: the library has C ABI version ${v}, this package wants ${ABI_VERSION}`);
  loaded = { addon, source };
  return addon;
}

/** Whether the library can be loaded here (for tests that skip without it). */
export function available(): boolean {
  try {
    load();
    return true;
  } catch {
    return false;
  }
}

function wrap<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof EmbeddedError || e instanceof OliviaDbError) throw e;
    throw new EmbeddedError((e as Error).message);
  }
}

// A store is a directory `oliviadb-embedded-<pid>-<n>` of the temporary directory (made by the library).
// `close()` removes it. A store that is not closed when the process ends normally (a test that failed
// before its cleanup, a forgotten close) is closed by an exit handler; a process that is killed cannot
// run it, so `open` removes the directories of processes that no longer run, once they have not been
// written for STALE_MS (OliviaDB/oliviadb#622). The age keeps a store of a process in another PID
// namespace (a container with a shared temporary directory) that is in use.
const open = new Set<Embedded>();
const STALE_MS = 10 * 60 * 1000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // another user's process: it runs
  }
}

/** Removes the store directories that a process left behind when it was killed (best effort). */
export function removeStaleStores(dir: string = tmpdir(), now: number = Date.now()): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const m = /^oliviadb-embedded-(\d+)-\d+$/.exec(name);
    if (!m || alive(Number(m[1]))) continue;
    try {
      const path = join(dir, name);
      const st = statSync(path);
      if (!st.isDirectory() || now - st.mtimeMs < STALE_MS) continue;
      rmSync(path, { recursive: true, force: true });
      removed++;
    } catch {
      // another user's, or gone already: leave it
    }
  }
  return removed;
}

const databases = new Set<EmbeddedDatabase>();

process.once("exit", () => {
  for (const database of [...databases]) database.closeAtExit();
  for (const store of [...open]) {
    try {
      store.close();
    } catch {
      // the process is ending
    }
  }
});

/**
 * An in-process OliviaDB store or persistent on-disk database opened via the embedded N-API addon.
 *
 * @example
 * ```ts
 * import { Embedded } from "@olivia-db/embedded";
 * const store = Embedded.open("aggregate Account { key id: string; balance: decimal(18, 2); }");
 * const client = store.freshTenant("svc");
 * await client.request("POST", "/v1/aggregates/Account/A1", { fields: { balance: "10.50" } });
 * store.close();
 * ```
 */
export class Embedded {
  readonly #addon: Addon;
  #handle: number;
  #closed = false;

  private constructor(addon: Addon, handle: number) {
    this.#addon = addon;
    this.#handle = handle;
  }

  /** Opens a store for the schema source; `EmbeddedError` when the schema is refused. */
  static open(schema: string): Embedded {
    const addon = load();
    removeStaleStores();
    const store = new Embedded(
      addon,
      wrap(() => addon.open(schema)),
    );
    open.add(store);
    return store;
  }

  /**
   * Opens the database in the directory `path`, the data directory of `oliviadb-server`. A refusal
   * (another schema, a newer format, a damaged store, a database in use) is an `EmbeddedError` and
   * changes no file.
   */
  static async openAt(path: string, schema: string, options: OpenOptions = {}): Promise<EmbeddedDatabase> {
    const mode = MODES[options.mode ?? "openOrCreate"];
    const durability = DURABILITY[options.durability ?? "synced"];
    if (mode === undefined) throw new TypeError(`mode: one of ${Object.keys(MODES).join(", ")}`);
    if (durability === undefined) throw new TypeError(`durability: one of ${Object.keys(DURABILITY).join(", ")}`);
    const addon = load();
    const handle = await settled(() => addon.openAt(path, schema, mode, durability));
    const database = new EmbeddedDatabase(addon, handle);
    databases.add(database);
    return database;
  }

  /** Makes the new data directory `path` from the backup in `backup`. */
  static async restoreBackup(backup: string, path: string): Promise<void> {
    const addon = load();
    await settled(() => addon.restore(backup, path));
  }

  /** @internal */
  get handle(): number {
    if (this.#closed) throw new EmbeddedError("the embedded store is closed");
    return this.#handle;
  }

  /** @internal */
  get addon(): Addon {
    return this.#addon;
  }

  /** A client of `tenant` acting as `principal` (a service of the schema's profiles). */
  client(tenant: string, principal: string): EmbeddedClient {
    return new EmbeddedClient(this, tenant, principal);
  }

  /** A client of a tenant no request has used. */
  freshTenant(principal: string): EmbeddedClient {
    return this.client(
      wrap(() => this.#addon.freshTenant(this.handle)),
      principal,
    );
  }

  /** Closes the store and removes its files; closing twice does nothing. A store that is still open when the
   *  process ends normally is closed then. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    open.delete(this);
    this.#addon.close(this.#handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

type Json = Record<string, unknown>;

async function settled<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof EmbeddedError) throw e;
    throw new EmbeddedError((e as Error).message, { cause: e });
  }
}

/** A database on disk (`Embedded.openAt`). */
export class EmbeddedDatabase {
  readonly #addon: Addon;
  readonly #handle: number;
  readonly #calls = new Set<Promise<unknown>>();
  #closing: Promise<void> | undefined;

  /** @internal */
  constructor(addon: Addon, handle: number) {
    this.#addon = addon;
    this.#handle = handle;
  }

  /** @internal */
  run<T>(f: (addon: Addon, handle: number) => Promise<T>): Promise<T> {
    if (this.#closing) return Promise.reject(new EmbeddedError("the database is closed"));
    const call = settled(() => f(this.#addon, this.#handle));
    this.#calls.add(call);
    const done = (): void => void this.#calls.delete(call);
    call.then(done, done);
    return call;
  }

  /** A client of `tenant` acting as `principal` (a service of the schema's profiles). */
  client(tenant: string, principal: string): DatabaseClient {
    return new DatabaseClient(this, tenant, principal, false);
  }

  /** The administrator of this database: erasure of a data subject, backup, release of history. A client
   *  of `client()` has no such rights. */
  admin(): Admin {
    return new Admin(this);
  }

  /** Waits for the calls in progress and closes; later calls fail. Closing twice does nothing. A database
   *  that is not closed loses nothing that was acknowledged. */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      await Promise.allSettled([...this.#calls]);
      databases.delete(this);
      await settled(() => this.#addon.shutdown(this.#handle));
    })();
    return this.#closing;
  }

  /** @internal */
  closeAtExit(): void {
    databases.delete(this);
    try {
      this.#addon.close(this.#handle);
    } catch {
      // the process is ending
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** The administrator of a database (`db.admin()`). */
export class Admin {
  readonly #database: EmbeddedDatabase;

  /** @internal */
  constructor(database: EmbeddedDatabase) {
    this.#database = database;
  }

  /** A client with the admin scope. The erasure of a data subject is confirmed by a second
   *  administrator, as on a server. */
  client(tenant: string, principal: string): DatabaseClient {
    return new DatabaseClient(this.#database, tenant, principal, true);
  }

  /** Copies the open database to the directory `path`, which must not exist. */
  async backup(path: string): Promise<void> {
    await this.#database.run((addon, handle) => addon.backup(handle, path));
  }

  /** Releases old history now: `null` when done, else why nothing may be released yet. */
  releaseHistory(): Promise<string | null> {
    return this.#database.run((addon, handle) => addon.releaseHistory(handle));
  }
}

/** The request headers the server also takes as parameters of the path, and the parameter of each. */
const AS_PARAMETER: Record<string, string> = {
  "idempotency-key": "idempotency-key",
  "oliviadb-txn-id": "txn-id",
  traceparent: "traceparent",
};

/** `path` with what `headers` say. A call in process has no headers: what the server takes as a
 *  parameter goes into the path, and anything else is refused, never left out. */
function withHeaders(method: string, path: string, headers: Record<string, string>): string {
  for (const [name, value] of Object.entries(headers)) {
    const parameter = AS_PARAMETER[name.toLowerCase()];
    if (parameter === undefined) {
      const route = path.split("?")[0];
      const detail = `the embedded engine cannot take the header ${name}: ${method} ${route} was not sent`;
      throw OliviaDbError.of(422, { type: "not-supported", detail });
    }
    // as a server reads a header's value: without the spaces and tabs around it
    const text = value.replace(/^[ \t]+|[ \t]+$/g, "");
    path += `${path.includes("?") ? "&" : "?"}${parameter}=${encodeURIComponent(text)}`;
  }
  return path;
}

/** A tenant of a database as one principal. It answers the network API's routes as the server does
 *  (status, body, version), so `new Db(client)` runs the typed code unchanged. There are no event streams:
 *  `GET /v1/changes` answers one batch. */
export class DatabaseClient implements HttpTransport {
  /** Tenant identifier scoped to every request made by this client. */
  readonly tenant: string;
  readonly #database: EmbeddedDatabase;
  readonly #principal: string;
  readonly #admin: number;

  /** @internal */
  constructor(database: EmbeddedDatabase, tenant: string, principal: string, admin: boolean) {
    this.#database = database;
    this.tenant = tenant;
    this.#principal = principal;
    this.#admin = admin ? 1 : 0;
  }

  /** One request as the answer: the status (a refusal too) and the parsed body. */
  async exchange(method: string, path: string, body?: object): Promise<{ status: number; body: Json }> {
    const a = await this.#answer(method, path, body);
    return { status: a.status, body: JSON.parse(a.body) as Json };
  }

  #answer(method: string, path: string, body?: object): Promise<{ status: number; body: string }> {
    const text = body === undefined ? null : JSON.stringify(body);
    return this.#database.run((addon, handle) =>
      addon.requestAsync(handle, this.#admin, this.tenant, this.#principal, method, path, text),
    );
  }

  /** A write under an idempotency key: a repeat answers the stored result and writes nothing. */
  requestKeyed<T = Json>(method: string, path: string, body: object, key: string): Promise<T> {
    return this.#with<T>(method, path, body, { "idempotency-key": key });
  }

  /** A write under a transaction handle the caller made. */
  requestHandled<T = Json>(method: string, path: string, body: object, txnId: string): Promise<T> {
    return this.#with<T>(method, path, body, { "oliviadb-txn-id": txnId });
  }

  /** The answer's text, for `EntityDb`, which keeps 64-bit numbers; `headers` as of a request. */
  async requestText(
    method: string,
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ): Promise<string> {
    const a = await this.#answer(method, withHeaders(method, path, headers), body);
    if (a.status < 200 || a.status >= 300) throw OliviaDbError.of(a.status, JSON.parse(a.body) as Json);
    return a.body;
  }

  async #with<T>(method: string, path: string, body: object, headers: Record<string, string>): Promise<T> {
    return JSON.parse(await this.requestText(method, path, body, headers)) as T;
  }

  /** Send an HTTP-style API request to the embedded database; throws {@link OliviaDbError} on non-2xx status. */
  async request<T = Json>(method: string, path: string, body?: object): Promise<T> {
    const a = await this.exchange(method, path, body);
    if (a.status < 200 || a.status >= 300) throw OliviaDbError.of(a.status, a.body);
    return a.body as T;
  }

  /** Send a read-only `POST` route (such as `/v1/aggregates:batchGet`) to the embedded database. */
  requestRead<T = Json>(path: string, body: object): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  /** Loads NDJSON operations (one JSON object per line, as the testkit fixtures); their number. */
  loadNdjson(text: string): Promise<number> {
    return this.#database.run((addon, handle) => addon.loadNdjsonAsync(handle, this.tenant, this.#principal, text));
  }
}

/** A tenant of a store as one principal. It answers the network API's native routes as the server
 *  does (status, body, version), so `new Db(client)` runs the typed code unchanged. */
export class EmbeddedClient implements HttpTransport {
  /** Tenant identifier scoped to every request made by this client. */
  readonly tenant: string;
  readonly #store: Embedded;
  readonly #principal: string;

  /** @internal */
  constructor(store: Embedded, tenant: string, principal: string) {
    this.#store = store;
    this.tenant = tenant;
    this.#principal = principal;
  }

  /** One request as the answer: the status (a refusal too) and the parsed body. */
  exchange(method: string, path: string, body?: object): { status: number; body: Json } {
    const a = this.#answer(method, path, body);
    return { status: a.status, body: JSON.parse(a.body) as Json };
  }

  #answer(method: string, path: string, body?: object): { status: number; body: string } {
    return wrap(() =>
      this.#store.addon.request(
        this.#store.handle,
        this.tenant,
        this.#principal,
        method,
        path,
        body === undefined ? null : JSON.stringify(body),
      ),
    );
  }

  /** A write under an idempotency key: a repeat answers the stored result and writes nothing. */
  requestKeyed<T = Json>(method: string, path: string, body: object, key: string): Promise<T> {
    return this.#with<T>(method, path, body, { "idempotency-key": key });
  }

  /** A write under a transaction handle the caller made. */
  requestHandled<T = Json>(method: string, path: string, body: object, txnId: string): Promise<T> {
    return this.#with<T>(method, path, body, { "oliviadb-txn-id": txnId });
  }

  /** The answer's text, for `EntityDb`, which keeps 64-bit numbers; `headers` as of a request. */
  async requestText(
    method: string,
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ): Promise<string> {
    const a = await Promise.resolve().then(() => this.#answer(method, withHeaders(method, path, headers), body));
    if (a.status < 200 || a.status >= 300) throw OliviaDbError.of(a.status, JSON.parse(a.body) as Json);
    return a.body;
  }

  async #with<T>(method: string, path: string, body: object, headers: Record<string, string>): Promise<T> {
    return JSON.parse(await this.requestText(method, path, body, headers)) as T;
  }

  /** Send an HTTP-style API request to the temporary embedded store; rejects with {@link OliviaDbError} on non-2xx status. */
  request<T = Json>(method: string, path: string, body?: object): Promise<T> {
    try {
      const a = this.exchange(method, path, body);
      if (a.status < 200 || a.status >= 300) throw OliviaDbError.of(a.status, a.body);
      return Promise.resolve(a.body as T);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }

  /** Send a read-only `POST` route to the temporary embedded store. */
  requestRead<T = Json>(path: string, body: object): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  /** Loads NDJSON operations (one JSON object per line, as the testkit fixtures); their number. */
  loadNdjson(text: string): number {
    return wrap(() => this.#store.addon.loadNdjson(this.#store.handle, this.tenant, this.#principal, text));
  }
}
