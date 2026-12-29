// SPDX-License-Identifier: Apache-2.0
/**
 * LangGraph.js checkpointer and store on OliviaDB agent state, with the storage layout of the Python
 * package `oliviadb-langgraph` (adapters/langgraph/src/oliviadb_langgraph/saver.py and store.py): a
 * thread written by one language is read by the other. The layout is described in `layout.md` of this
 * package's README.
 *
 * Under the namespace root (default ["langgraph", "default"]) the checkpointer keeps
 *   ckpt/<thread>/<ns>     key = checkpoint id  -> {c: checkpoint without channel values, m: metadata,
 *                                                   parent, run}
 *   blobs/<thread>/<ns>    key = [channel, version] -> one channel value (stored once per version)
 *   writes/<thread>/<ns>/<checkpoint id>  key = [task id, index] -> a pending write
 *   parts/<thread>/<ns>    key = [what, ..., i] -> piece i of a value too large for one document
 *   claims/<thread>/<ns>   key = parent checkpoint id -> its one child (only with `singleWriter`)
 * (`tr` and `te` hold the transcripts of the Python package; this package does not write them and
 * deletes them with the thread). A namespace "" is "-", any other "~ns". A key that is a list is its
 * JSON text as Python writes it (separators ", "), non-ASCII escaped. Serialized values are the
 * serde's output as {t: type, d: base64}, or in pieces when the base64 text is longer than CHUNK.
 *
 * Values are read with the serde of this side: a Python checkpointer that wants JavaScript to read
 * its data uses a serde that writes the type "json" (`JsonSerde` of oliviadb_langgraph); this package
 * reads what JsonPlusSerializer of LangGraph.js reads ("json", "bytes") and the type "null" ({@link readsPythonData};
 * a message names the cause of "msgpack", which this package cannot read).
 */
import { OliviaDbClient, OliviaDbError, type StateItem } from "@olivia-db/client";
import {
  BaseCheckpointSaver,
  BaseStore,
  WRITES_IDX_MAP,
  TASKS,
  maxChannelVersion,
  getCheckpointId,
  writesSortKey,
  compareWritesSortKeys,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type GetOperation,
  type Item,
  type ListNamespacesOperation,
  type MatchCondition,
  type Operation,
  type OperationResults,
  type PendingWrite,
  type PutOperation,
  type SearchItem,
  type SearchOperation,
  type SerializerProtocol,
} from "@langchain/langgraph-checkpoint";
import type { RunnableConfig } from "@langchain/core/runnables";

/** Characters of base64 in one document: a quarter of the server's 1 MiB request body limit. */
export const CHUNK = 256 * 1024;

