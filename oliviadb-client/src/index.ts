// SPDX-License-Identifier: Apache-2.0
/**
 * Client for OliviaDB's network API (spec/oliviadb-api.openapi.json): agent memory and layer-1
 * reads over HTTPS. Uses the platform's `fetch` (Node.js 22.18+, Deno, Bun, browsers, edge: this
 * module imports no Node.js built-in at load time). `ca` and `caFile` (a server with a certificate of
 * its own) need `node:https` and `node:fs`, which Node.js, Deno and Bun have; in a browser or an edge
 * runtime give a `fetch` of your own instead. The native client (`@olivia-db/client/native`) is
 * Node.js only.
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

import { readCaFile } from "./pem.ts";
import type https from "node:https";
import type { Readable as ReadableType } from "node:stream";
import { builtin } from "./builtin.ts";
import { trimEndChar } from "./text.ts";
import { isRead } from "./routes.ts";

export type Json = Record<string, unknown>;

/**
 * A transaction time, fact id or cursor. The server sends values above 2^53 - 1 as decimal
 * strings (a JavaScript number would round them); pass them back as received, as a
 * string or a bigint (sent as a string), never through Number().
 */
export type U64 = number | string | bigint;

/**
 * A version (a hybrid logical clock value, about 1.2e17): a `bigint`, or its decimal text. Never a
 * `number`: every version is above 2^53 - 1 and a number would round it, so `Number(etag)` and
 * `Date.now()` are refused by the type and, for a caller without types, by {@link asVersion}
 * (OliviaDB/oliviadb#349; the opaque `Version` class is planned for 0.6.0).
 */
export type Version = bigint | string;

/** A version as a bigint (exact); throws `TypeError` for a `number` and `RangeError` for text that is
 *  not a non-negative decimal integer. */
export function asVersion(v: unknown): bigint {
  if (typeof v === "bigint") {
    if (v < 0n) throw new RangeError(`a version is not negative: ${v}`);
    return v;
  }
  if (typeof v === "string" && /^[0-9]+$/.test(v)) return BigInt(v);
  if (typeof v === "number")
    throw new TypeError(
      `a version is a bigint or its decimal text, not the number ${v}: a number rounds above 2^53 - 1 (use BigInt(text) or the text itself)`,
    );
  throw new RangeError(
    `a version is a bigint or decimal text, not ${typeof v === "string" ? JSON.stringify(v) : typeof v}`,
  );
}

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
  /** Required: the server refuses a remember without it (422 `missing argument step_id`). It is also
   *  the idempotency key: the same id with another body is refused. */
  step_id: string;
  entities?: string[];
  facts?: Fact[];
  durability?: "durable" | "session";
  visibility?: "private" | "tenant";
}

export interface RecallArgs {
  query: string;
  budget?: number;
  /** Favours the recent episodes of this thread; the others stay candidates unless `thread_only`. */
  thread?: string;
  /** Only the episodes of `thread` can enter the pack (the server refuses it without a `thread`).
   * Facts and digests carry no thread and are left out. A server older than 0.6.0 refuses it
   * (412, `unknown argument thread_only`). */
  thread_only?: boolean;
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
  /** The document's counter (`version` before 0.6.0, still given beside it). Absent in the answers of a
   * server older than 0.6.0, which have `version` only. */
  revision?: number;
  /** Deprecated name of `revision`. */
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

/** Per-request limits (`Db.with`, and the `o` argument of `request`): the caller's `signal` ends the
 *  wait (a read throws the signal's reason; a write that was already sent is an
 *  {@link OutcomeUnknownError}: it may have been applied) and `timeoutMs` replaces the client's
 *  timeout for the request (0: none). */
export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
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
  /** How long, in milliseconds, a request that was not done is tried again (default
   *  `RETRY_FOR_MS`, 15 s), in addition to `retries` rounds of the nodes: it is given up when
   *  both are used up. A failover of a pair takes 5.7 s with the server's defaults. 0 leaves the
   *  count alone. */
  retryForMs?: number;
  /** A W3C `traceparent` sent with every request, or a function asked for each request (the
   *  current span's context of a tracer; `undefined`: that request carries none), so that the
   *  server's spans are children of the caller's (OliviaDB/oliviadb#111). */
  traceparent?: TraceparentSource;
  /** Told of each call when it ends: for logs, metrics and spans. The retries of one call are one
   *  event. An exception it throws is swallowed (a hook cannot fail a request). */
  onRequest?: RequestHook;
  /** Told each time a request is sent again, before the wait (OliviaDB/oliviadb#111). */
  onRetry?: RetryHook;
  fetch?: typeof fetch;
  /** How long one exchange may take (default 30 s): a request that passes it is given up. A
   *  write that was sent is then {@link OutcomeUnknownError}; a read goes to the next node, or
   *  fails with {@link UnavailableError}. */
  timeoutMs?: number;
  /** Trust the certificates of this PEM text (and not the platform's roots): a server with a
   *  certificate of its own. Requests then go through `node:https`. */
  ca?: string | Buffer;
  /** Trust the certificates of this PEM file; see `ca`. */
  caFile?: string;
}

/** The default of `retryForMs`: longer than a failover takes (5.7 s measured). */
export const RETRY_FOR_MS = 15_000;

export class OliviaDbError extends Error {
  override readonly name: string = "OliviaDbError";
  readonly status: number;
  readonly type: string;
  readonly detail: string;
  readonly retryable: boolean;
  readonly problem: Json;
  constructor(status: number, problem: Json, options?: { cause?: unknown }) {
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    super(`${status} ${text(problem.type)}: ${text(problem.detail)}`, options);
    this.status = status;
    this.problem = problem;
    this.type = text(problem.type);
    this.detail = text(problem.detail);
    this.retryable = problem.retryable === true;
  }

