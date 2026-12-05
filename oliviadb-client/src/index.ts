// SPDX-License-Identifier: Apache-2.0
/**
 * Client for OliviaDB's network API (spec/oliviadb-api.openapi.json): agent memory and layer-1
 * reads over HTTPS. Uses the platform's fetch (Node 18+, Deno, Bun, browsers, edge).
 *
 *   const oliviadb = new OliviaDbClient({ baseUrl: "https://oliviadb.example:8443", token });
 *   await oliviadb.remember({ thread: "t1", text: "Ann works at Acme.", step_id: "s1",
 *                        facts: [{ entity: "Ann", attr: "employer", value: "Acme" }] });
 *   const pack = await oliviadb.recall({ query: "Where does Ann work?", budget: 500 });
 *
 * Arguments and results are those of the MCP tools of the same name; failures throw
 * OliviaDbError (an RFC 9457 problem document), retried when the server says retryable.
 *
 * Concurrency and lifecycle: create one client per process and share it; any number of requests
 * may be in flight at once. Nothing to open or close: fetch makes and keeps the connections, so
 * the next request after a server restart connects again, and with several nodes a refused
 * connection or a retryable 503 moves the client to the primary (failover). Do not pool clients.
 */

import { trimEndChar } from "./text.ts";

export type Json = Record<string, unknown>;

/**
 * A transaction time, fact id or cursor. The server sends values above 2^53 - 1 as decimal
 * strings (a JavaScript number would round them); pass them back as received, as a
 * string or a bigint (sent as a string), never through Number().
 */
export type U64 = number | string | bigint;

/** A U64 from a result as a bigint (exact). */
export function u64(v: U64): bigint {
  return typeof v === "bigint" ? v : BigInt(v);
}

export interface Fact {
  entity: string;
  attr: string;
  value: string;
  valid_from?: number;
}

export interface RememberArgs {
  thread: string;
  text: string;
  step_id?: string;
  entities?: string[];
  facts?: Fact[];
  durability?: "durable" | "session";
  visibility?: "private" | "tenant";
}

export interface RecallArgs {
  query: string;
  budget?: number;
  thread?: string;
  valid_at?: U64;
  known_at?: U64;
  min_ts?: U64;
  already?: string[];
}

export interface RecallItem {
  ref: string;
  kind: string;
  tokens: number;
}

export interface RecallResult {
  text: string;
  pack: string;
  tokens: number;
  prefix_hash?: string;
  items: RecallItem[];
}

export interface StateItem {
  namespace: string[];
  key: string;
  value: unknown;
  version: number;
  created_ms: number;
  updated_ms: number;
  expires_ms?: number;
  visibility: "private" | "tenant";
  score?: number;
}

/** One page of a state listing: `next` is the cursor of the following page, `null` on the last. */
export interface StatePage<T> {
  items: T[];
  next: string | null;
}

/**
 * The items of every page, passing each page's `next` as `after` to `fetch`. A full page
 * without `next` comes from a server that does not page with cursors: refused, since the
 * rest could not be read (spec server-limits.md 9).
 */
async function* follow<T>(
  fetch: (after: string | undefined) => Promise<{ items: T[]; next?: string | null }>,
  page: number,
): AsyncGenerator<T> {
  let after: string | undefined;
  for (;;) {
    const r = await fetch(after);
    yield* r.items;
    if (r.next === undefined) {
      if (r.items.length < page) return;
      throw new OliviaDbError(0, {
        type: "unsupported",
        detail: "the server answered a full page without next: it does not page with cursors (spec server-limits.md 9)",
      });
    }
    if (r.next === null) return;
    after = r.next;
  }
}

export interface WatchEvent {
  id: string;
  data: Json;
}

export interface ClientOptions {
  /** The server, or every node of a high-availability pair: a refused connection or a
   *  retryable 503 moves the client to the node the answer names (`oliviadb-primary`), else
   *  to the next one. */
  baseUrl: string | string[];
  /** OAuth access token for this server. */
  token?: string;
  /** API key (development, Mem0-style clients). */
  apiKey?: string;
  retries?: number;
  traceparent?: string;
  fetch?: typeof fetch;
}