/** The JSON text of a key, as Python's `json.dumps` writes it (", " between items, ASCII only). */
export function keyText(parts: readonly (string | number)[]): string {
  return (
    "[" +
    parts
      .map((p) =>
        JSON.stringify(p).replace(/[\u0080-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
      )
      .join(", ") +
    "]"
  );
}

/** A field the call cannot do without: a call that lacks it fails before anything is written. */
function required(config: RunnableConfig, name: "thread_id" | "checkpoint_id"): string {
  const v: unknown = config?.configurable?.[name];
  if (typeof v !== "string" || v === "") throw new Error(`config.configurable.${name} is required`);
  if (name === "thread_id") checkKey("thread_id", v);
  return v;
}

const enc = (ns: string) => (ns === "" ? "-" : "~" + ns);
const dec = (s: string) => (s === "-" ? "" : s.slice(1));

/** Raised when `singleWriter` is enabled and two runs try to advance from the same parent checkpoint. */
export class ConcurrentRunError extends Error {
  /** Standard error name (`"ConcurrentRunError"`). */
  override readonly name = "ConcurrentRunError";
}

/**
 * A fork (a put whose parent is not the thread's newest checkpoint) of a thread whose channel versions are
 * integers, as written by 0.6.0 or earlier: the fork's versions repeat those of the original branch's later
 * steps and would overwrite its values (OliviaDB/oliviadb#545). Start a new thread to fork.
 */
export class LegacyThreadForkError extends Error {
  /** Standard error name (`"LegacyThreadForkError"`). */
  override readonly name = "LegacyThreadForkError";
}

type Stored = { t: string; d: string } | { t: string; n: number; pk: (string | number)[] } | { empty: true };

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/**
 * The serde with the two things of a thread written by LangGraph for Python that `JsonPlusSerializer` of
 * checkpoint 1.2.3 does not do (OliviaDB/oliviadb#546): it reads the type "null" (Python's default serde writes
 * `None` so; `JsonSerde` of oliviadb_langgraph writes "json" instead), and it names the cause of the type
 * "msgpack", which only Python's default serde writes. Writes are the inner serde's.
 */
export function readsPythonData(inner: SerializerProtocol): SerializerProtocol {
  return {
    dumpsTyped: (v) => inner.dumpsTyped(v),
    loadsTyped: (t, d) => {
      if (t === "null") return Promise.resolve(null) as never;
      if (t === "msgpack") {
        throw new Error(
          "Unknown serialization type: msgpack. This value was written by LangGraph for Python with its default " +
            "serde; give that saver `serde=JsonSerde()` (oliviadb_langgraph) so that JavaScript can read the thread",
        );
      }
      return inner.loadsTyped(t, d);
    },
  };
}

/** Options for {@link OliviaDBSaver}. */
export interface SaverOptions {
  /** Namespace prefix in OliviaDB agent state (default `["langgraph", "default"]`). */
  root?: string[];
  /** Custom LangGraph serializer (wrapped with {@link readsPythonData}). */
  serde?: SerializerProtocol;
  /** A checkpoint takes one child: a second run that continues from the same parent gets ConcurrentRunError. */
  singleWriter?: boolean;
}

/**
 * LangGraph.js `BaseCheckpointSaver` storing checkpoints, channel blobs, and pending writes in OliviaDB agent state.
 *
 * @example
 * ```ts
 * import { OliviaDbClient } from "@olivia-db/client";
 * import { OliviaDBSaver } from "@olivia-db/langgraph";
 * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
 * const saver = new OliviaDBSaver(client, { root: ["langgraph", "app"], singleWriter: true });
 * console.log(saver.root);
 * ```
 */
export class OliviaDBSaver extends BaseCheckpointSaver {
  /** Namespace prefix in OliviaDB agent state. */
  readonly root: string[];
  /** Whether concurrent runs continuing from the same parent checkpoint throw {@link ConcurrentRunError}. */
  readonly singleWriter: boolean;
  /** Characters of base64 per document (CHUNK; a test lowers it). */
  chunk = CHUNK;

  /** Underlying OliviaDB HTTP client. */
  readonly client: OliviaDbClient;

  constructor(client: OliviaDbClient, o: SaverOptions = {}) {
    super(o.serde);
    this.serde = readsPythonData(this.serde);
    this.client = client;
    this.root = o.root ?? ["langgraph", "default"];
    this.singleWriter = o.singleWriter ?? false;
  }

  /**
   * The next channel version: the integer part of `current` plus one, then a random fraction, as strings that
   * sort as numbers (32 digits, ".", 16 digits: the format of the Python package's `get_next_version`).
   * Channel values are stored per thread under [channel, version] and every branch of the thread shares them:
   * with plain `current + 1`, a fork from an older checkpoint (`updateState`) would produce the version
   * numbers of the original branch's later steps and overwrite its values (OliviaDB/oliviadb#545). The
   * random fraction makes the forks' versions their own. A thread whose versions are integers (written by
   * an earlier release) goes on with integers: strings and integers do not compare with each other
   * (`compareChannelVersions` of LangGraph), so a thread must not mix them; such a thread has no fork
   * protection. A new thread, and every thread of the Python package, uses strings.
   */
  override getNextVersion(current: number | undefined): number {
    if (typeof current === "number") return current + 1;
    const whole = current === undefined ? 0 : Number.parseInt(String(current).split(".")[0], 10);
    if (!Number.isSafeInteger(whole)) throw new Error(`channel version ${JSON.stringify(current)} is not a version`);
    // LangGraph.js types versions as numbers by default; the strings are what its own PostgresSaver stores too.
    return `${String(whole + 1).padStart(32, "0")}.${Math.random().toFixed(16)}` as unknown as number;
  }

  private p(kind: string, ...rest: string[]): string[] {
    return [...this.root, kind, ...rest];
  }

  private async dump(v: unknown, thread: string, ns: string, pk: (string | number)[]): Promise<Stored> {
    const [t, bytes] = await this.serde.dumpsTyped(v);
    const text = b64(bytes);
    if (text.length <= this.chunk) return { t, d: text };
    const pieces: string[] = [];
    for (let i = 0; i < text.length; i += this.chunk) pieces.push(text.slice(i, i + this.chunk));
    for (const [i, piece] of pieces.entries()) {
      await this.client.statePut({
        namespace: this.p("parts", thread, enc(ns)),
        key: keyText([...pk, i]),
        value: { d: piece },
        index: false,
      });
    }
    return { t, n: pieces.length, pk };
  }

  private async load(d: Stored, thread: string, ns: string): Promise<unknown> {
    if ("n" in d) {
      let text = "";
      for (let i = 0; i < d.n; i++) {
        const it = await this.client.stateGet(this.p("parts", thread, enc(ns)), keyText([...d.pk, i]));
        if (it === null) throw new Error(`piece ${i} of ${d.n} of a stored value is missing: ${JSON.stringify(d.pk)}`);
        text += (it.value as { d: string }).d;
      }
      return this.serde.loadsTyped(d.t, Buffer.from(text, "base64"));
    }
    if ("empty" in d) throw new Error("an empty channel value has nothing to load");
    return this.serde.loadsTyped(d.t, Buffer.from(d.d, "base64"));
  }

  private async blobs(
    thread: string,
    ns: string,
    versions: Record<string, string | number>,
  ): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    // One request for every channel of the checkpoint (a request per channel before).
    const entries = Object.entries(versions);
    const found = await this.client.stateGetMany(
      this.p("blobs", thread, enc(ns)),
      entries.map(([ch, ver]) => keyText([ch, String(ver)])),
    );
    for (const [n, [ch]] of entries.entries()) {
      const it = found[n];
      const v = it?.value as Stored | undefined;
      if (!v || "empty" in v) continue;
      out[ch] = await this.load(v, thread, ns);
    }
    return out;
  }

  private async writes(thread: string, ns: string, cid: string): Promise<CheckpointPendingWrite[]> {
    const ws: { task_id: string; idx: number; channel: string; v: Stored; task_path: string }[] = [];
    for await (const it of this.client.iterStateList(this.p("writes", thread, enc(ns)).concat(cid)))
      ws.push(it.value as never);
    ws.sort((a, b) =>
      compareWritesSortKeys(writesSortKey(a.task_path, a.task_id, a.idx), writesSortKey(b.task_path, b.task_id, b.idx)),
    );
    const out: CheckpointPendingWrite[] = [];
    for (const w of ws) out.push([w.task_id, w.channel, await this.load(w.v, thread, ns)]);
    return out;
  }

  private async tuple(thread: string, ns: string, item: StateItem, config?: RunnableConfig): Promise<CheckpointTuple> {
    const v = item.value as { c: Stored; m: Stored; parent?: string | null };
    const ck = (await this.load(v.c, thread, ns)) as Checkpoint;
    const cid = item.key;
    const checkpoint: Checkpoint = { ...ck, channel_values: await this.blobs(thread, ns, ck.channel_versions) };
    if (checkpoint.v < 4 && v.parent) {
      // Before version 4 the pending sends were writes of the parent checkpoint: they become the value of
      // the TASKS channel (as MemorySaver does).
      const sends = (await this.writes(thread, ns, v.parent)).filter(([, ch]) => ch === TASKS).map(([, , w]) => w);
      const versions = Object.values(checkpoint.channel_versions);
      checkpoint.channel_values[TASKS] = sends;
      checkpoint.channel_versions[TASKS] =
        versions.length > 0 ? maxChannelVersion(...versions) : this.getNextVersion(undefined);
    }
    const t: CheckpointTuple = {
      config: config ?? { configurable: { thread_id: thread, checkpoint_ns: ns, checkpoint_id: cid } },
      checkpoint,
      metadata: (await this.load(v.m, thread, ns)) as CheckpointMetadata,
      pendingWrites: await this.writes(thread, ns, cid),
    };
    if (v.parent) {
      t.parentConfig = { configurable: { thread_id: thread, checkpoint_ns: ns, checkpoint_id: v.parent } };
    }
    return t;
  }

  /** Fetch the requested checkpoint tuple (or latest checkpoint for the thread), returning `undefined` if absent. */
  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const thread = config.configurable?.thread_id as string | undefined | null;
    // No thread id: no checkpoint, and no request (a null in a namespace is refused by the server).
    if (typeof thread !== "string") return undefined;
    checkKey("thread_id", thread); // refused as a write is, not "not found"
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const cid = getCheckpointId(config);
    if (cid) {
      const it = await this.client.stateGet(this.p("ckpt", thread, enc(ns)), cid);
      return it ? this.tuple(thread, ns, it, config) : undefined;
    }
    const last = await this.client.stateList(this.p("ckpt", thread, enc(ns)), { limit: 1, reverse: true });
    return last.length ? this.tuple(thread, ns, last[0]) : undefined;
  }

  /** Yield checkpoints matching `config` and `options` in reverse chronological order. */
  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    let limit = options?.limit;
    const filter = options?.filter;
    const wantNs = config?.configurable?.checkpoint_ns as string | undefined;
    const wantId = config?.configurable ? getCheckpointId(config) : "";
    const beforeId = options?.before ? getCheckpointId(options.before) : "";
    const one = config?.configurable?.thread_id as string | undefined;
    if (one !== undefined) {
      checkKey("thread_id", one); // refused as getTuple and put refuse it, not an empty answer after a request
    }
    if (limit !== undefined && limit <= 0) return;
    let threads: string[];
    if (one !== undefined) {
      threads = [one];
    } else {
      const set = new Set<string>();
      for await (const n of this.client.iterStateNamespaces({
        prefix: this.p("ckpt"),
        max_depth: this.root.length + 2,
      })) {
        const t = n[this.root.length + 1];
        if (t !== undefined) set.add(t);
      }
      threads = [...set].sort();
    }
    // With a filter and a limit, read full checkpoint pages so non-matching steps are not fetched
    // in tiny pages; without a filter, page by `limit` and start at `beforeId` (#430, #883).
    const pageSize = !filter && limit !== undefined ? Math.max(1, Math.min(limit, 1000)) : 1000;
    const scan = async function* (this: OliviaDBSaver, thread: string) {
      const spaces: string[] = [];
      if (wantNs !== undefined) {
        spaces.push(enc(wantNs)); // named: no listing of the namespaces
      } else {
        for await (const n of this.client.iterStateNamespaces({ prefix: this.p("ckpt", thread) }))
          spaces.push(n[n.length - 1]);
      }
      for (const e of spaces) {
        const ns = dec(e);
        if (wantId) {
          if (beforeId && wantId >= beforeId) continue;
          const item = await this.client.stateGet(this.p("ckpt", thread, e), wantId);
          if (!item) continue;
          if (filter) {
            const md = (await this.load((item.value as { m: Stored }).m, thread, ns)) as Record<string, unknown>;
            if (!Object.entries(filter).every(([k, v]) => JSON.stringify(md[k]) === JSON.stringify(v))) continue;
          }
          yield { thread, ns, item };
          continue;
        }
        let after: string | undefined = beforeId || undefined;
        while (true) {
          const r = await this.client.stateListPage(this.p("ckpt", thread, e), {
            after,
            limit: pageSize,
            reverse: true,
          });
          for (const item of r.items) {
            if (beforeId && item.key >= beforeId) continue;
            if (filter) {
              const md = (await this.load((item.value as { m: Stored }).m, thread, ns)) as Record<string, unknown>;
              if (!Object.entries(filter).every(([k, v]) => JSON.stringify(md[k]) === JSON.stringify(v))) continue;
            }
            yield { thread, ns, item };
          }
          if (!r.next || r.items.length === 0) break;
          after = r.next;
        }
      }
    }.bind(this);
    if (one !== undefined) {
      for await (const c of scan(one)) {
        yield await this.tuple(c.thread, c.ns, c.item);
        if (limit !== undefined && --limit <= 0) return;
      }
      return;
    }
    // No thread: the checkpoints of all threads, newest checkpoint id first (as PostgresSaver orders them),
    // not thread after thread (OliviaDB/oliviadb#431).
    const all: Array<{ thread: string; ns: string; item: StateItem }> = [];
    for (const thread of threads) for await (const c of scan(thread)) all.push(c);
    all.sort((x, y) => (x.item.key < y.item.key ? 1 : x.item.key > y.item.key ? -1 : 0));
    for (const c of limit === undefined ? all : all.slice(0, Math.max(limit, 0)))
      yield await this.tuple(c.thread, c.ns, c.item);
  }

  /** Persist a checkpoint, its updated channel blobs, and metadata; throws {@link ConcurrentRunError} or {@link LegacyThreadForkError} on conflict. */
  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const { channel_values: values, ...c } = checkpoint;
    const thread = required(config, "thread_id");
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const parent = (config.configurable?.checkpoint_id as string | undefined) ?? null;
    if (parent !== null && Object.values(newVersions).some((v) => typeof v === "number")) {
      // Integer versions: a thread written by 0.6.0 or earlier. Its next version is the integer after the
      // current one, so a fork would write the blobs the original branch's later steps own: refused, not
      // silently overwritten (#545). A retry of the newest checkpoint itself is not a fork.
      const last = await this.client.stateList(this.p("ckpt", thread, enc(ns)), { limit: 1, reverse: true });
      if (last.length > 0 && last[0].key !== parent && last[0].key !== checkpoint.id) {
        throw new LegacyThreadForkError(
          `thread ${JSON.stringify(thread)} was written by 0.6.0 or earlier (integer channel versions): a fork from checkpoint ${JSON.stringify(parent)} would overwrite the values of the original branch; start a new thread to fork`,
        );
      }
    }
    if (this.singleWriter) await this.claim(thread, ns, parent, checkpoint.id);
    for (const [ch, ver] of Object.entries(newVersions)) {
      const v: Stored =
        ch in values ? await this.dump(values[ch], thread, ns, ["b", ch, String(ver)]) : { empty: true };
      await this.client.statePut({
        namespace: this.p("blobs", thread, enc(ns)),
        key: keyText([ch, String(ver)]),
        value: v,
        index: false,
      });
    }
    const doc: Record<string, unknown> = {
      c: await this.dump(c, thread, ns, ["c", checkpoint.id]),
      m: await this.dump(metadata, thread, ns, ["m", checkpoint.id]),
      parent,
    };
    const run = (metadata as Record<string, unknown>)["run_id"] as string | number | undefined;
    if (run) doc["run"] = String(run); // lets the Python package's delete_for_runs find the checkpoints of a run
    await this.client.statePut({
      namespace: this.p("ckpt", thread, enc(ns)),
      key: checkpoint.id,
      value: doc,
      index: false,
    });
    return { configurable: { thread_id: thread, checkpoint_ns: ns, checkpoint_id: checkpoint.id } };
  }

  private async claim(thread: string, ns: string, parent: string | null, cid: string): Promise<void> {
    const where = this.p("claims", thread, enc(ns));
    const key = parent ?? "-";
    try {
      await this.client.statePut({ namespace: where, key, value: { id: cid }, index: false, expected_revision: 0 });
    } catch (e) {
      if (!(e instanceof OliviaDbError) || (e.status !== 409 && e.status !== 412)) throw e;
      const held = await this.client.stateGet(where, key);
      if (held === null || (held.value as { id?: string }).id !== cid) {
        throw new ConcurrentRunError(
          `thread ${JSON.stringify(thread)} was continued from checkpoint ${JSON.stringify(parent)} by another run`,
        );
      }
    }
  }

  /** Store pending intermediate channel writes for a task under an existing checkpoint. */
  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath = ""): Promise<void> {
    const thread = required(config, "thread_id");
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const cid = required(config, "checkpoint_id");
    const where = this.p("writes", thread, enc(ns), cid);
    for (const [idx, [ch, v]] of writes.entries()) {
      const i = WRITES_IDX_MAP[ch] ?? idx;
      // A retried task keeps the first write. The compare-and-set below (version 0) already refuses a
      // second write of a document, so a value that fits one document needs no read first; one in
      // pieces does, because its pieces are written before the document.
      if (i >= 0) {
        const [, bytes] = await this.serde.dumpsTyped(v);
        if (
          4 * Math.ceil(bytes.length / 3) > this.chunk &&
          (await this.client.stateGet(where, keyText([taskId, i]))) !== null
        )
          continue;
      }
      const rec = {
        task_id: taskId,
        idx: i,
        channel: ch,
        v: await this.dump(v, thread, ns, ["w", cid, taskId, i]),
        task_path: taskPath,
      };
      try {
        // Regular writes are written once; special channels (negative index) are replaced.
        await this.client.statePut({
          namespace: where,
          key: keyText([taskId, i]),
          value: rec,
          index: false,
          ...(i >= 0 ? { expected_revision: 0 } : {}),
        });
      } catch (e) {
        if (!(e instanceof OliviaDbError) || e.status !== 409) throw e;
      }
    }
  }

  /** Delete all checkpoints, claims, pending writes, and channel blobs for `threadId`. */
  async deleteThread(threadId: string): Promise<void> {
    checkKey("thread_id", threadId); // an empty id must not reach the namespace of every thread
    // The checkpoints go first: a thread that is half deleted has no checkpoint to resume from.
    for (const kind of ["ckpt", "claims", "writes", "blobs", "parts", "te", "tr"]) {
      await this.client.stateDelete(this.p(kind, threadId), undefined, true);
    }
  }
}

