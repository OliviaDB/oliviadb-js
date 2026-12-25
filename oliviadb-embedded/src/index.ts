// SPDX-License-Identifier: Apache-2.0
/**
 * The OliviaDB aggregate engine in this Node.js process, as SQLite is for relational code: for
 * tests and tools, one store per `Embedded.open`, one tenant per `freshTenant`, no socket, no
 * container, no server process. No TLS, no high availability, never a network listener.
 *
 *     const store = Embedded.open(readFileSync("ledger.olv", "utf8"));
 *     const client = store.freshTenant("svc"); // a tenant no other client sees
 *     client.loadNdjson(readFileSync("seed.ndjson", "utf8"));
 *     const db = new Db(client);               // generated typed code runs unchanged
 *     store.close();
 *
 * The engine is an N-API addon (`embedded.node`, built from the core's `oliviadb-embedded-node`).
 * It is found at `OLIVIADB_EMBEDDED_LIB` (a file), else in this package's
 * `native/<os>-<arch>/embedded.node`. Calls are synchronous inside the process (the engine answers
 * in memory); the methods that answer a request are `async` so the client is a drop-in for
 * `OliviaDbClient` in `Db`.
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OliviaDbError } from "@olivia-db/client";
import type { HttpTransport } from "@olivia-db/client/dsl";
import { isMuslRefusal, NO_MUSL_LIBRARY } from "./musl.ts";

/** The C ABI version of the library this binding was written for. */
export const ABI_VERSION = 1;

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
}

/** A failure of the embedded library itself (not found, another ABI version, a refused schema, a
 *  closed store). A refusal of a request is an `OliviaDbError`, as over HTTP. */
export class EmbeddedError extends Error {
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

process.once("exit", () => {
  for (const store of [...open]) {
    try {
      store.close();
    } catch {
      // the process is ending
    }
  }
});

/** A store: the engine with the schema it was opened with. */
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

/** A tenant of a store as one principal. It answers the network API's native routes as the server
 *  does (status, body, version), so `new Db(client)` runs the typed code unchanged. */
export class EmbeddedClient implements HttpTransport {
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
    const a = wrap(() =>
      this.#store.addon.request(
        this.#store.handle,
        this.tenant,
        this.#principal,
        method,
        path,
        body === undefined ? null : JSON.stringify(body),
      ),
    );
    return { status: a.status, body: JSON.parse(a.body) as Json };
  }

  request<T = Json>(method: string, path: string, body?: object): Promise<T> {
    try {
      const a = this.exchange(method, path, body);
      if (a.status < 200 || a.status >= 300) throw OliviaDbError.of(a.status, a.body);
      return Promise.resolve(a.body as T);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }

  requestRead<T = Json>(path: string, body: object): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  /** Loads NDJSON operations (one JSON object per line, as the testkit fixtures); their number. */
  loadNdjson(text: string): number {
    return wrap(() => this.#store.addon.loadNdjson(this.#store.handle, this.tenant, this.#principal, text));
  }
}
