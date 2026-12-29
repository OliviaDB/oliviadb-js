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

import { TokenSource, type TokenFunction } from "./token.ts";
export type { TokenFunction };
import { brandErrors } from "./brand.ts";
import { newTxnId, opPaths, TXN_ID_CAPABILITY, TXN_ID_HEADER } from "./txnid.ts";
export { newTxnId, txnRoute } from "./txnid.ts";
import { readCaFile } from "./pem.ts";
import type https from "node:https";
import type { Readable as ReadableType } from "node:stream";
import { builtin } from "./builtin.ts";
import { trimEndChar } from "./text.ts";
import { isRead } from "./routes.ts";
import { warnClearText } from "./warn.ts";

/** A JSON object map used for wire payloads and problem documents. */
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
 * (OliviaDB/oliviadb#349). The `Version` of the version 2 types (`v2.ts`) is taken as it is
 * (OliviaDB/oliviadb#262).
 */
export type Version = bigint | string | { readonly isOliviaDbVersion: true; toString(): string };

/** A version as a bigint (exact); throws `TypeError` for a `number` and `RangeError` for text that is
 *  not a non-negative decimal integer. */
export function asVersion(v: unknown): bigint {
  if (typeof v === "bigint") {
    if (v < 0n) throw new RangeError(`a version is not negative: ${v}`);
    return v;
  }
  if (typeof v === "string" && /^[0-9]+$/.test(v)) return BigInt(v);
  if ((v as { isOliviaDbVersion?: unknown } | null | undefined)?.isOliviaDbVersion === true) return BigInt(String(v));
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

/** A structured fact asserted with an episode in {@link RememberArgs}. */
export interface Fact {
  entity: string;
  attr: string;
  value: string;
  valid_from?: number;
}

/** Arguments for {@link OliviaDbClient.remember}. */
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

/** Arguments for {@link OliviaDbClient.recall}. */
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

/** One recalled episode, fact, or digest entry inside {@link RecallResult.items}. */
export interface RecallItem {
  ref: string;
  kind: string;
  tokens: number;
}

/** Response returned by {@link OliviaDbClient.recall}. */
export interface RecallResult {
  text: string;
  pack: string;
  tokens: number;
  prefix_hash?: string;
  items: RecallItem[];
}

/** One document stored in agent state (`/v1/state/*`). */
export interface StateItem {
  namespace: string[];
  key: string;
  value: unknown;
  /** The document's counter (`version` before 0.6.0, still given beside it). Absent in the answers of a
   * server older than 0.6.0, which have `version` only. */
  revision?: number;
  /** @deprecated since 0.6.0: use `revision`. */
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

/** One server-sent event delivered by {@link OliviaDbClient.events}. */
export interface WatchEvent {
  id: string;
  data: Json;
}

/** Configuration options for {@link OliviaDbClient}. */
export interface ClientOptions {
  /** The server, or every node of a high-availability pair: a refused connection or a
   *  retryable 503 moves the client to the node the answer names (`oliviadb-primary`), else
   *  to the next one. */
  baseUrl: string | string[];
  /** OAuth access token for this server, or the function that gives it: asked again shortly before
   *  the token's `exp` and after a 401, once for all requests; a refused request is sent once more
   *  with the new token. */
  token?: string | TokenFunction;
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
  /** Trust the certificates of this PEM file; see `ca`. The server's certificate is checked also
   *  with `NODE_TLS_REJECT_UNAUTHORIZED=0` in the environment: give a certificate of your own here. */
  caFile?: string;
}

/** The default of `retryForMs`: longer than a failover takes (5.7 s measured). */
export const RETRY_FOR_MS = 15_000;

/** Base error for RFC 9457 problem responses and client transport failures. */
export class OliviaDbError extends Error {
  /** Standard error name for this error class. */
  override readonly name: string = "OliviaDbError";
  /** HTTP status code, or `0` for client-side transport and protocol errors. */
  readonly status: number;
  /** RFC 9457 problem type URI or short error kind. */
  readonly type: string;
  /** Human-readable explanation of the failure. */
  readonly detail: string;
  /** Whether sending the same request again is safe according to the server or transport. */
  readonly retryable: boolean;
  /** Full parsed RFC 9457 problem object returned by the server or synthesized by the client. */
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
   *  `AuthenticationError` (401),
   *  `InvalidRequestError`, `UnavailableError`, `OutcomeUnknownError`; else this class. */
  static of(status: number, problem: Json, options?: { cause?: unknown }): OliviaDbError {
    if (
      problem.type === "outcome-unknown" ||
      (typeof problem.type === "string" && problem.type.endsWith("/outcome-unknown")) ||
      status === 504
    ) {
      // Even when the server marks 504 retryable (REMEMBER with step_id), the write may have
      // committed: it stays OutcomeUnknownError with retryable=true (#1230).
      return new OutcomeUnknownError(status, problem, options);
    }
    const kind = typeof problem.type === "string" ? problem.type.slice(problem.type.lastIndexOf("/") + 1) : "";
    const reason = problem.reason;
    switch (status) {
      case 404:
        return new NotFoundError(status, problem, options);
      case 409:
        if (kind === "idempotency-conflict") return new IdempotencyConflictError(status, problem, options);
        if (reason === "exists") return new DuplicateKeyError(status, problem, options);
        if (reason === "unique-index") return new UniqueViolationError(status, problem, options);
        if (reason === "referenced") return new ReferencedError(status, problem, options);
        return new ConflictError(status, problem, options);
      case 412:
        if (kind === "condition-failed") return new ConditionFailedError(status, problem, options);
        if (kind === "not-yet-visible") return new NotYetVisibleError(status, problem, options);
        if (reason === "changed") return new StaleRecordError(status, problem, options);
        return new PreconditionFailedError(status, problem, options);
      case 401:
        return new AuthenticationError(status, problem, options);
      case 403:
        return new ForbiddenError(status, problem, options);
      case 410:
        if (reason === "position-expired") return new PositionExpired(status, problem, options);
        return new GoneError(status, problem, options);
      case 413:
        return new TooLargeError(status, problem, options);
      case 400:
      case 422:
        return new InvalidRequestError(status, problem, options);
      case 429:
        return new RateLimitedError(status, problem, options);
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
  /** The node the problem is about (a missing node, a node that exists, the node a condition or version guard refused). */
  get path(): string | undefined {
    return this.text("path");
  }
  /** The name the caller gave the condition that failed (`ConditionFailedError`). */
  get conditionName(): string | undefined {
    return this.text("condition_name");
  }
  /** `where` or `after`: which condition list of the operation failed. */
  get phase(): string | undefined {
    return this.text("phase");
  }
}

/**
 * 404: no such node, index entry or route.
 *
 * @example
 * ```ts
 * import { OliviaDbClient, NotFoundError, ConflictError, OutcomeUnknownError } from "@olivia-db/client";
 *
 * async function readOrHandle(client: OliviaDbClient): Promise<void> {
 *   try {
 *     await client.stateGet(["demo"], "missing");
 *   } catch (err) {
 *     if (err instanceof NotFoundError) console.log("missing", err.status);
 *     else if (err instanceof ConflictError) console.log("conflicts", err.conflicts.length);
 *     else if (err instanceof OutcomeUnknownError) console.log("check txn", err.txnId);
 *     else throw err;
 *   }
 * }
 * ```
 */
export class NotFoundError extends OliviaDbError {
  /** Standard error name (`"NotFoundError"`). */
  override readonly name: string = "NotFoundError";
}
/** 409: the node exists already, a unique index holds the key, a reference blocks the delete. */
export class ConflictError extends OliviaDbError {
  /** Standard error name (`"ConflictError"`). */
  override readonly name: string = "ConflictError";
  /** Every `exists` and `unique-index` conflict of the refused transaction, in the order of its
   *  operations, at most 32; empty when the server does not send them (capability
   *  `errors.conflicts`). `index` and `existing` are those of the first. */
  get conflicts(): Conflict[] {
    const v: unknown = this.problem.conflicts;
    return Array.isArray(v) ? (v as Conflict[]) : [];
  }
  /** On a version conflict of a state write: the revision the write named. */
  get expectedRevision(): number | undefined {
    return revisionMember(this.problem.expected_revision);
  }
  /** On a version conflict of a state write: the revision the document has. */
  get actualRevision(): number | undefined {
    return revisionMember(this.problem.actual_revision);
  }
}
/** A revision of a problem document (a decimal string there) as the number `revision` is. */
function revisionMember(v: unknown): number | undefined {
  const n = typeof v === "string" && /^[0-9]+$/.test(v) ? Number(v) : undefined;
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
}
/** One conflict of a refused transaction (spec `native-protocol.md` 4.11). */
export interface Conflict {
  /** The place of the operation in the transaction. */
  readonly op_index: number;
  readonly reason: "exists" | "unique-index";
  /** The node the operation writes. */
  readonly path: string;
  /** The node that holds the key. */
  readonly existing: string;
  /** The unique index, for `unique-index`. */
  readonly index?: string;
}
/** 409 `exists`: the node to insert is already there (`existing`). */
export class DuplicateKeyError extends ConflictError {
  /** Standard error name (`"DuplicateKeyError"`). */
  override readonly name: string = "DuplicateKeyError";
}
/** 409 `unique-index`: another node holds the key of a unique index (`index`, `existing`). */
export class UniqueViolationError extends ConflictError {
  /** Standard error name (`"UniqueViolationError"`). */
  override readonly name: string = "UniqueViolationError";
}
/** 409 `referenced`: a `restrict` rule keeps the node (`target`, `field`). */
export class ReferencedError extends ConflictError {
  /** Standard error name (`"ReferencedError"`). */
  override readonly name: string = "ReferencedError";
}
/** 409 `idempotency-conflict`: the idempotency key was used for another request. */
export class IdempotencyConflictError extends ConflictError {
  /** Standard error name (`"IdempotencyConflictError"`). */
  override readonly name: string = "IdempotencyConflictError";
}
/** 412: the node changed since the version the write named (`expected_version`). */
export class PreconditionFailedError extends OliviaDbError {
  /** Standard error name (`"PreconditionFailedError"`). */
  override readonly name: string = "PreconditionFailedError";
}
/** 412 `condition-failed`: a `where` or `after` condition did not hold (`conditionName`, `phase`, `path`). */
export class ConditionFailedError extends PreconditionFailedError {
  /** Standard error name (`"ConditionFailedError"`). */
  override readonly name: string = "ConditionFailedError";
  /** The condition of the request that did not hold, set by the version 2 handle. */
  failedCondition?: { readonly name?: string; readonly cond: unknown };
  /** Whether `c` is the condition of the version 2 write that did not hold: matched by what it says, so the
   *  application keeps a condition as a value and writes no name (OliviaDB/oliviadb#321). */
  failed(c: { readonly name?: string; readonly cond: unknown }): boolean {
    const f = this.failedCondition;
    return f !== undefined && canonical({ name: f.name, cond: f.cond }) === canonical({ name: c.name, cond: c.cond });
  }
}
/** JSON with the members of every object in order, to compare two values. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : typeof x === "bigint"
        ? x.toString()
        : x,
  );
}
/** 412 `changed`: the node changed since the version the request guarded (`path`). */
export class StaleRecordError extends PreconditionFailedError {
  /** Standard error name (`"StaleRecordError"`). */
  override readonly name: string = "StaleRecordError";
}
/** 412 `not-yet-visible`: a version or time this transaction cannot read yet. */
export class NotYetVisibleError extends PreconditionFailedError {
  /** Standard error name (`"NotYetVisibleError"`). */
  override readonly name: string = "NotYetVisibleError";
}
/** 410: the version asked for is older than the versions kept. */
export class GoneError extends OliviaDbError {
  /** Standard error name (`"GoneError"`). */
  override readonly name: string = "GoneError";
}
/** 410 `position-expired`: the changes after a stream's position are no longer kept (spec
 *  sdk-dsl.md 8). Read the data again and open a new stream; it is never retried. */
export class PositionExpired extends GoneError {
  /** Standard error name (`"PositionExpired"`). */
  override readonly name: string = "PositionExpired";
  /** The position that was refused. */
  get position(): string | undefined {
    const v = this.problem.position;
    return typeof v === "string" ? v : undefined;
  }
  /** The oldest position the server accepts; undefined from a server older than 0.7. */
  get oldestPosition(): string | undefined {
    const v = this.problem.oldest_position;
    return typeof v === "string" ? v : undefined;
  }
}
/** 413: the request is over a limit of the server (`limit`): split it. */
export class TooLargeError extends OliviaDbError {
  /** Standard error name (`"TooLargeError"`). */
  override readonly name: string = "TooLargeError";
}
/** 401: the credential does not authenticate. Sending it again fails again. */
export class AuthenticationError extends OliviaDbError {
  /** Standard error name (`"AuthenticationError"`). */
  override readonly name: string = "AuthenticationError";
}
/** 403: no grant covers the request. */
export class ForbiddenError extends OliviaDbError {
  /** Standard error name (`"ForbiddenError"`). */
  override readonly name: string = "ForbiddenError";
}
/** 400 or 422: the request is not valid. */
export class InvalidRequestError extends OliviaDbError {
  /** Standard error name (`"InvalidRequestError"`). */
  override readonly name: string = "InvalidRequestError";
}
/** The server is older than the call needs; nothing was written. */
export class NotSupportedError extends InvalidRequestError {
  /** Standard error name (`"NotSupportedError"`). */
  override readonly name: string = "NotSupportedError";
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
  /** Standard error name (`"UnavailableError"`). */
  override readonly name: string = "UnavailableError";
}
/** This client or connection is closed: no later request on it can succeed, so `retryable` is
 *  false. The request was not done. Connect again, or use `ReconnectingNativeClient`, which does
 *  that itself. */
export class ConnectionClosedError extends UnavailableError {
  /** Standard error name (`"ConnectionClosedError"`). */
  override readonly name: string = "ConnectionClosedError";
}
/** 429: too many requests; not applied. */
export class RateLimitedError extends UnavailableError {
  /** Standard error name (`"RateLimitedError"`). */
  override readonly name: string = "RateLimitedError";
}
/** 504, or a write that was sent and whose answer did not come (timeout, connection lost): it may
 *  or may not have been applied. Read before sending it again. */
export class OutcomeUnknownError extends OliviaDbError {
  /** Standard error name (`"OutcomeUnknownError"`). */
  override readonly name: string = "OutcomeUnknownError";
  /** The write's transaction handle (capability `txn.id`): `outcome(txnId)` says what became of it. */
  get txnId(): string | undefined {
    const v = this.problem.txn_id;
    return typeof v === "string" ? v : undefined;
  }
  /** The version the write is in on the node that answered, when the server said. */
  get version(): bigint | undefined {
    const v = this.problem.version;
    return typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : typeof v === "number" ? BigInt(v) : undefined;
  }
}

/** The longest a write waits for the capabilities, and how long no answer is remembered. */
const CAPS_TIMEOUT_MS = 2000;
const CAPS_RETRY_AFTER_MS = 30_000;

/** The transaction handle of one call: the caller's, or one made when a node first takes it. */
class CallHandle {
  value: string | undefined;
  readonly given: boolean;
  /** Whether the last attempt carried it. */
  sent = false;

  /** The path of a write of one node, whose handle is a header. */
  private readonly node: string | undefined;

  constructor(value: string | undefined, node: string | undefined) {
    this.node = node;
    this.value = value;
    this.given = value !== undefined;
  }

  attach(body: object | undefined, extra: Record<string, string> | undefined) {
    const b = (body ?? {}) as { ops?: unknown };
    this.value ??= newTxnId(...(this.node === undefined ? opPaths(b) : [this.node]));
    return this.node === undefined
      ? { body: this.given ? body : { ...b, txn_id: this.value }, extra }
      : { body, extra: { ...extra, [TXN_ID_HEADER]: this.value } };
  }
}

/** A path a URL does not carry as written is not sent over HTTP, because the request would reach
 *  another node than the one named: `fetch` and `new URL()` resolve the levels `.` and `..` (also
 *  as `%2E`), read a backslash as `/`, drop tabs and line breaks, cut spaces and control characters
 *  at the end, and end the path at `#`. A key with such a character is percent-encoded, as the typed
 *  calls do; the keys `.` and `..` have no URL form. */
function refuseRewritten(path: string): void {
  const route = path.split("?")[0];
  if (
    /[#\t\r\n]/.test(path) ||
    path.charCodeAt(path.length - 1) <= 0x20 ||
    route.includes("\\") ||
    route.split("/").some((level) => /^(\.|%2e){1,2}$/i.test(level))
  )
    throw new RangeError(
      `${pathTemplate(path)}: a level "." or "..", a backslash, "#", a tab, a line break or a space at the end ` +
        "cannot be sent in a URL; percent-encode it, or write a key . or .. with the native protocol or in db.txn",
    );
}

/** The handle a request takes: the caller's (also for a lookup), a fresh one for a write without an
 *  idempotency key, else none. */
function handleOf(
  method: string,
  path: string,
  body: object | undefined,
  extra: Record<string, string> | undefined,
): CallHandle | undefined {
  const write = isWrite(method, path);
  const node = write && !path.startsWith("/v1/txn") ? path.split("?")[0].slice("/v1/aggregates/".length) : undefined;
  const b = (body ?? {}) as { txn_id?: string; lookup?: boolean; idempotency_key?: string };
  const given = node === undefined ? b.txn_id : extra?.[TXN_ID_HEADER];
  if (given !== undefined) return new CallHandle(given, node);
  const keyed = b.idempotency_key !== undefined || extra?.["idempotency-key"] !== undefined;
  return !write || keyed || b.lookup ? undefined : new CallHandle(undefined, node);
}

/** A stream whose connection dropped: the client's own error, to open again from the last id. */
function dropped(e: unknown, signal: AbortSignal | undefined): unknown {
  return signal?.aborted ? e : transportError("unavailable", `the stream's connection dropped: ${failureText(e)}`, e);
}

/** Whether a request of the HTTP API writes nodes: `POST /v1/txn` or a write of one node. */
function isWrite(method: string, path: string): boolean {
  const p = path.split("?")[0];
  if (method === "POST" && p === "/v1/txn") return true;
  return ["POST", "PUT", "PATCH", "DELETE"].includes(method) && p.startsWith("/v1/aggregates/");
}

/** The answer of `outcome(txnId)`. */
export interface Outcome {
  readonly txn_id: string;
  readonly state: "committed" | "refused" | "never";
  readonly results?: Json[];
  readonly version?: string;
  readonly replayed?: boolean;
  readonly results_omitted?: boolean;
  /** `refused`: the problem the write got, or would have got. */
  readonly problem?: Json;
}

/** @internal */
export function noTxnIds(): OliviaDbError {
  return new NotSupportedError(422, {
    type: "not-supported",
    detail: "the server has no transaction handles (capability txn.id)",
  });
}

/** The JSON of a 2xx answer. A write whose answer cannot be read has an unknown outcome.
 *  @internal */
export function answerOf(method: string, path: string, text: string, parse: (t: string) => unknown): unknown {
  if (!text) return {};
  try {
    return parse(text);
  } catch (cause) {
    if (isRead(method, path)) throw cause;
    const why = `${method} ${pathTemplate(path)}: the answer cannot be read`;
    throw transportError(
      "outcome-unknown",
      `${why}; the request may have been applied: read before you write again`,
      cause,
    );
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
          retryable: !isFinalFailure(cause),
        },
        { cause },
      )
    : new OutcomeUnknownError(504, { type: "outcome-unknown", detail, retryable: false }, { cause });
}

/** A failure of the connection that the same request would meet again (spec `transport-errors.md`):
 *  a certificate, or a peer that does not speak TLS (or does, to a plain connection).
 *  @internal */
export function isFinalFailure(err: unknown): boolean {
  const code = errorCode(err);
  return (
    isTlsFailure(err) ||
    (typeof code === "string" && (code.startsWith("ERR_SSL_") || code === "EPROTO" || code === "OLIVIADB_TLS_ALERT"))
  );
}

const BEFORE_TLS = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"];

/** Whether a connection ended during its TLS handshake, as Node says it. */
function inHandshake(err: unknown): boolean {
  for (let e = err as { message?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e)
    if ((e as { inHandshake?: boolean }).inHandshake || /before secure TLS connection/.test(String(e.message)))
      return true;
  return false;
}

/** The text of a transport failure for an error message: what happened and its code, without the
 *  address (the caller names it once). An `AggregateError` (every address of a name refused) has
 *  no message of its own.
 *  @internal */
export function failureText(err: unknown): string {
  type E = { message?: string; code?: string; cause?: unknown; errors?: unknown[]; name?: string };
  let e = err as E;
  while (e?.cause && typeof e.cause === "object") e = e.cause;
  if (e?.errors?.length) e = e.errors[0] as E;
  const code = typeof e?.code === "string" ? e.code : undefined;
  if (code === "ECONNREFUSED") return "connection refused (ECONNREFUSED)";
  if (e?.name === "TimeoutError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT")
    return `timed out${code ? ` (${code})` : ""}`;
  // OpenSSL's own text is a dump of its source; what it means is that the peer's bytes are no TLS.
  if (code === "EPROTO" || code?.startsWith("ERR_SSL_"))
    return `TLS handshake: the peer's answer is not TLS; does the port speak TLS? (${code})`;
  const message = e?.message || code || e?.name || "no reason given";
  const step = inHandshake(err) ? "TLS handshake: " : "";
  return `${step}${message}${code && !message.includes(code) ? ` (${code})` : ""}`;
}

/** `host:port` of a base URL, for the text of an error. */
function address(base: string): string {
  try {
    const u = new URL(base);
    return `${u.hostname}:${u.port || (u.protocol === "https:" ? 443 : 80)}`;
  } catch {
    return base;
  }
}

/** Whether a failure of `fetch` came before the request was sent: nothing was applied. */
function notSent(err: unknown): boolean {
  const code = errorCode(err);
  return (
    (typeof code === "string" && [...BEFORE_TLS, "UND_ERR_CONNECT_TIMEOUT"].includes(code)) ||
    inHandshake(err) ||
    isFinalFailure(err)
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

/** The problem of a redirect: the client does not follow one, so the server did not answer. */
function redirected(status: number, location: string | null): Json {
  const to = location ? `to ${location}` : "without a Location";
  const detail = `HTTP ${status}: a redirect ${to} is not followed; give the client the server's own address`;
  return { type: "about:blank", title: "redirect", status, detail, retryable: false };
}

const certificateChecksOff = (): boolean =>
  typeof process !== "undefined" && process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0";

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
            // Set here, so that NODE_TLS_REJECT_UNAUTHORIZED=0 does not turn the check off.
            rejectUnauthorized: true,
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
        // Whether a new TLS connection is still in its handshake: an error then sent nothing.
        let shaking = false;
        req.once("socket", (s) => {
          if (url.protocol !== "https:" || !s.connecting) return;
          s.once("connect", () => (shaking = true));
          s.once("secureConnect", () => (shaking = false));
        });
        req.on("error", (e: NodeJS.ErrnoException) => {
          if (shaking) Object.assign(e, { inHandshake: true });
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

/** One hook, or several, notified on each retry before waiting. */
export type RetryHook = ((e: RetryEvent) => void) | readonly ((e: RetryEvent) => void)[];
/** One hook, or several, notified on each native reconnect attempt. */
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

/**
 * HTTP/HTTPS client for OliviaDB's network API (agent memory, agent state, and layer-1 reads/writes).
 *
 * @example
 * ```ts
 * import { OliviaDbClient } from "@olivia-db/client";
 * const client = new OliviaDbClient({
 *   baseUrl: "https://localhost:8443",
 *   apiKey: "dev-key",
 *   timeoutMs: 10_000,
 *   retries: 2,
 * });
 * await client.statePut({ namespace: ["demo"], key: "k1", value: { n: 1 } });
 * const item = await client.stateGet(["demo"], "k1");
 * console.log(item?.value);
 * client.close();
 * ```
 */
export class OliviaDbClient {
  private readonly bases: string[];
  private cur = 0;
  /** The credential; private fields, so that printing or serializing the client never shows it.
   *  `#auth` is the header of a fixed one, `#tokens` the source of one that changes. */
  readonly #auth: string | undefined;
  readonly #tokens: TokenSource | undefined;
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
  /** Whether each node has `txn.id`: the answer (`undefined`: none came), being asked or had, and
   *  until when it holds. */
  private readonly caps = new Map<string, { has: Promise<boolean | undefined>; until: number }>();
  /** A `fetch` the caller gave keeps its own connections: the client sends nothing extra through it. */
  private readonly ownFetch: boolean;

  constructor(o: ClientOptions) {
    if ((o.token === undefined) === (o.apiKey === undefined)) throw new Error("give either token or apiKey");
    this.bases = (Array.isArray(o.baseUrl) ? o.baseUrl : [o.baseUrl]).map((u) => trimEndChar(u, "/"));
    if (this.bases.length === 0) throw new Error("no base URL");
    for (const b of this.bases) {
      const u = URL.canParse(b) ? new URL(b) : undefined;
      if (u?.protocol === "http:") warnClearText(u.hostname);
    }
    if (typeof o.token === "function") this.#tokens = new TokenSource(o.token);
    else this.#auth = o.token !== undefined ? `Bearer ${o.token}` : `Token ${o.apiKey}`;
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
          const strict = httpsFetch();
          const runtime = fetch;
          this.fLarge = strict;
          // The runtime's `fetch` obeys NODE_TLS_REJECT_UNAUTHORIZED=0: with it set, every request
          // goes through `node:https`, which checks the certificate.
          this.f = (input, init) => (certificateChecksOff() ? strict : runtime)(input, init);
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

  /** The `Authorization` header of the next request. */
  private async auth(): Promise<string> {
    return this.#auth ?? `Bearer ${await this.#tokens!.get()}`;
  }

  /** After a 401 to a request that carried `refused`: the header with another token, if the function
   *  gives one now. */
  private async renewed(refused: string): Promise<string | undefined> {
    if (!this.#tokens) return undefined;
    this.#tokens.rejected(refused.slice("Bearer ".length));
    const now = await this.auth();
    return now === refused ? undefined : now;
  }

  private headers(auth: string, extra?: Record<string, string>, tp?: string): Record<string, string> {
    const h: Record<string, string> = { authorization: auth, accept: "application/json", ...extra };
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
    const txn = handleOf(method, path, body, extra);
    try {
      return await this.reportedSend(method, path, body, extra, resend, o, txn);
    } catch (e) {
      if (txn?.sent && e instanceof OutcomeUnknownError) e.problem.txn_id ??= txn.value;
      throw e;
    }
  }

  /** Whether the node at `base` has `txn.id` (`GET /v1/capabilities`, spec 4.15), `undefined` when it
   *  could not be learnt. One request for all the writes that run at once, a short one, never an
   *  error: the answer is kept until a request to the node fails on the way; a request without one,
   *  30 s. */
  private nodeTxnIds(base: string): Promise<boolean | undefined> {
    const known = this.caps.get(base);
    if (known && performance.now() < known.until) return known.has;
    const asked = { has: Promise.resolve<boolean | undefined>(undefined), until: Infinity };
    this.caps.set(base, asked);
    asked.has = this.askTxnIds(base).then((has) => {
      if (has === undefined) asked.until = performance.now() + CAPS_RETRY_AFTER_MS;
      return has;
    });
    return asked.has;
  }

  private async askTxnIds(base: string): Promise<boolean | undefined> {
    const limit = this.timeoutMs > 0 ? Math.min(CAPS_TIMEOUT_MS, this.timeoutMs) : CAPS_TIMEOUT_MS;
    try {
      const signal = AbortSignal.timeout(limit);
      let auth = await this.auth();
      const ask = (): Promise<Response> =>
        this.f(`${base}/v1/capabilities`, { method: "GET", headers: this.headers(auth), signal, redirect: "manual" });
      let r = await ask();
      let text = await r.text();
      if (r.status === 401) {
        const other = await this.renewed(auth);
        if (other !== undefined) {
          auth = other;
          r = await ask();
          text = await r.text();
        }
        // A 401 says nothing about the node: not remembered.
        if (r.status === 401 && this.#tokens) return undefined;
      }
      if (r.status === 200) {
        const features = (JSON.parse(text) as Json).features;
        return Array.isArray(features) && features.includes(TXN_ID_CAPABILITY);
      }
      return r.status >= 400 && r.status < 500 && r.status !== 429 ? false : undefined;
    } catch {
      return undefined;
    }
  }

  /** What became of the write with this handle (spec `native-protocol.md` 4.15). `never` closes the
   *  handle: a first request still on its way is then refused. A retryable `ConflictError`
   *  (`in-progress`), a 503 or a 504 is no outcome: ask again. */
  async outcome(txnId: string, o?: RequestOptions): Promise<Outcome> {
    return this.json<Outcome>("POST", "/v1/txn", { lookup: true, txn_id: txnId }, undefined, true, o);
  }

  private async reportedSend(
    method: string,
    path: string,
    body: object | undefined,
    extra: Record<string, string> | undefined,
    resend: boolean,
    o: RequestOptions | undefined,
    txn: CallHandle | undefined,
  ): Promise<{ status: number; text: string }> {
    const tp = traceparentOf(this.traceparent);
    if (!reported(this.onRequest)) return this.sendWith(tp, method, path, body, extra, resend, o, txn);
    const t0 = performance.now();
    let status = 0;
    let error: OliviaDbError | undefined;
    try {
      const r = await this.sendWith(tp, method, path, body, extra, resend, o, txn);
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
    txn?: CallHandle,
    stream?: boolean,
  ): Promise<{ status: number; text: string; response?: Response }> {
    refuseRewritten(path);
    if (this.closed) throw transportError("unavailable", "the client is closed", undefined);
    o?.signal?.throwIfAborted();
    const limit = o?.timeoutMs ?? this.timeoutMs;
    // A fresh timeout for each attempt (the caller's signal spans them all). A stream's limit is
    // for the head of its answer only: it waits for events without one.
    let disarm = (): void => {};
    const attemptSignal = (): AbortSignal | undefined => {
      let timeout: AbortSignal | undefined;
      if (limit > 0 && stream) {
        const c = new AbortController();
        const t = setTimeout(() => c.abort(new DOMException(`timed out after ${limit} ms`, "TimeoutError")), limit);
        disarm = () => clearTimeout(t);
        timeout = c.signal;
      } else if (limit > 0) timeout = AbortSignal.timeout(limit);
      const signals = [...(timeout ? [timeout] : []), ...(o?.signal ? [o.signal] : [])];
      return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    };
    // A write that was sent once and got no answer or 504 outcome-unknown may have been applied
    // (and is sent again under its key): whatever then ends the retries is an unknown outcome,
    // not "not done" (#659, #1230).
    let firstUnknown: string | undefined;
    let renewed = false; // a 401 was followed by another token once
    const unknown = (why: string, cause: unknown): OliviaDbError =>
      transportError(
        "outcome-unknown",
        `${method} ${pathTemplate(path)}: no answer (${why}); the request may have been applied: read before you write again`,
        cause,
      );
    // The nodes whose connection failed in this request, and the failure that the same request would
    // meet again (a certificate): after one, each other node is tried once (spec 2.1).
    const failedAt = new Set<string>();
    let finalFailure: { why: string; err: unknown } | undefined;
    const n = this.bases.length;
    // With several nodes every one gets its turn before the retries run out.
    const budget = this.retries * n;
    const deadline = Date.now() + this.retryForMs;
    for (let attempt = 0; ;) {
      // Failing over takes seconds: a count of attempts alone gave up before it was done.
      const mayRetry = attempt < budget || Date.now() < deadline;
      const base = this.base;
      let sentBody = body;
      let sentExtra = extra;
      if (txn) {
        // Per node: a node without the capability never gets the handle (spec 4.15).
        const has = await this.nodeTxnIds(base);
        txn.sent = has === true;
        if (has) ({ body: sentBody, extra: sentExtra } = txn.attach(body, extra));
        else if (txn.given) {
          if (has === false) throw noTxnIds();
          throw transportError(
            "unavailable",
            `${method} ${pathTemplate(path)}: not sent: the capabilities did not come`,
            undefined,
          );
        }
      }
      let auth: string;
      try {
        auth = await this.auth();
      } catch (e) {
        if (firstUnknown !== undefined) throw unknown(`${firstUnknown}, then no token for the next copy`, e);
        throw e;
      }
      // The caller gave up between two copies: nothing more is sent.
      if (o?.signal?.aborted) {
        if (firstUnknown !== undefined) throw unknown(`${firstUnknown}, then the caller gave up`, o.signal.reason);
        throw o.signal.reason;
      }
      const h = this.headers(auth, sentBody ? { "content-type": "application/json", ...sentExtra } : sentExtra, tp);
      let r: Response;
      let text = "";
      let f = this.f;
      let signal: AbortSignal | undefined;
      try {
        const payload = sentBody
          ? JSON.stringify(clean(sentBody), (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))
          : undefined;
        if (payload !== undefined && payload.length > EXPECT_CONTINUE_CHARS && this.fLarge) f = this.fLarge;
        signal = attemptSignal();
        r = await f(base + path, { method, headers: h, body: payload, signal, redirect: "manual" });
        disarm();
        if (stream && r.ok && r.body) return { status: r.status, text, response: r };
        text = await r.text();
      } catch (err) {
        disarm();
        this.caps.delete(base); // asked again on the next connection
        const sent = !notSent(err);
        const late = signal?.aborted && !o?.signal?.aborted;
        const reason = late ? `timed out: no answer within ${limit} ms` : failureText(err);
        const why = `${address(base)}: ${reason}`;
        // The caller gave up: no retry. A read ends with the caller's own reason; a write that was sent,
        // under an idempotency key too, has an unknown outcome.
        if (o?.signal?.aborted) {
          if (!isRead(method, path) && (sent || firstUnknown !== undefined)) throw unknown(why, err);
          throw o.signal.reason;
        }
        if (sent && !resend) throw unknown(why, err);
        if (sent && !isRead(method, path)) firstUnknown ??= "the first copy got no answer";
        // A node that is down, or a read that got no answer: the next node (only when there is
        // another).
        failedAt.add(base);
        if (isFinalFailure(err)) finalFailure = { why, err };
        if (finalFailure ? failedAt.size >= n : !mayRetry) {
          if (firstUnknown !== undefined)
            throw unknown(firstUnknown === "the first copy got no answer" ? why : `${firstUnknown}, then ${why}`, err);
          const at = finalFailure ?? { why, err };
          throw transportError("unavailable", `${method} ${pathTemplate(path)}: ${at.why}`, at.err);
        }
        attempt++;
        this.next(null);
        // One address is a node like any other: it may stand for a pair, or a server that restarts.
        const waitMs = !finalFailure && attempt % n === 0 ? Math.min(200 * attempt, 1000) : 0;
        this.retrying(
          method,
          path,
          attempt,
          transportError("unavailable", `${method} ${pathTemplate(path)}: ${why}`, err),
          waitMs,
        );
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
      if (r.status >= 300 && r.status < 400) p = redirected(r.status, r.headers.get("location"));
      const e = OliviaDbError.of(r.status, p);
      // A 401 is answered before any work: the same request goes again with a new token.
      if (r.status === 401 && !renewed) {
        let other: string | undefined;
        try {
          other = await this.renewed(auth);
        } catch (failed) {
          if (firstUnknown !== undefined) throw unknown(`${firstUnknown}, then there was no token`, failed);
          throw failed;
        }
        if (other !== undefined) {
          renewed = true;
          this.retrying(method, path, attempt + 1, e, 0);
          continue;
        }
      }
      if (e instanceof OutcomeUnknownError && !isRead(method, path))
        firstUnknown ??= `the first copy answered ${r.status} (${String(e.problem.detail)})`;
      const leave = notServing(r.status, p) ? base : undefined;
      if (e.retryable && mayRetry) {
        attempt++;
        this.next(r.headers.get("oliviadb-primary"));
        // A move to another node is tried at once; the same node after its Retry-After.
        // A 429's Retry-After is whole seconds, at least 1: `retry-after-ms` is the exact wait
        // (OliviaDB/oliviadb#319).
        if (r.status === 429 && !this.warned429) {
          this.warned429 = true;
          console.warn(
            `oliviadb: ${method} ${pathTemplate(path)}: 429 rate-limited by the server (http_limits); waiting before sending again. Set http_limits on the server for a benchmark or an internal service.`,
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
      if (
        firstUnknown !== undefined &&
        !(e instanceof OutcomeUnknownError) &&
        (e instanceof UnavailableError || e instanceof AuthenticationError || e.retryable)
      )
        throw unknown(`${firstUnknown}, then ${String(e.problem.detail)}`, e);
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
    return answerOf(method, path, r.text, JSON.parse) as T;
  }

  /**
   * Any route of the network API: `path` from `/v1`, with its query, already encoded. The
   * answer's JSON; a failure throws OliviaDbError after the client's retries and failover.
   * The typed models and queries (`@olivia-db/client/dsl`) send their requests through it.
   */
  request<T = Json>(method: string, path: string, body?: object, o?: RequestOptions): Promise<T> {
    return this.json<T>(method, path, body, undefined, undefined, o);
  }

  /** `request` that gives the answer's text, for a caller that parses it itself (the model keeps
   *  64-bit numbers); `headers` and `resend` as of a write under an idempotency key. */
  async requestText(
    method: string,
    path: string,
    body?: object,
    headers?: Record<string, string>,
    resend?: boolean,
  ): Promise<string> {
    return (await this.send(method, path, body, headers, resend)).text;
  }

  /** A write under an idempotency key (header `Idempotency-Key`, spec `schema.md` 6.4). */
  requestKeyed<T = Json>(method: string, path: string, body: object, key: string, o?: RequestOptions): Promise<T> {
    // Safe to send again: the server replays the stored result when the first copy committed.
    return this.json<T>(method, path, body, { "idempotency-key": key }, true, o);
  }

  /** A write under a transaction handle the caller made (header `OliviaDB-Txn-Id`). */
  requestHandled<T = Json>(method: string, path: string, body: object, txnId: string, o?: RequestOptions): Promise<T> {
    return this.json<T>(method, path, body, { [TXN_ID_HEADER]: txnId }, undefined, o);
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

  /**
   * Write an episode and optional structured facts (`POST /v1/memory/remember`).
   * Idempotent per `step_id`; throws {@link InvalidRequestError} if `step_id` is missing.
   *
   * @example
   * ```ts
   * import { OliviaDbClient } from "@olivia-db/client";
   * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
   * await client.remember({ thread: "chat-1", text: "User prefers dark mode", step_id: "s1" });
   * const ctx = await client.recall({ query: "theme preference", thread: "chat-1", budget: 200 });
   * console.log(ctx.text);
   * ```
   */
  remember(a: RememberArgs): Promise<Json> {
    // Idempotent per step id: sent again after a lost answer, the server replays the first call's
    // result. Without a step id it would write twice, so it is not.
    const step = typeof a.step_id === "string" && a.step_id !== "";
    return this.json("POST", "/v1/memory/remember", a, step ? { "idempotency-key": a.step_id } : undefined, step);
  }
  /** Recall ranked memory context for `a.query` within `a.budget` tokens (`POST /v1/memory/recall`). */
  recall(a: RecallArgs): Promise<RecallResult> {
    return this.json("POST", "/v1/memory/recall", a);
  }
  /** Expand one item reference from a previous {@link recall} pack (`POST /v1/memory/expand`). */
  expand(pack: string, ref: string): Promise<Json> {
    return this.json("POST", "/v1/memory/expand", { pack, ref });
  }
  /** Record which recalled references were used and the call outcome (`POST /v1/memory/feedback`). */
  feedback(a: {
    pack: string;
    used_refs?: string[];
    answer?: string;
    outcome?: "success" | "failure" | "unknown";
  }): Promise<Json> {
    return this.json("POST", "/v1/memory/feedback", a);
  }
  /**
   * Assert a fact `(entity, attr, value)` in agent memory (`POST /v1/memory/facts`).
   * Throws {@link PreconditionFailedError} (412) if `expected_version` does not match.
   */
  assertFact(a: {
    entity: string;
    attr: string;
    value: string;
    evidence?: string;
    expected_version?: U64;
  }): Promise<Json> {
    return this.json("POST", "/v1/memory/facts", a);
  }
  /** Retract a previously asserted fact by id (`POST /v1/memory/facts/retract`). */
  retract(fact_id: U64, reason?: string): Promise<Json> {
    return this.json("POST", "/v1/memory/facts/retract", { fact_id, reason });
  }
  /** Consolidate older episodes into digests (`POST /v1/memory/consolidate`). */
  consolidate(cool_after_days?: number): Promise<Json> {
    return this.json("POST", "/v1/memory/consolidate", { cool_after_days });
  }
  /** Export every episode and fact stored for `entity` (`POST /v1/admin/subjects/export`, admin scope). */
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

  /** Evaluate a path-language expression (`GET /v1/path`). */
  path(p: string): Promise<Json> {
    return this.json("GET", `/v1/path?p=${encodeURIComponent(p)}`);
  }
  /** Return the server's data catalog (`GET /v1/data/catalog`) of collections and readable node types. */
  catalog(): Promise<Json> {
    return this.json("GET", "/v1/data/catalog");
  }
  /** Recall ranked snippets from layer-1 data within `budget` tokens (default `1000`, `POST /v1/data/recall`). */
  dataRecall(query: string, budget = 1000, collection?: string): Promise<Json> {
    return this.json("POST", "/v1/data/recall", { query, budget, collection });
  }

  // ---- agent state (namespaced documents) ----
  /**
   * Write one agent-state document (`POST /v1/state/put`).
   * Throws `TypeError` if both `expected_revision` and deprecated `expected_version` are given,
   * and {@link ConflictError} (409) when the revision guard does not match.
   */
  async statePut(a: {
    namespace: string[];
    key: string;
    value: unknown;
    ttl_ms?: number;
    /** Only if the document is at this revision (0: only if absent). */
    expected_revision?: number;
    /** @deprecated since 0.6.0: use `expected_revision`; giving both is an error. */
    expected_version?: number;
    index?: string[] | false;
    vector?: number[];
    visibility?: "private" | "tenant";
  }): Promise<{
    revision: number;
    /** @deprecated since 0.6.0: use `revision`. */
    version: number;
  }> {
    const { expected_version, expected_revision, ...rest } = a;
    if (expected_version !== undefined && expected_revision !== undefined)
      throw new TypeError("statePut: give expected_revision or its deprecated alias expected_version, not both");
    return this.json(
      "POST",
      "/v1/state/put",
      // The wire name every server release reads: an old one ignores the newer name.
      { ...rest, expected_version: expected_revision ?? expected_version },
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
  /** Append a document under a fresh increasing key in `a.namespace` (`POST /v1/state/append`). */
  stateAppend(a: { namespace: string[]; value: unknown; ttl_ms?: number }): Promise<{ key: string; version: number }> {
    return this.json("POST", "/v1/state/append", a);
  }
  /** Read one agent-state document at `(namespace, key)`, returning `null` on 404. */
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
  /**
   * Delete one document (`key`), or with `prefix` every document under the namespace path; returns how
   * many were deleted. `visibility` says which of your two documents of one key to delete; without it
   * the private one goes first. A server before 0.7.1 refuses it with a 422 and deletes nothing.
   */
  async stateDelete(
    namespace: string[],
    key?: string,
    prefix = false,
    visibility?: "private" | "tenant",
  ): Promise<number> {
    const body = { namespace, key, prefix: prefix || undefined, visibility };
    return (await this.json<{ deleted: number }>("POST", "/v1/state/delete", body)).deleted;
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
  /**
   * One page of a namespace's documents; `after` is the previous page's `next` (or a key).
   *
   * @example
   * ```ts
   * import { OliviaDbClient } from "@olivia-db/client";
   *
   * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
   * const items = await client.stateList(["demo"], { limit: 50, reverse: true });
   * for await (const item of client.iterStateList(["demo"])) {
   *   console.log(item.key, item.revision);
   * }
   * client.close();
   * ```
   */
  async stateList(
    namespace: string[],
    o: { after?: string; limit?: number; reverse?: boolean } = {},
  ): Promise<StateItem[]> {
    return (await this.stateListPage(namespace, o)).items;
  }
  /** One page of documents in `namespace` together with its `next` cursor (`null` on the last page). */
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
  /** One page of namespaces matching optional `prefix`, `suffix`, and `max_depth` filters. */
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
  /** One page of namespaces together with its `next` cursor (`POST /v1/state/namespaces`). */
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
  /** Search documents under `namespace_prefix` by text, vector, or metadata filter; returns one page of items. */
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
  /** Search documents under `namespace_prefix` and return items together with the `next` cursor (`POST /v1/state/search`). */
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

  /** Create a watch on memory entities or layer-1 paths (`POST /v1/watches`); returns the watch id. */
  async watch(w: { entities?: string[]; paths?: string[] }): Promise<string> {
    return (await this.json<{ id: string }>("POST", "/v1/watches", w)).id;
  }
  /** Poll pending events of watch `id` (`GET /v1/watches/{id}`). */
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
   *  position); stop with `close()`, the signal, or by leaving a `for await`. A change stream never
   *  ends by itself: a connection that is lost, or closed by anything else, throws a retryable
   *  `UnavailableError`; open the stream again after the last position.
   *
   * @example
   * ```ts
   * import { OliviaDbClient } from "@olivia-db/client";
   *
   * const client = new OliviaDbClient({ baseUrl: "https://localhost:8443", apiKey: "dev-key" });
   * const stream = await client.changeStream(["Shelf/*"], "now");
   * console.log(stream.start, stream.startConfirmed);
   * for await (const ev of stream.events) {
   *   console.log(ev.id, ev.data);
   *   break;
   * }
   * await stream.close();
   * client.close();
   * ```
   */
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
    const opened = await this.sendWith(
      traceparentOf(this.traceparent),
      "GET",
      `/v1/changes?${q.join("&")}`,
      undefined,
      { accept: "text/event-stream" },
      true,
      { signal: ac.signal },
      undefined,
      true,
    );
    const r = opened.response!;
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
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
        pending ??= reader.read().catch((e: unknown) => {
          throw dropped(e, ac.signal);
        });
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
          if (e === null || e === undefined) {
            if (ac.signal.aborted) return;
            // The stream never ends by itself: open it again from the last position (OliviaDB/oliviadb#1167).
            throw dropped(new Error("the answer ended"), ac.signal);
          }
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
    const opened = await this.sendWith(
      traceparentOf(this.traceparent),
      "GET",
      `/v1/watches/${encodeURIComponent(id)}/events`,
      undefined,
      extra,
      true,
      { signal: o.signal },
      undefined,
      true,
    );
    const r = opened.response!;
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read().catch((e: unknown) => {
          throw dropped(e, o.signal);
        });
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

brandErrors({
  OliviaDbError,
  NotFoundError,
  ConflictError,
  DuplicateKeyError,
  UniqueViolationError,
  ReferencedError,
  IdempotencyConflictError,
  PreconditionFailedError,
  ConditionFailedError,
  StaleRecordError,
  NotYetVisibleError,
  GoneError,
  PositionExpired,
  TooLargeError,
  AuthenticationError,
  ForbiddenError,
  InvalidRequestError,
  NotSupportedError,
  UnavailableError,
  ConnectionClosedError,
  RateLimitedError,
  OutcomeUnknownError,
});