// ---- the store ----------------------------------------------------------------------------------

/** Options for {@link OliviaDBStore}. */
export interface StoreOptions {
  /**
   * How a text query is ranked by the server: "hybrid" (default) fuses word matching (BM25) and the
   * server's embedder by reciprocal rank (scores about 0.01 to 0.05); "semantic" ranks by the embedder's
   * cosine only; "lexical" ranks by BM25 alone with no embedder (servers from 0.6; an older one refuses
   * it) and returns only items that share a word with the query.
   */
  searchMode?: SearchMode;
  /** Leave out hits that score less, on the scale of the mode. */
  minScore?: number;
  /**
   * The TTL of every put, in minutes and positive (the `default_ttl` of the Python package's `ttl=`; LangGraph.js
   * puts have no TTL of their own, so every put gets it). Unset: items are kept for ever (OliviaDB/oliviadb#431).
   */
  defaultTtl?: number;
  root?: string[];
}

const dateOf = (ms: number) => new Date(ms);

/** Supported text ranking modes for {@link OliviaDBStore}. */
export const SEARCH_MODES = ["hybrid", "semantic", "lexical"] as const;
/** Text ranking mode accepted by {@link StoreOptions.searchMode}. */
export type SearchMode = (typeof SEARCH_MODES)[number];