  /** The error of an answer, of the subclass its status and type say (what a caller handles
   *  apart): `NotFoundError`, `ConflictError`, `PreconditionFailedError`, `ForbiddenError`,
   *  `InvalidRequestError`, `UnavailableError`, `OutcomeUnknownError`; else this class. */
  static of(status: number, problem: Json, options?: { cause?: unknown }): OliviaDbError {
    if (
      problem.type === "outcome-unknown" ||
      (typeof problem.type === "string" && problem.type.endsWith("/outcome-unknown")) ||
      status === 504
    ) {
      // A 504 the server marks retryable (REMEMBER's, idempotent) is not an unknown outcome.
      if (problem.retryable !== true) return new OutcomeUnknownError(status, problem, options);
      return new UnavailableError(status, problem, options);
    }
    switch (status) {
      case 404:
        return new NotFoundError(status, problem, options);
      case 409:
        return new ConflictError(status, problem, options);
      case 412:
        return new PreconditionFailedError(status, problem, options);
      case 403:
        return new ForbiddenError(status, problem, options);
      case 400:
      case 422:
        return new InvalidRequestError(status, problem, options);
      case 429:
      case 503:
        return new UnavailableError(status, problem, options);
      default:
        return new OliviaDbError(status, problem, options);
    }
  }

  private text(member: string): string | undefined {
    const v = this.problem[member];
    return typeof v === "string" ? v : undefined;
  }

  /**
   * Whether this is the 403 of a read as of a version (or time) on a profile that does not say
   * `as_of allowed`: the read can be made again without `asOf` and sees the current data
   * (OliviaDB/oliviadb#252).
   */
  get refusesAsOf(): boolean {
    return this.status === 403 && String(this.detail).includes("does not allow reads as of a time");
  }
  /** The index the problem names (a unique index that holds the key, an unknown index). */
  get index(): string | undefined {
    return this.text("index");
  }
  /** The node that already holds the key (a conflict on insert). */
  get existing(): string | undefined {
    return this.text("existing");
  }
  /** The grant that refused the request (403). */
  get grant(): string | undefined {
    return this.text("grant");
  }
  /** The limit that was exceeded (a listing above the grant's `limit`). */
  get limit(): number | undefined {
    const v = this.problem.limit;
    if (typeof v === "number") return v;
    return typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined;
  }
  /** The field a validation failure is about. */
  get field(): string | undefined {
    return this.text("field");
  }
  /** The target a reference points to that does not exist, or that blocks a delete. */
  get target(): string | undefined {
    return this.text("target");
  }
  /**
   * Where the refusal came from: the place of the operation in the transaction's `ops` (a single
   * write is operation 0), `undefined` when the problem does not name one. Not the member `op` of
   * a failed `check`, which is the comparison (spec `native-protocol.md` 4.11).
   */
  get opIndex(): number | undefined {
    const v = this.problem.op_index;
    return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
  }
  /**
   * Why, in the server's stable word (`node-missing`, `exists`, `unique-index`, `referenced`,
   * `changed`, `alias`, ...); a word this client does not know is returned as it is. Branch on the
   * type and this, never on `detail`.
   */
  get reason(): string | undefined {
    return this.text("reason");
  }
}

/** 404: no such node, index entry or route. */
export class NotFoundError extends OliviaDbError {
  override readonly name: string = "NotFoundError";
}
/** 409: the node exists already, a unique index holds the key, a reference blocks the delete. */
export class ConflictError extends OliviaDbError {
  override readonly name: string = "ConflictError";
}
/** 412: the node changed since the version the write named (`expected_version`). */
export class PreconditionFailedError extends OliviaDbError {
  override readonly name: string = "PreconditionFailedError";
}
/** 403: no grant covers the request. */
export class ForbiddenError extends OliviaDbError {
  override readonly name: string = "ForbiddenError";
}
/** 400 or 422: the request is not valid. */
export class InvalidRequestError extends OliviaDbError {
  override readonly name: string = "InvalidRequestError";
}
/** A 503 of a node that does not serve at all (a standby, or one shutting down), not of one that is
 *  busy. */
function notServing(status: number, p: Json): boolean {
  const type = (p as { type?: unknown }).type;
  const kind = typeof type === "string" ? type.split("/").pop() : undefined;
  return (
    status === 503 &&
    (p as { retryable?: unknown }).retryable === true &&
    (kind === "unavailable" || kind === "shutting-down")
  );
}

/** 429 or 503, or a request that never left (no connection): not done, sending it again is safe. */
export class UnavailableError extends OliviaDbError {
  override readonly name: string = "UnavailableError";
}
/** 504, or a write that was sent and whose answer did not come (timeout, connection lost): it may
 *  or may not have been applied. Read before sending it again. */
export class OutcomeUnknownError extends OliviaDbError {
  override readonly name: string = "OutcomeUnknownError";
  /** The version the write is in on the node that answered, when the server said. */
  get version(): bigint | undefined {
    const v = this.problem.version;
    return typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : typeof v === "number" ? BigInt(v) : undefined;
  }
}

function transportError(cls: "unavailable" | "outcome-unknown", detail: string, cause: unknown): OliviaDbError {
  const tls = isTlsFailure(cause);
  return cls === "unavailable"
    ? new UnavailableError(
        503,
        {
          type: "unavailable",
          detail: tls
            ? `${detail} (the request did not reach the server: its certificate is not trusted; pass caFile)`
            : detail,
          retryable: !tls,
        },
        { cause },
      )
    : new OutcomeUnknownError(504, { type: "outcome-unknown", detail, retryable: false }, { cause });
}

/** Whether a failure of `fetch` came before the request was sent: nothing was applied. */
function notSent(err: unknown): boolean {
  const code = errorCode(err);
  return (
    (typeof code === "string" &&
      ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(
        code,
      )) ||
    isTlsFailure(err)
  );
}

function errorCode(err: unknown): unknown {
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  return e?.cause?.code ?? e?.code;
}

