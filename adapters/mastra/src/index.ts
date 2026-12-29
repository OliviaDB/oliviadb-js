// SPDX-License-Identifier: Apache-2.0
/**
 * Mastra memory storage on OliviaDB (the `MemoryStorage` domain of @mastra/core >=1.87.0 <2, a peer dependency).
 *
 * The thread, message and resource semantics are Mastra's own: this class extends Mastra's
 * `InMemoryMemory` domain and keeps its three tables (threads, messages, resources) in OliviaDB
 * agent state, one document per row. Each operation loads the tables from OliviaDB, runs Mastra's
 * code, and writes the rows it changed back with compare-and-set on their versions, so
 * several processes share one memory and a concurrent change is reported, not lost
 * (`OliviaDbConflictError`, after a few retries of the whole operation on fresh rows). Observational memory and run fencing are not kept
 * in OliviaDB and are reported as unsupported.
 *
 *   const storage = new MastraCompositeStore({ id: "oliviadb", domains: { memory: new OliviaDBMemoryStorage(client) } });
 *   const memory = new Memory({ storage });
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { OliviaDbClient, OliviaDbError } from "@olivia-db/client";
import { InMemoryDB, InMemoryMemory } from "@mastra/core/storage";

const TABLES = ["threads", "messages", "resources", "signals"] as const;
type Table = (typeof TABLES)[number];
type Row = Record<string, unknown>;
/** How often an operation is tried when another process keeps changing its rows. */
const MAX_ATTEMPTS = 12;
const DATE_FIELDS = ["createdAt", "updatedAt"];

const METHODS = [
  "getThreadById",
  "saveThread",
  "updateThread",
  "patchThread",
  "updateThreadMetadata",
  "deleteThread",
  "listMessages",
  "listMessagesByResourceId",
  "listMessagesById",
  "saveMessages",
  "updateMessages",
  "deleteMessages",
  "listThreads",
  "copyThread",
  "cloneThread",
  "updateThreadResourceId",
  "getResourceById",
  "saveResource",
  "updateResource",
  "mergeResourceWorkingMemory",
  "dangerouslyClearAll",
  // Pending signals (the queue rows are messages; the run that owns a thread is `signals`).
  "enqueuePendingSignal",
  "claimPendingSignals",
  "listPendingSignals",
  "cancelPendingSignals",
  "setSignalRun",
  "getSignalRun",
  "closeSignalRun",
  "releaseQueuedRows",
];

/** Raised when concurrent updates to Mastra memory rows exhaust all compare-and-set retry attempts. */
export class OliviaDbConflictError extends Error {}

/**
 * Mastra `MemoryStorage` implementation persisting threads, messages, resources, and signals in OliviaDB agent state.
 *
 * @example
 * ```ts
 * import { OliviaDbClient } from "@olivia-db/client";
 * import { OliviaDBMemoryStorage } from "@olivia-db/mastra";
 * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
 * const storage = new OliviaDBMemoryStorage(client);
 * console.log(storage.supportsRunFencing());
 * ```
 */
export class OliviaDBMemoryStorage extends InMemoryMemory {
  private readonly client: OliviaDbClient;
  private readonly root: string[];
  private readonly seen = new Map<string, { json: string; revision: number | undefined }>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Set while an operation runs: Mastra's methods call each other (patchThread calls
   * updateThread), and a nested call runs inside the outer one's load and write. */
  private readonly inside = new AsyncLocalStorage<boolean>();

  constructor(client: OliviaDbClient, root: string[] = ["mastra", "memory"]) {
    super({ db: new InMemoryDB() });
    // This storage keeps no observational memory. MemoryStorage (the base class) types the
    // flags as boolean, InMemoryMemory narrows them to `true`; they are set over its fields.
    Object.defineProperties(this, {
      supportsObservationalMemory: { value: false },
      supportsObservationalMemoryHistorySearch: { value: false },
    });
    this.client = client;
    this.root = root;
    const self = this as unknown as Record<string, unknown>;
    for (const name of METHODS) {
      const found = self[name];
      if (typeof found !== "function") continue;
      const orig = found as (...args: unknown[]) => Promise<unknown>;
      self[name] = (...args: unknown[]) => {
        if (this.inside.getStore()) return orig.apply(this, args);
        return this.serial(async () => {
          // A conflict means another process changed a row between this operation's load and
          // its write: load again and redo the operation on the fresh rows, a few times.
          for (let attempt = 1; ; attempt++) {
            try {
              return await this.inside.run(true, async () => {
                await this.load();
                try {
                  return await orig.apply(this, args);
                } finally {
                  await this.persist();
                }
              });
            } catch (e) {
              if (!(e instanceof OliviaDbConflictError) || attempt >= MAX_ATTEMPTS) throw e;
              await new Promise((r) => setTimeout(r, Math.random() * 10 * attempt));
            }
          }
        });
      };
    }
  }

  /** Return `false`: this adapter does not implement Mastra run fencing. */
  override supportsRunFencing(): boolean {
    return false;
  }

  /** One operation at a time per storage object (Mastra's code mutates the tables). */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const r = this.queue.then(f, f);
    this.queue = r.catch(() => undefined);
    return r;
  }

  /** The table of InMemoryMemory's database (its `db` field) that holds `t`'s rows. */
  private map(t: Table): Map<string, Row> {
    const db = (this as unknown as { db: Record<string, Map<string, unknown>> }).db;
    // The run that owns a thread's signals is a map of thread id to run id in Mastra's tables;
    // it is kept as one row `{ runId }` per thread.
    if (t === "signals") return new Map([...db.signalRunIds].map(([k, v]) => [k, { runId: v }]));
    return db[t] as Map<string, Row>;
  }

  private clear(t: Table): void {
    if (t === "signals") (this as unknown as { db: { signalRunIds: Map<string, string> } }).db.signalRunIds.clear();
    else this.map(t).clear();
  }

  private set(t: Table, key: string, v: Row): void {
    if (t === "signals")
      (this as unknown as { db: { signalRunIds: Map<string, string> } }).db.signalRunIds.set(key, String(v.runId));
    else this.map(t).set(key, v);
  }

  private async load(): Promise<void> {
    this.seen.clear();
    for (const t of TABLES) {
      this.clear(t);
      // Every row, in pages followed by the server's cursors.
      for await (const it of this.client.iterStateList([...this.root, t])) {
        const v: Row = { ...(it.value as Row) };
        for (const f of DATE_FIELDS) {
          const d = v[f];
          if (typeof d === "string") v[f] = new Date(d);
        }
        this.set(t, it.key, v);
        this.seen.set(`${t}\u0000${it.key}`, { json: JSON.stringify(it.value), revision: it.revision });
      }
    }
  }

  private async persist(): Promise<void> {
    const live = new Set<string>();
    for (const t of TABLES) {
      for (const [k, v] of this.map(t)) {
        const id = `${t}\u0000${k}`;
        live.add(id);
        const json = JSON.stringify(v);
        const prev = this.seen.get(id);
        if (prev?.json === json) continue;
        try {
          await this.client.statePut({
            namespace: [...this.root, t],
            key: k,
            value: JSON.parse(json),
            expected_revision: prev?.revision ?? 0,
            index: false,
          });
        } catch (e) {
          if (e instanceof OliviaDbError && e.status === 409)
            throw new OliviaDbConflictError(`${t} ${k} was changed by another process: retry`);
          throw e;
        }
      }
    }
    for (const id of this.seen.keys()) {
      if (live.has(id)) continue;
      const [t, k] = id.split("\u0000");
      await this.client.stateDelete([...this.root, t], k);
    }
  }
}