/** An id, key or namespace component the server cannot keep: refused before any request (OliviaDB/oliviadb#431). */
function checkKey(what: string, v: unknown): void {
  if (typeof v !== "string" || v === "" || v.includes("\u0000") || v.includes("\u0001"))
    throw new Error(
      `${what} must be a non-empty string without the characters NUL and U+0001, got ${JSON.stringify(v)}`,
    );
}

function matches(c: MatchCondition, ns: readonly string[]): boolean {
  const p = c.path;
  if (ns.length < p.length) return false;
  const part = c.matchType === "prefix" ? ns.slice(0, p.length) : ns.slice(ns.length - p.length);
  return p.every((a, i) => a === "*" || a === part[i]);
}

/**
 * Long-term memory (`BaseStore`) in the layout of the Python package's `OliviaDBStore`: an item is the
 * document `key` under `root + namespace`, its value the JSON value. The text of the item is indexed by the
 * server (BM25, and its embedder for a query); the client-side embedding function of the Python package is
 * not in this one (LangGraph.js's store interface has none), and its TTL is one default for all puts (`defaultTtl`).
 *
 * @example
 * ```ts
 * import { OliviaDbClient } from "@olivia-db/client";
 * import { OliviaDBStore } from "@olivia-db/langgraph";
 * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
 * const store = new OliviaDBStore(client, { searchMode: "hybrid" });
 * await store.put(["users", "u1"], "prefs", { theme: "dark" });
 * ```
 */