export class OliviaDbError extends Error {
  readonly status: number;
  readonly type: string;
  readonly detail: string;
  readonly retryable: boolean;
  readonly problem: Json;
  constructor(status: number, problem: Json) {
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    super(`${status} ${text(problem.type)}: ${text(problem.detail)}`);
    this.status = status;
    this.problem = problem;
    this.type = text(problem.type);
    this.detail = text(problem.detail);
    this.retryable = problem.retryable === true;
  }
}

function clean(o: object): Json {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

export class OliviaDbClient {
  private readonly bases: string[];
  private cur = 0;
  private readonly auth: string;
  private readonly retries: number;
  private readonly traceparent?: string;
  private readonly f: typeof fetch;

  constructor(o: ClientOptions) {
    if ((o.token === undefined) === (o.apiKey === undefined)) throw new Error("give either token or apiKey");
    this.bases = (Array.isArray(o.baseUrl) ? o.baseUrl : [o.baseUrl]).map((u) => trimEndChar(u, "/"));
    if (this.bases.length === 0) throw new Error("no base URL");
    this.auth = o.token !== undefined ? `Bearer ${o.token}` : `Token ${o.apiKey}`;
    this.retries = o.retries ?? 3;
    this.traceparent = o.traceparent;
    this.f = o.fetch ?? fetch;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { authorization: this.auth, accept: "application/json", ...extra };
    if (this.traceparent) h.traceparent = this.traceparent;
    return h;
  }

  private get base(): string {
    return this.bases[this.cur];
  }

  private next(primary: string | null): void {
    const p = primary == null ? primary : trimEndChar(primary, "/");
    const i = p ? this.bases.indexOf(p) : -1;
    this.cur = i >= 0 ? i : (this.cur + 1) % this.bases.length;
  }

  private async send(method: string, path: string, body?: object, extra?: Record<string, string>): Promise<Response> {
    const n = this.bases.length;
    // With several nodes every one gets its turn before the retries run out.
    const budget = this.retries * n;
    for (let attempt = 0; ;) {
      const h = this.headers(body ? { "content-type": "application/json", ...extra } : extra);
      let r: Response;
      try {
        r = await this.f(this.base + path, {
          method,
          headers: h,
          body: body
            ? JSON.stringify(clean(body), (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))
            : undefined,
        });
      } catch (err) {
        // A node that is down: the next one (only when there is another).
        if (n === 1 || attempt >= budget) throw err;
        attempt++;
        this.next(null);
        if (attempt % n === 0) await new Promise((res) => setTimeout(res, 200 * attempt));
        continue;
      }
      if (r.ok) return r;
      const text = await r.text();
      let p: Json;
      try {
        p = JSON.parse(text) as Json;
      } catch {
        p = { type: "about:blank", detail: text, retryable: false };
      }
      const e = new OliviaDbError(r.status, p);
      if (e.retryable && attempt < budget) {
        attempt++;
        this.next(r.headers.get("oliviadb-primary"));
        // A move to another node is tried at once; the same node after its Retry-After.
        if (n === 1 || attempt % n === 0) {
          await new Promise((res) =>
            setTimeout(res, 1000 * Number(r.headers.get("retry-after") ?? 1) * Math.max(1, Math.floor(attempt / n))),
          );
        }
        continue;
      }
      throw e;
    }
  }

  private async json<T = Json>(
    method: string,
    path: string,
    body?: object,
    extra?: Record<string, string>,
  ): Promise<T> {
    const r = await this.send(method, path, body, extra);
    const t = await r.text();
    return (t ? JSON.parse(t) : {}) as T;
  }

  /**
   * Any route of the network API: `path` from `/v1`, with its query, already encoded. The
   * answer's JSON; a failure throws OliviaDbError after the client's retries and failover.
   * The typed models and queries (`@olivia-db/client/dsl`) send their requests through it.
   */
  request<T = Json>(method: string, path: string, body?: object): Promise<T> {
    return this.json<T>(method, path, body);
  }

  remember(a: RememberArgs): Promise<Json> {
    return this.json("POST", "/v1/memory/remember", a);
  }
  recall(a: RecallArgs): Promise<RecallResult> {
    return this.json("POST", "/v1/memory/recall", a);
  }
  expand(pack: string, ref: string): Promise<Json> {
    return this.json("POST", "/v1/memory/expand", { pack, ref });
  }
  feedback(a: {
    pack: string;
    used_refs?: string[];
    answer?: string;
    outcome?: "success" | "failure" | "unknown";
  }): Promise<Json> {
    return this.json("POST", "/v1/memory/feedback", a);
  }
  assertFact(a: {
    entity: string;
    attr: string;
    value: string;
    evidence?: string;
    expected_version?: U64;
  }): Promise<Json> {
    return this.json("POST", "/v1/memory/facts", a);
  }
  retract(fact_id: U64, reason?: string): Promise<Json> {
    return this.json("POST", "/v1/memory/facts/retract", { fact_id, reason });
  }
  consolidate(cool_after_days?: number): Promise<Json> {
    return this.json("POST", "/v1/memory/consolidate", { cool_after_days });
  }
  exportSubject(entity: string): Promise<Json> {
    return this.json("POST", "/v1/admin/subjects/export", { entity });
  }
  /** First call: {input_required, request_state}; after the confirmation, call again with request_state. */
  eraseSubject(entity: string, request_state?: string): Promise<Json> {
    return this.json("POST", "/v1/admin/subjects/erase", { entity, request_state });
  }

  path(p: string): Promise<Json> {
    return this.json("GET", `/v1/path?p=${encodeURIComponent(p)}`);
  }
  catalog(): Promise<Json> {
    return this.json("GET", "/v1/data/catalog");
  }
  dataRecall(query: string, budget = 1000, collection?: string): Promise<Json> {
    return this.json("POST", "/v1/data/recall", { query, budget, collection });
  }

  // ---- agent state (namespaced documents) ----
  statePut(a: {
    namespace: string[];
    key: string;
    value: unknown;
    ttl_ms?: number;
    expected_version?: number;
    index?: string[] | false;
    vector?: number[];
    visibility?: "private" | "tenant";
  }): Promise<{ version: number }> {
    return this.json("POST", "/v1/state/put", a);
  }
  /** Change one document atomically (an optimistic transaction on the server): inc, set, remove, merge. */
  stateUpdate(a: {
    namespace: string[];
    key: string;
    ops: Array<{ op: "inc" | "set" | "remove" | "merge"; path?: string; by?: number; value?: unknown }>;
    create?: boolean;
    visibility?: "private" | "tenant";
  }): Promise<{ value: unknown; version: number; attempts: number; pessimistic: boolean }> {
    return this.json("POST", "/v1/state/update", a);
  }
  stateAppend(a: { namespace: string[]; value: unknown; ttl_ms?: number }): Promise<{ key: string; version: number }> {
    return this.json("POST", "/v1/state/append", a);
  }
  async stateGet(namespace: string[], key: string): Promise<StateItem | null> {
    try {
      return await this.json<StateItem>("POST", "/v1/state/get", { namespace, key });
    } catch (e) {
      if (e instanceof OliviaDbError && e.status === 404) return null;
      throw e;
    }
  }
  async stateDelete(namespace: string[], key?: string, prefix = false): Promise<number> {
    return (
      await this.json<{ deleted: number }>("POST", "/v1/state/delete", { namespace, key, prefix: prefix || undefined })
    ).deleted;
  }
  /** One page of a namespace's documents; `after` is the previous page's `next` (or a key). */
  async stateList(
    namespace: string[],
    o: { after?: string; limit?: number; reverse?: boolean } = {},
  ): Promise<StateItem[]> {
    return (await this.stateListPage(namespace, o)).items;
  }
  async stateListPage(
    namespace: string[],
    o: { after?: string; limit?: number; reverse?: boolean } = {},
  ): Promise<StatePage<StateItem>> {
    const r = await this.json<{ items: StateItem[]; next?: string | null }>("POST", "/v1/state/list", {
      namespace,
      ...o,
    });
    return { items: r.items, next: r.next ?? null };
  }
  /** Every document of a namespace, `page` at a time (1 to 1000), following the server's cursors. */
  iterStateList(namespace: string[], o: { reverse?: boolean; page?: number } = {}): AsyncGenerator<StateItem> {
    const page = o.page ?? 1000;
    return follow(
      (after) =>
        this.json<{ items: StateItem[]; next?: string | null }>("POST", "/v1/state/list", {
          namespace,
          after,
          limit: page,
          reverse: o.reverse || undefined,
        }),
      page,
    );
  }
  async stateNamespaces(
    o: {
      prefix?: string[];
      suffix?: string[];
      max_depth?: number;
      limit?: number;
      offset?: number;
      after?: string;
    } = {},
  ): Promise<string[][]> {
    return (await this.stateNamespacesPage(o)).items;
  }
  async stateNamespacesPage(
    o: {
      prefix?: string[];
      suffix?: string[];
      max_depth?: number;
      limit?: number;
      offset?: number;
      after?: string;
    } = {},
  ): Promise<StatePage<string[]>> {
    const r = await this.json<{ namespaces: string[][]; next?: string | null }>("POST", "/v1/state/namespaces", o);
    return { items: r.namespaces, next: r.next ?? null };
  }
  /** Every namespace under `prefix` (sorted), following the server's cursors. */
  iterStateNamespaces(
    o: { prefix?: string[]; suffix?: string[]; max_depth?: number; page?: number } = {},
  ): AsyncGenerator<string[]> {
    const { page = 1000, ...rest } = o;
    return follow(async (after) => {
      const r = await this.json<{ namespaces: string[][]; next?: string | null }>("POST", "/v1/state/namespaces", {
        ...rest,
        limit: page,
        after,
      });
      return { items: r.namespaces, next: r.next };
    }, page);
  }
  async stateSearch(
    namespace_prefix: string[],
    o: {
      query?: string;
      vector?: number[];
      filter?: Json;
      limit?: number;
      offset?: number;
      semantic?: boolean;
      after?: string;
    } = {},
  ): Promise<StateItem[]> {
    return (await this.stateSearchPage(namespace_prefix, o)).items;
  }
  async stateSearchPage(
    namespace_prefix: string[],
    o: {
      query?: string;
      vector?: number[];
      filter?: Json;
      limit?: number;
      offset?: number;
      semantic?: boolean;
      after?: string;
    } = {},
  ): Promise<StatePage<StateItem>> {
    const r = await this.json<{ items: StateItem[]; next?: string | null }>("POST", "/v1/state/search", {
      namespace_prefix,
      ...o,
    });
    return { items: r.items, next: r.next ?? null };
  }
  /** Every hit of a search, in its order, following the server's cursors. */
  iterStateSearch(
    namespace_prefix: string[],
    o: { query?: string; vector?: number[]; filter?: Json; semantic?: boolean; page?: number } = {},
  ): AsyncGenerator<StateItem> {
    const { page = 1000, ...rest } = o;
    return follow(
      (after) =>
        this.json<{ items: StateItem[]; next?: string | null }>("POST", "/v1/state/search", {
          namespace_prefix,
          ...rest,
          limit: page,
          after,
        }),
      page,
    );
  }

  async watch(w: { entities?: string[]; paths?: string[] }): Promise<string> {
    return (await this.json<{ id: string }>("POST", "/v1/watches", w)).id;
  }
  watchRead(id: string): Promise<Json> {
    return this.json("GET", `/v1/watches/${encodeURIComponent(id)}`);
  }

  /** Server-sent events of a watch; stop with the signal or by breaking the loop. */
  async *events(id: string, o: { lastEventId?: string; signal?: AbortSignal } = {}): AsyncGenerator<WatchEvent> {
    const extra: Record<string, string> = { accept: "text/event-stream" };
    if (o.lastEventId !== undefined) extra["last-event-id"] = o.lastEventId;
    const r = await this.f(this.base + `/v1/watches/${encodeURIComponent(id)}/events`, {
      headers: this.headers(extra),
      signal: o.signal,
    });
    if (!r.ok || !r.body) throw new OliviaDbError(r.status, (await r.json().catch(() => ({}))) as Json);
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += value;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let eid = "";
          const data: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("id:")) eid = line.slice(3).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trim());
          }
          if (data.length) yield { id: eid, data: JSON.parse(data.join("\n")) as Json };
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
}