/** A certificate the client does not trust (Node's TLS error codes): the TLS handshake failed, so no
 *  request reached the server, and sending it again cannot help (OliviaDB/oliviadb#400). */
export function isTlsFailure(err: unknown): boolean {
  const code = errorCode(err);
  return (
    typeof code === "string" &&
    [
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "CERT_HAS_EXPIRED",
      "CERT_NOT_YET_VALID",
      "CERT_UNTRUSTED",
      "ERR_TLS_CERT_ALTNAME_INVALID",
    ].includes(code)
  );
}

/** Bodies above this length are sent after the server's `100 Continue` (or its refusal). */
const EXPECT_CONTINUE_CHARS = 64 * 1024;

/** A `fetch` over `node:https` (`node:http` for an `http:` URL), with the given agent (its CA: what `ca`
 *  and `caFile` use) or the default one. It makes the requests the client makes: a method, headers,
 *  a string body, a signal. */
function httpsFetch(agent?: https.Agent): typeof fetch {
  const https = builtin<typeof import("node:https")>("https");
  const http = builtin<typeof import("node:http")>("http");
  const Readable = builtin<{ Readable: typeof ReadableType }>("stream").Readable;
  return (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const body = typeof init.body === "string" ? init.body : undefined;
    const large = body !== undefined && body.length > EXPECT_CONTINUE_CHARS;
    // The length is announced with the headers (the body follows the go-ahead): without it the
    // body goes out chunked, the server cannot see that it is over its limit before it reads it,
    // and it answers `100 Continue` first (#175).
    if (body !== undefined && !("content-length" in headers))
      headers["content-length"] = String(new TextEncoder().encode(body).length);
    /** One try. */
    const attempt = (): Promise<Response> =>
      new Promise<Response>((resolve, reject) => {
        const req = (url.protocol === "http:" ? http : https).request(
          url,
          {
            method: init.method ?? "GET",
            headers,
            agent: url.protocol === "http:" ? undefined : agent,
            signal: init.signal ?? undefined,
          },
          (res) => {
            const h = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) v.forEach((x) => h.append(k, x));
              else if (v !== undefined) h.set(k, v);
            }
            const noBody = res.statusCode === 204 || res.statusCode === 304;
            resolve(
              new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
                status: res.statusCode ?? 0,
                headers: h,
              }),
            );
          },
        );
        let bodyWritten = !large;
        req.on("error", (e: NodeJS.ErrnoException) => {
          // A kept connection that the server closed after its last answer (a 413 it did not read
          // the body for, from a server that did not say `connection: close`) fails the next
          // request's headers with EPIPE or ECONNRESET. Nothing of this request had been
          // delivered (its body waits for the server's go-ahead), so it is sent again, once, on a
          // new connection.
          if (large && !bodyWritten && req.reusedSocket && (e.code === "EPIPE" || e.code === "ECONNRESET")) {
            reject(new StaleConnection(e));
          } else {
            reject(e);
          }
        });
        if (large) {
          // A large body waits for the server's go-ahead (RFC 9110, 10.1.1): a server that refuses
          // it (413) answers instead, and that answer is read. Sent blind, the server's close would
          // surface as EPIPE, reported as "may have been applied". A server that says nothing
          // gets the body after a second.
          req.setHeader("expect", "100-continue");
          let sent = false;
          const go = () => {
            if (sent) return;
            sent = true;
            clearTimeout(timer);
            bodyWritten = true;
            req.end(body);
          };
          const timer = setTimeout(go, 1000);
          req.once("continue", go);
          req.once("response", () => {
            sent = true;
            clearTimeout(timer);
          });
          req.once("error", () => clearTimeout(timer));
          req.flushHeaders();
          return;
        }
        req.end(body);
      });
    // A few kept connections may have been closed together: each is dropped by the failure.
    const tries = async (left: number): Promise<Response> => {
      try {
        return await attempt();
      } catch (e) {
        if (!(e instanceof StaleConnection)) throw e;
        if (left > 0) return tries(left - 1);
        throw e.original;
      }
    };
    return tries(3);
  };
}

/** @internal A try that failed before anything of the request reached the server, on a kept connection. */
class StaleConnection extends Error {
  readonly original: unknown;
  constructor(original: unknown) {
    super("stale connection");
    this.original = original;
  }
}