export class OliviaDBStore extends BaseStore {
  /** Namespace prefix in OliviaDB agent state. */
  readonly root: string[];

  /** Underlying OliviaDB HTTP client. */
  readonly client: OliviaDbClient;

  /** How a text query is ranked: see StoreOptions. */
  readonly searchMode: SearchMode;
  /** Optional minimum relevance score filter for text searches. */
  readonly minScore: number | undefined;
  /** The TTL of a put, in milliseconds, or undefined. */
  readonly ttlMs: number | undefined;

  constructor(client: OliviaDbClient, o: StoreOptions = {}) {
    super();
    this.client = client;
    this.root = o.root ?? ["langgraph-store"];
    const mode = o.searchMode ?? "hybrid";
    if (!SEARCH_MODES.includes(mode))
      throw new Error(`searchMode must be one of ${SEARCH_MODES.join(", ")}, got ${String(mode)}`);
    this.searchMode = mode;
    this.minScore = o.minScore;
    if (o.defaultTtl !== undefined && !(o.defaultTtl > 0))
      throw new Error(`defaultTtl is in minutes and must be positive, got ${String(o.defaultTtl)}`);
    this.ttlMs = o.defaultTtl === undefined ? undefined : Math.max(1, Math.round(o.defaultTtl * 60_000));
  }