function clean(o: object): Json {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** What a request did, given to the `onRequest` hook of a client when the call ends
 *  (OliviaDB/oliviadb#111). `status` is the HTTP status of the answer (200 for a native answer that
 *  carried rows), `error` the {@link OliviaDbError} it ended with, if any (`status` is then the
 *  error's; 0 when the error has none). `traceparent` is the W3C Trace Context header the request
 *  carried, the one the server's own spans are children of. */
export interface RequestEvent {
  protocol: "http" | "native";
  /** The HTTP method, or the native route's name (`GET`, `TXN`, `BATCH_GET`...). */
  method: string;
  path: string;
  status: number;
  durationMs: number;
  traceparent?: string;
  error?: OliviaDbError;
  /** The path without its keys (`/Customer/{key}`): what a span name or a metric label may carry
   *  (a key can be personal data). Set when the event is delivered; see {@link pathTemplate}. */
  pathTemplate?: string;
  /** The write was sent and its answer did not come: read before sending it again. */
  outcomeUnknown?: boolean;
}

/** One hook, or several: each hears every request in order (OliviaDB/oliviadb#111). */
export type RequestHook = ((e: RequestEvent) => void) | readonly ((e: RequestEvent) => void)[];

/** A request that was not done and is sent again (OliviaDB/oliviadb#111): a node that answered
 *  `retryable: true`, a node that could not be reached, a read that got no answer. A write that was
 *  sent and got no answer is not retried: it ends as {@link OutcomeUnknownError}, no event. */
export interface RetryEvent {
  protocol: "http" | "native";
  method: string;
  path: string;
  /** The attempt that failed, from 1. */
  attempt: number;
  /** Why it is sent again. */
  error: OliviaDbError;
  /** How long the client waits before the next attempt, in milliseconds (0: another node at once). */
  waitMs: number;
  /** The path without its keys, see {@link pathTemplate}. */
  pathTemplate: string;
}

/** A native connection made again, or an attempt to that failed (OliviaDB/oliviadb#111). */
export interface ReconnectEvent {
  /** The connects that failed in a row before this one. */
  failures: number;
  /** Absent: connected. Else why this connect failed (the call that wanted it throws it). */
  error?: OliviaDbError;
}

/** One hook, or several, each heard in order. */
export type RetryHook = ((e: RetryEvent) => void) | readonly ((e: RetryEvent) => void)[];
export type ReconnectHook = ((e: ReconnectEvent) => void) | readonly ((e: ReconnectEvent) => void)[];

/** @internal Tell one hook or several; what they throw is dropped. */
export function tell<E>(hook: ((e: E) => void) | readonly ((e: E) => void)[] | undefined, ev: E): void {
  if (!hook) return;
  for (const h of typeof hook === "function" ? [hook] : hook) {
    try {
      h(ev);
    } catch {
      // a hook cannot fail a request, nor keep another from hearing it
    }
  }
}

/** A `traceparent` source for the current OpenTelemetry context (OliviaDB/oliviadb#111), given the
 *  `@opentelemetry/api` module: `traceparent: otelTraceparent(await import("@opentelemetry/api"))`.
 *  The configured propagator writes the active context (W3C Trace Context by default), so the
 *  server's spans are children of the caller's current span; no header when there is no valid span. */
export function otelTraceparent(api: {
  context: { active(): unknown };
  propagation: { inject(context: never, carrier: Record<string, string>): void };
}): () => string | undefined {
  return () => {
    const carrier: Record<string, string> = {};
    api.propagation.inject(api.context.active() as never, carrier);
    return carrier.traceparent;
  };
}

const FIXED_ROUTES = new Set([
  "memory",
  "state",
  "txn",
  "layouts",
  "lookup",
  "search",
  "changes",
  "watch",
  "admin",
  "data",
]);

/** A request path without its keys (OliviaDB/oliviadb#111): in an aggregate path
 *  (`/v1/aggregates/Customer/C1/Account/A2`, or a native request's `/Customer/C1`) the type names
 *  stay and each key becomes `{key}`; of any other route the first two segments stay and the rest is
 *  `{...}`. The query string is dropped. */
export function pathTemplate(path: string): string {
  const parts = path
    .split("?")[0]
    .split("/")
    .filter((x) => x !== "");
  let head: string[] = [];
  let rest = parts;
  if (parts[0] === "v1" && parts[1] === "aggregates") {
    head = ["v1", "aggregates"];
    rest = parts.slice(2);
  } else if (parts[0] === "v1") {
    const keep = parts.length > 2 && parts[1] === "lookup" ? parts.slice(0, 3) : parts.slice(0, 2);
    return "/" + (parts.length > keep.length ? [...keep, "{...}"] : keep).join("/");
  } else if (FIXED_ROUTES.has(parts[0] ?? "")) {
    return "/" + (parts.length > 1 ? [parts[0], "{...}"] : [parts[0]]).join("/");
  }
  return "/" + [...head, ...rest.map((x, i) => (i % 2 === 0 ? x : "{key}"))].join("/");
}

/** A `traceparent` string, or a function asked for each request (`undefined`: none). */
export type TraceparentSource = string | (() => string | undefined);

/** @internal The value for one request. A throwing function means no header. */
export function traceparentOf(s: TraceparentSource | undefined): string | undefined {
  if (typeof s !== "function") return s;
  try {
    return s() || undefined;
  } catch {
    return undefined;
  }
}

interface DiagChannel {
  readonly hasSubscribers: boolean;
  publish(message: unknown): void;
}

let diagChannel: DiagChannel | null | undefined;

/** The `node:diagnostics_channel` channel `oliviadb:request`, where Node has the module (a
 *  browser does not): every request that ends is published to it as a {@link RequestEvent}
 *  (OliviaDB/oliviadb#111), so APM tools and `diagnostics_channel.subscribe` see requests without
 *  a hook set on the client. */
function diag(): DiagChannel | null {
  if (diagChannel === undefined) {
    try {
      const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
      const m = proc?.getBuiltinModule?.("node:diagnostics_channel") as
        { channel(name: string): DiagChannel } | undefined;
      diagChannel = m ? m.channel("oliviadb:request") : null;
    } catch {
      diagChannel = null;
    }
  }
  return diagChannel;
}

/** @internal Whether a request is reported to anyone: a hook, or a subscriber of the channel. */
export function reported(hook: RequestHook | undefined): boolean {
  return (hook !== undefined && !(Array.isArray(hook) && hook.length === 0)) || diag()?.hasSubscribers === true;
}

/** @internal Tell the hook and the channel; what they throw is dropped. */
export function emit(hook: RequestHook | undefined, ev: RequestEvent): void {
  const e: RequestEvent = {
    ...ev,
    pathTemplate: pathTemplate(ev.path),
    outcomeUnknown: ev.error instanceof OutcomeUnknownError,
  };
  const ch = diag();
  if (ch?.hasSubscribers) {
    try {
      ch.publish(e);
    } catch {
      // a subscriber cannot fail a request
    }
  }
  if (!hook) return;
  for (const h of typeof hook === "function" ? [hook] : hook) {
    try {
      h(e);
    } catch {
      // a hook cannot fail a request, nor keep another from hearing it
    }
  }
}

/** The problem of an `error` event, with which the server ends a stream (it shuts down, or the credential no
 * longer authenticates); open the stream again after the last position when it is retryable. */
function streamError(problem: Json): OliviaDbError {
  const p = problem as { status?: unknown };
  return OliviaDbError.of(typeof p.status === "number" ? p.status : 503, problem);
}

/** A fresh W3C `traceparent` (`00-<trace id>-<parent id>-<flags>`, W3C Trace Context 3.2): a random
 *  16-byte trace id and 8-byte parent id, never all zero. `sampled` sets the flag that asks the
 *  server to record the trace. */
export function newTraceparent(sampled = false): string {
  const hex = (n: number): string => {
    const b = globalThis.crypto.getRandomValues(new Uint8Array(n));
    if (b.every((x) => x === 0)) b[n - 1] = 1;
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  };
  return `00-${hex(16)}-${hex(8)}-${sampled ? "01" : "00"}`;
}

export class OliviaDbClient {
  private readonly bases: string[];
  private cur = 0;
  /** The credential; a private field, so that printing or serializing the client never shows it. */
  readonly #auth: string;
  private readonly retries: number;
  private readonly retryForMs: number;
  private readonly traceparent?: TraceparentSource;
  private readonly onRequest?: RequestHook;
  private readonly onRetry?: RetryHook;
  private readonly f: typeof fetch;
  /** The request function of a large body when `f` is the runtime's `fetch`: see {@link httpsFetch}. */
  private readonly fLarge?: typeof fetch;
  private readonly timeoutMs: number;
  private readonly agent?: https.Agent;
  private closed = false;
  /** A `fetch` the caller gave keeps its own connections: the client sends nothing extra through it. */
  private readonly ownFetch: boolean;

  constructor(o: ClientOptions) {
    if ((o.token === undefined) === (o.apiKey === undefined)) throw new Error("give either token or apiKey");
    this.bases = (Array.isArray(o.baseUrl) ? o.baseUrl : [o.baseUrl]).map((u) => trimEndChar(u, "/"));
    if (this.bases.length === 0) throw new Error("no base URL");
    this.#auth = o.token !== undefined ? `Bearer ${o.token}` : `Token ${o.apiKey}`;
    this.retries = o.retries ?? 3;
    this.retryForMs = o.retryForMs ?? RETRY_FOR_MS;
    this.traceparent = o.traceparent;
    this.onRequest = o.onRequest;
    this.onRetry = o.onRetry;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.ownFetch = o.fetch !== undefined;
    if (o.fetch !== undefined && (o.ca !== undefined || o.caFile !== undefined))
      throw new Error(
        "ca and caFile configure the client's own https agent: they cannot be combined with a custom fetch",
      );
    const ca = o.ca ?? (o.caFile !== undefined ? readCaFile(o.caFile) : undefined);
    if (ca !== undefined && o.fetch === undefined) {
      this.agent = new (builtin<typeof import("node:https")>("https").Agent)({ ca, keepAlive: true });
      this.f = httpsFetch(this.agent);
    } else {
      this.f = o.fetch ?? fetch;
      if (o.fetch === undefined) {
        // `fetch` (undici) writes a large body without waiting for the server: a server that
        // refuses it (413) and closes the connection resets that write, and the refusal is lost
        // ("outcome unknown", #175). Large bodies go through the Expect: 100-continue path.
        try {
          this.fLarge = httpsFetch();
        } catch {
          // no node:http here (a browser, an edge runtime): fetch for everything
        }
      }
    }
  }

  /** Ends the client: connections kept open are closed (when it has its own, with `ca` or
   *  `caFile`), and later requests fail with {@link UnavailableError}. Also `using client = ..`
   *  and `Symbol.dispose`. Nothing else needs closing: `fetch` makes connections when needed. */
  close(): void {
    this.closed = true;
    this.agent?.destroy();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private headers(extra?: Record<string, string>, tp?: string): Record<string, string> {
    const h: Record<string, string> = { authorization: this.#auth, accept: "application/json", ...extra };
    if (tp) h.traceparent = tp;
    return h;
  }

  private warned429 = false;

  private retrying(method: string, path: string, attempt: number, error: OliviaDbError, waitMs: number): void {
    if (this.onRetry)
      tell(this.onRetry, { protocol: "http", method, path, attempt, error, waitMs, pathTemplate: pathTemplate(path) });
  }

  private get base(): string {
    return this.bases[this.cur];
  }

  private next(primary: string | null): void {
    const p = primary == null ? primary : trimEndChar(primary, "/");
    const i = p ? this.bases.indexOf(p) : -1;
    this.cur = i >= 0 ? i : (this.cur + 1) % this.bases.length;
  }

  /**
   * One request with the retry contract of the network API: an answer with `retryable: true` was
   * not done and goes again (at once to the node a 503 names as primary, else the next one, the
   * same node after Retry-After); a request that could not be sent (no connection) goes to the
   * next node; a request that was sent and got no answer (timeout, connection reset) goes again
   * only when `resend` (a read: a GET or a `POST` route that only reads; or a write that carries
   * an idempotency key: `remember` with a step id); any other write ends as {@link OutcomeUnknownError}. Transport failures are
   * {@link OliviaDbError}s, not `TypeError`s.
   */
  private async send(
    method: string,
    path: string,
    body?: object,
    extra?: Record<string, string>,
    resend = isRead(method, path),
    o?: RequestOptions,
  ): Promise<{ status: number; text: string }> {
    const tp = traceparentOf(this.traceparent);
    if (!reported(this.onRequest)) return this.sendWith(tp, method, path, body, extra, resend, o);
    const t0 = performance.now();
    let status = 0;
    let error: OliviaDbError | undefined;
    try {
      const r = await this.sendWith(tp, method, path, body, extra, resend, o);
      status = r.status;
      return r;
    } catch (e) {
      if (e instanceof OliviaDbError) {
        error = e;
        status = e.status;
      }
      throw e;
    } finally {
      emit(this.onRequest, {
        protocol: "http",
        method,
        path,
        status,
        durationMs: performance.now() - t0,
        traceparent: tp,
        error,
      });
    }
  }

  private async sendWith(
    tp: string | undefined,
    method: string,
    path: string,
    body?: object,
    extra?: Record<string, string>,
    resend = isRead(method, path),
    o?: RequestOptions,
  ): Promise<{ status: number; text: string }> {
    if (this.closed) throw transportError("unavailable", "the client is closed", undefined);
    o?.signal?.throwIfAborted();
    const limit = o?.timeoutMs ?? this.timeoutMs;
    // A fresh timeout for each attempt (the caller's signal spans them all).
    const attemptSignal = (): AbortSignal | undefined => {
      const signals = [...(limit > 0 ? [AbortSignal.timeout(limit)] : []), ...(o?.signal ? [o.signal] : [])];
      return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    };
    const n = this.bases.length;
    // With several nodes every one gets its turn before the retries run out.
    const budget = this.retries * n;
    const deadline = Date.now() + this.retryForMs;
    for (let attempt = 0; ;) {
      // Failing over takes seconds: a count of attempts alone gave up before it was done.
      const mayRetry = attempt < budget || Date.now() < deadline;
      const h = this.headers(body ? { "content-type": "application/json", ...extra } : extra, tp);
      let r: Response;
      let text: string;
      let f = this.f;
      try {
        const payload = body
          ? JSON.stringify(clean(body), (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))
          : undefined;
        if (payload !== undefined && payload.length > EXPECT_CONTINUE_CHARS && this.fLarge) f = this.fLarge;
        r = await f(this.base + path, { method, headers: h, body: payload, signal: attemptSignal() });
        text = await r.text();
      } catch (err) {
        const sent = !notSent(err);
        const why = err instanceof Error ? err.message : String(err);
        // The caller gave up: no retry, and a read ends with the caller's own reason.
        if (o?.signal?.aborted && !(sent && !resend)) throw o.signal.reason;
        if (sent && !resend) {
          throw transportError(
            "outcome-unknown",
            `${method} ${path}: no answer (${why}); the request may have been applied: read before you write again`,
            err,
          );
        }
        // A node that is down, or a read that got no answer: the next node (only when there is
        // another).
        if (n === 1 || !mayRetry) {
          throw transportError("unavailable", `${method} ${path}: ${why}`, err);
        }
        attempt++;
        this.next(null);
        const waitMs = attempt % n === 0 ? 200 * attempt : 0;
        this.retrying(method, path, attempt, transportError("unavailable", `${method} ${path}: ${why}`, err), waitMs);
        if (waitMs) await new Promise((res) => setTimeout(res, waitMs));
        continue;
      }
      if (r.ok) return { status: r.status, text };
      let p: Json;
      try {
        p = JSON.parse(text) as Json;
      } catch {
        p = { type: "about:blank", detail: text, retryable: false };
      }
      const e = OliviaDbError.of(r.status, p);
      const leave = notServing(r.status, p) ? this.base : undefined;
      if (e.retryable && mayRetry) {
        attempt++;
        this.next(r.headers.get("oliviadb-primary"));
        // A move to another node is tried at once; the same node after its Retry-After.
        // A 429's Retry-After is whole seconds, at least 1: `retry-after-ms` is the exact wait
        // (OliviaDB/oliviadb#319).
        if (r.status === 429 && !this.warned429) {
          this.warned429 = true;
          console.warn(
            `oliviadb: ${method} ${path}: 429 rate-limited by the server (http_limits); waiting before sending again. Set http_limits on the server for a benchmark or an internal service.`,
          );
        }
        const exactMs = Number(r.headers.get("retry-after-ms"));
        const waitMs =
          n === 1 || attempt % n === 0
            ? r.headers.get("retry-after-ms") !== null && Number.isFinite(exactMs) && exactMs >= 0
              ? exactMs
              : Math.max(100, 1000 * Number(r.headers.get("retry-after") ?? 1) * Math.max(1, Math.floor(attempt / n)))
            : 0;
        this.retrying(method, path, attempt, e, waitMs);
        if (waitMs) await new Promise((res) => setTimeout(res, waitMs));
        if (leave !== undefined) await this.drop(f, leave);
        continue;
      }
      if (leave !== undefined) await this.drop(f, leave);
      throw e;
    }
  }

  /** Ends a kept connection to a node that does not serve: behind one address for several nodes it
   *  stays with the node that refused. `fetch` has no call for that, so a request that asks the
   *  server to close takes the connection; the next try then opens a new one. */
  private async drop(f: typeof fetch, base: string): Promise<void> {
    if (this.ownFetch) return;
    try {
      const r = await f(base + "/healthz", {
        headers: { connection: "close" },
        signal: AbortSignal.timeout(2000),
      });
      await r.text();
    } catch {
      // the next try finds out for itself
    }
  }

  private async json<T = Json>(
    method: string,
    path: string,
    body?: object,
    extra?: Record<string, string>,
    resend?: boolean,
    o?: RequestOptions,
  ): Promise<T> {
    const r = await this.send(method, path, body, extra, resend, o);
    const t = r.text;
    return (t ? JSON.parse(t) : {}) as T;
  }

  /**
   * Any route of the network API: `path` from `/v1`, with its query, already encoded. The
   * answer's JSON; a failure throws OliviaDbError after the client's retries and failover.
   * The typed models and queries (`@olivia-db/client/dsl`) send their requests through it.
   */
  request<T = Json>(method: string, path: string, body?: object, o?: RequestOptions): Promise<T> {
    return this.json<T>(method, path, body, undefined, undefined, o);
  }

  /**
   * `GET /v1/find/{type}`: ask a node type (its path, `Customer/Card`) by the value of the fields
   * `by`; the server chooses the index (no synchronous index of the type that starts with those
   * fields: 422 `no-index`, never a scan). The answer of a lookup, whose `index` names the index
   * used; `params` are those of a lookup (`limit`, `after`, `from`, `to`, `prefix`, `count`).
   */
  find<T = Json>(
    type: string,
    by: string[],
    key: string[],
    params: Record<string, string> = {},
    o?: RequestOptions,
  ): Promise<T> {
    if (by.length === 0 || by.length !== key.length)
      throw new RangeError("find: one value in key for each field in by");
    // Each key part is percent-encoded to join them (a comma inside one), and the whole value
    // again as a query value; the native protocol sends the first form.
    const q = { ...params, by: by.join(","), key: key.map(encodeURIComponent).join(",") };
    const query = Object.entries(q)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("&");
    const path = type.split("/").map(encodeURIComponent).join("/");
    return this.request<T>("GET", `/v1/find/${path}?${query}`, undefined, o);
  }

  /** A route that reads with a POST (`/v1/aggregates:batchGet`): like `request`, but a request
   *  that was sent and got no answer is sent again, as a GET would be. */
  requestRead<T = Json>(path: string, body: object, o?: RequestOptions): Promise<T> {
    return this.json<T>("POST", path, body, undefined, true, o);
  }

  remember(a: RememberArgs): Promise<Json> {
    // Idempotent per step id: sent again after a lost answer, the server replays the first call's
    // result. Without a step id it would write twice, so it is not.
    const step = typeof a.step_id === "string" && a.step_id !== "";
    return this.json("POST", "/v1/memory/remember", a, step ? { "idempotency-key": a.step_id } : undefined, step);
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

  /** The numbered fields of a registered writer layout (read scope). */
  layoutGet(id: string): Promise<Json> {
    return this.json("GET", `/v1/layouts/${encodeURIComponent(id)}`);
  }

  /** List registered layouts, or retrieve one and its sources by id (admin). */
  adminLayouts(id?: string): Promise<Json> {
    return this.json("GET", id === undefined ? "/v1/admin/layouts" : `/v1/admin/layouts/${encodeURIComponent(id)}`);
  }

  /** Irreversibly erase an aggregate subject (admin). */
  aggEraseSubject(aggregate: string, subject: string): Promise<Json> {
    return this.json("POST", "/v1/admin/aggregates/erase", { aggregate, subject });
  }

  /** The operator report (stats or check; admin). */
  async adminReport(which: "stats" | "check"): Promise<Json> {
    if (which !== "stats" && which !== "check") throw new RangeError("the reports are stats and check");
    return this.json("GET", `/v1/admin/${which}`);
  }

  /** Compact deleted recall-index entries out of the live files (admin). */
  memoryIndexPurge(): Promise<Json> {
    return this.json("POST", "/v1/admin/memory/index/purge", {});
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
  async statePut(a: {
    namespace: string[];
    key: string;
    value: unknown;
    ttl_ms?: number;
    /** Only if the document is at this revision (0: only if absent). */
    expected_revision?: number;
    /** The deprecated name of `expected_revision`: it is sent as it. Giving both is an error. */
    expected_version?: number;
    index?: string[] | false;
    vector?: number[];
    visibility?: "private" | "tenant";
  }): Promise<{ revision: number; version: number }> {
    const { expected_version, ...rest } = a;
    if (expected_version !== undefined && a.expected_revision !== undefined)
      throw new TypeError("statePut: give expected_revision or its deprecated alias expected_version, not both");
    return this.json(
      "POST",
      "/v1/state/put",
      expected_version === undefined ? rest : { ...rest, expected_revision: expected_version },
    );
  }
  /**
   * Write up to 1000 documents of one namespace in one transaction: all are stored or none (a server of
   * 0.6.4 or later; an earlier one answers 422 `unknown argument`). An item without `key` is appended
   * under a fresh increasing key, as `stateAppend` does. The answer has one `{key, version}` per item,
   * in the order given.
   */
  async statePutMany(a: {
    namespace: string[];
    items: Array<{ key?: string; value: unknown; ttl_ms?: number; index?: string[] | false; vector?: number[] }>;
    visibility?: "private" | "tenant";
  }): Promise<Array<{ key: string; version: number }>> {
    return (await this.json<{ items: Array<{ key: string; version: number }> }>("POST", "/v1/state/put", a)).items;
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
  /** Set once a server answered 404 or 405 to `/v1/state/get_many`: it is older than the route. */
  private noGetMany = false;
  /**
   * The documents at `keys` of one namespace, one entry per key in the order given (`null` where there
   * is none): one request per 100 keys. A server without the route (404 or 405: the route itself never
   * answers 404) is read key by key, and the refusal is paid once per client.
   */
  async stateGetMany(namespace: string[], keys: string[]): Promise<(StateItem | null)[]> {
    if (keys.length === 0) return [];
    if (!this.noGetMany) {
      const out: (StateItem | null)[] = [];
      try {
        for (let i = 0; i < keys.length; i += 100) {
          const r = await this.json<{ items: (StateItem | null)[] }>("POST", "/v1/state/get_many", {
            namespace,
            keys: keys.slice(i, i + 100),
          });
          out.push(...r.items);
        }
        return out;
      } catch (e) {
        if (!(e instanceof OliviaDbError) || (e.status !== 404 && e.status !== 405)) throw e;
        this.noGetMany = true;
      }
    }
    const out: (StateItem | null)[] = [];
    for (const k of keys) out.push(await this.stateGet(namespace, k));
    return out;
  }
  async stateDelete(namespace: string[], key?: string, prefix = false): Promise<number> {
    return (
      await this.json<{ deleted: number }>("POST", "/v1/state/delete", { namespace, key, prefix: prefix || undefined })
    ).deleted;
  }
  /**
   * Delete every document of this namespace and of no other (`stateDelete(..., true)` also deletes the
   * namespaces below it). One request and all or nothing on a 0.6.4 server (`state_delete` with `all`);
   * resolves to how many were deleted. A server that refuses the argument (422, `unknown argument`)
   * gets one request per document instead, which is not atomic.
   */
  async stateClear(namespace: string[]): Promise<number> {
    try {
      return (await this.json<{ deleted: number }>("POST", "/v1/state/delete", { namespace, all: true })).deleted;
    } catch (e) {
      if (!(e instanceof OliviaDbError && e.status === 422 && e.detail.includes("unknown argument"))) throw e;
    }
    const keys: string[] = [];
    for await (const i of this.iterStateList(namespace)) keys.push(i.key);
    let n = 0;
    for (const k of keys) n += await this.stateDelete(namespace, k);
    return n;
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
      /** BM25 word matching only, no embedder (servers from 0.6; scores are BM25 scores). */
      lexical?: boolean;
      only_matches?: boolean;
      min_score?: number;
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
      /** BM25 word matching only, no embedder (servers from 0.6; scores are BM25 scores). */
      lexical?: boolean;
      only_matches?: boolean;
      min_score?: number;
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

  /** The change stream under `paths` as server-sent events (`GET /v1/changes`,
   *  `Accept: text/event-stream`), opened now: it resolves when the server has fixed the stream's
   *  start (the `started` event, spec native-protocol.md 4), so a write made after it resolves is
   *  on the stream. `start` is the position the stream starts after. A server older than 0.6 sends
   *  no such event and nothing at all until the first change: after `startedWaitMs` (default 3000)
   *  the stream is returned with `start` null and `startConfirmed` false, and a write made right
   *  after may fall before the start. `events` yields the records (kind `change`, `id` the
   *  position); stop with `close()`, the signal, or by leaving a `for await`. */
  async changeStream(
    paths: string[],
    from: string,
    o: { signal?: AbortSignal; startedWaitMs?: number } = {},
  ): Promise<{
    start: string | null;
    startConfirmed: boolean;
    events: AsyncGenerator<{ id: string; event: string; data: Json }>;
    close: () => Promise<void>;
  }> {
    const q = [...paths.map((p) => `path=${encodeURIComponent(p)}`), `from=${encodeURIComponent(from)}`];
    const ac = new AbortController();
    o.signal?.addEventListener("abort", () => ac.abort(), { once: true });
    if (o.signal?.aborted) ac.abort();
    const r = await this.f(this.base + `/v1/changes?${q.join("&")}`, {
      headers: this.headers({ accept: "text/event-stream" }, traceparentOf(this.traceparent)),
      signal: ac.signal,
    });
    if (!r.ok || !r.body) {
      const p = (await r.json().catch(() => ({}))) as Json;
      if (notServing(r.status, p)) await this.drop(this.f, this.base);
      throw OliviaDbError.of(r.status, p);
    }
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    let pending: Promise<ReadableStreamReadResult<string>> | undefined;
    type Ev = { id: string; event: string; data: Json };
    /** The next event; null at the end of the stream; undefined when none came within `ms`. */
    const next = async (ms?: number): Promise<Ev | null | undefined> => {
      const until = ms === undefined ? undefined : Date.now() + ms;
      for (;;) {
        const i = buf.indexOf("\n\n");
        if (i >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let id = "";
          let event = "message";
          const data: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("id:")) id = line.slice(3).trim();
            else if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trim());
          }
          if (data.length) return { id, event, data: JSON.parse(data.join("\n")) as Json };
          continue;
        }
        pending ??= reader.read();
        let got: ReadableStreamReadResult<string> | undefined;
        if (until === undefined) got = await pending;
        else {
          let timer: ReturnType<typeof setTimeout> | undefined;
          got = await Promise.race([
            pending,
            new Promise<undefined>(
              (res) => (timer = setTimeout(() => res(undefined), Math.max(0, until - Date.now()))),
            ),
          ]);
          clearTimeout(timer);
          if (got === undefined) return undefined;
        }
        pending = undefined;
        if (got.done) return null;
        buf += got.value;
      }
    };
    const close = (): Promise<void> => {
      // Abort first: cancelling a reader whose read is pending waits for the source otherwise.
      ac.abort();
      void reader.cancel().catch(() => {});
      return Promise.resolve();
    };
    let start: string | null = null;
    let held: Ev | undefined;
    try {
      const first = await next(o.startedWaitMs ?? 3000);
      if (first && first.event === "started") {
        const p = (first.data as { position?: unknown }).position;
        start = typeof p === "string" ? p : "";
      } else if (first) held = first;
    } catch (e) {
      await close();
      throw e;
    }
    async function* events(): AsyncGenerator<Ev> {
      try {
        if (held) yield held;
        for (;;) {
          const e = await next();
          if (e === null || e === undefined) return;
          if (e.event === "error") throw streamError(e.data);
          // A resumed stream says `started` again; the start is the first one's.
          if (e.event !== "started") yield e;
        }
      } finally {
        await close();
      }
    }
    return { start, startConfirmed: start !== null, events: events(), close };
  }

  /** Server-sent events of a watch; stop with the signal or by breaking the loop. */
  async *events(id: string, o: { lastEventId?: string; signal?: AbortSignal } = {}): AsyncGenerator<WatchEvent> {
    const extra: Record<string, string> = { accept: "text/event-stream" };
    if (o.lastEventId !== undefined) extra["last-event-id"] = o.lastEventId;
    const r = await this.f(this.base + `/v1/watches/${encodeURIComponent(id)}/events`, {
      headers: this.headers(extra, traceparentOf(this.traceparent)),
      signal: o.signal,
    });
    if (!r.ok || !r.body) {
      const p = (await r.json().catch(() => ({}))) as Json;
      if (notServing(r.status, p)) await this.drop(this.f, this.base);
      throw OliviaDbError.of(r.status, p);
    }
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
          let event = "message";
          const data: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("id:")) eid = line.slice(3).trim();
            else if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trim());
          }
          if (!data.length) continue;
          const parsed = JSON.parse(data.join("\n")) as Json;
          if (event === "error") throw streamError(parsed);
          yield { id: eid, data: parsed };
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
}