  private path(ns: readonly string[]): string[] {
    return [...this.root, ...ns];
  }

  private rel(ns: readonly string[]): string[] {
    return ns.slice(this.root.length);
  }

  private item(it: StateItem): Item {
    return {
      value: it.value as Record<string, unknown>,
      key: it.key,
      namespace: this.rel(it.namespace),
      createdAt: dateOf(it.created_ms),
      updatedAt: dateOf(it.updated_ms),
    };
  }

  /** Execute a batch of LangGraph store operations (get, put, delete, search, list namespaces) against OliviaDB agent state. */
  async batch<Op extends Operation[]>(operations: Op): Promise<OperationResults<Op>> {
    const out: unknown[] = [];
    for (const op of operations) {
      if ("namespacePrefix" in op) out.push(await this.searchOp(op));
      else if ("matchConditions" in op || ("limit" in op && !("key" in op))) out.push(await this.listOp(op));
      else if ("value" in op) {
        const p = op as PutOperation;
        for (const c of p.namespace) checkKey("a namespace component", c);
        checkKey("key", p.key);
        if (p.value === null) await this.client.stateDelete(this.path(p.namespace), p.key);
        else
          await this.client.statePut({
            namespace: this.path(p.namespace),
            key: p.key,
            value: p.value,
            ...(this.ttlMs !== undefined ? { ttl_ms: this.ttlMs } : {}),
            ...(p.index === false ? { index: false as const } : p.index ? { index: p.index } : {}),
          });
        out.push(undefined);
      } else {
        const g = op as GetOperation;
        for (const c of g.namespace) checkKey("a namespace component", c);
        checkKey("key", g.key);
        const it = await this.client.stateGet(this.path(g.namespace), g.key);
        out.push(it ? this.item(it) : null);
      }
    }
    return out as OperationResults<Op>;
  }

  private async searchOp(op: SearchOperation): Promise<SearchItem[]> {
    for (const c of op.namespacePrefix) checkKey("a namespace component", c);
    const q = op.query ? this.searchMode : undefined;
    const params = {
      ...(op.query ? { query: op.query } : {}),
      ...(q === "semantic" ? { semantic: true } : {}),
      ...(q === "lexical" ? { lexical: true, only_matches: true } : {}),
      ...(op.query && this.minScore !== undefined ? { min_score: this.minScore } : {}),
      ...(op.filter ? { filter: op.filter } : {}),
    };
    // `limit` hits after `offset`: a page is at most 1000 on the server (422 beyond), so the server's cursors are
    // followed, as the Python package does, and any offset and limit are read as far as needed.
    const limit = op.limit ?? 10;
    const offset = op.offset ?? 0;
    const items: StateItem[] = [];
    let skip = offset;
    let after: string | undefined;
    const page = Math.max(1, Math.min(1000, offset + limit));
    while (items.length < limit) {
      const r = await this.client.stateSearchPage(this.path(op.namespacePrefix), {
        ...params,
        limit: page,
        ...(after !== undefined ? { after } : {}),
      });
      const take = skip > 0 ? r.items.slice(skip) : r.items;
      skip = Math.max(0, skip - r.items.length);
      items.push(...take.slice(0, limit - items.length));
      if (r.next === null || r.next === undefined || r.items.length === 0) break;
      after = r.next;
    }
    return items.map((i) => ({ ...this.item(i), ...(i.score !== undefined ? { score: i.score } : {}) }));
  }

  private async listOp(op: ListNamespacesOperation): Promise<string[][]> {
    const seen = new Set<string>();
    const res: string[][] = [];
    for await (const full of this.client.iterStateNamespaces({ prefix: this.root })) {
      const ns = this.rel(full);
      if (op.matchConditions && !op.matchConditions.every((c) => matches(c, ns))) continue;
      const n = op.maxDepth !== undefined ? ns.slice(0, op.maxDepth) : ns;
      const k = JSON.stringify(n);
      if (!seen.has(k)) {
        seen.add(k);
        res.push(n);
      }
    }
    res.sort((a, b) => {
      for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
      return a.length - b.length;
    });
    return res.slice(op.offset, op.offset + op.limit);
  }
}
