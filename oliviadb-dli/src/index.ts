// SPDX-License-Identifier: Apache-2.0
/**
 * DL/I calls from Node.js on OliviaDB's DL/I library: open a store or connect to a DL/I server,
 * import DBDGEN and PSBGEN source, schedule a program on a PSB and make its calls with I/O areas
 * and segment search arguments, as an IMS program does through its PCBs.
 *
 *     const lib = Library.load();
 *     const sys = await lib.open("store");
 *     await sys.loadLibrary("dli"); // PARTDB.dbd, PARTPSB.psb
 *     const program = await sys.schedule("PARTPSB", Runtime.ASCII_BE);
 *     const io = Buffer.alloc(program.ioSize(1), " ");
 *     const part = new Ssa("PART").qual("PARTNO", "=", Buffer.from("P001")).build();
 *     const status = await program.call(1, "GU", io, [part]);
 *     await program.terminate(); // commit; abort() backs out
 *
 * The library is an N-API addon (`dli.node`, built from the core's `oliviadb-dli-node`), found at
 * `OLIVIADB_DLI_NODE_LIB` or in this package's `native/<os>-<arch>/`. Each scheduled program makes
 * its calls on a worker thread of its own, so a call that waits for a lock or for a server holds
 * neither the event loop nor another program.
 */
import { Buffer } from "node:buffer";
import { setTimeout as sleep } from "node:timers/promises";
import { findAddon, loadAddon, type Blockers, type Coded, type Group } from "./addon.ts";
import {
  AbendError,
  ArgumentError,
  LibraryError,
  libraryError,
  LoadError,
  LockWaitError,
  LostError,
} from "./errors.ts";
import { Thread } from "./thread.ts";
import type { Method } from "./worker.ts";

export {
  AbendError,
  ArgumentError,
  DliError,
  ForbiddenError,
  LibraryError,
  LoadError,
  LockWaitError,
  LostError,
  StoreDamagedError,
} from "./errors.ts";
export { Ssa } from "./ssa.ts";
export { platform } from "./addon.ts";

/** The lowest C ABI version this package works with (14: client mode). */
export const MIN_ABI_VERSION = 14;

/** How the program's storage represents characters and binary numbers. */
export const Runtime = {
  /** EBCDIC (code page 037), big-endian binary. */
  EBCDIC: 0,
  /** ASCII, big-endian binary. */
  ASCII_BE: 1,
  /** ASCII, little-endian binary. */
  ASCII_LE: 2,
} as const;
/** Numeric runtime encoding identifier corresponding to {@link Runtime}. */
export type Runtime = (typeof Runtime)[keyof typeof Runtime];

/** A DL/I status code: two blanks on success, else two characters (GE, GB, II, ...). */
export type Status = string;

function status(rc: number): Status {
  return rc === 0 ? "  " : String.fromCharCode((rc >> 8) & 0xff, rc & 0xff);
}

function check(r: Coded, what: string): void {
  if (r.rc === 0) return;
  const text = r.error ? `${what}: ${r.error}` : what;
  if (r.rc === -5) throw new LostError(text);
  throw libraryError(text);
}

/** TLS and authentication options for {@link Library.connect}. */
export interface ConnectOptions {
  /** API key or bearer token secret. */
  key?: string;
  /** Path to a file containing the API key or token. */
  keyFile?: string;
  /** Path to a PEM certificate authority bundle to trust. */
  caFile?: string;
  /** Expected TLS server name (SNI / certificate hostname). */
  serverName?: string;
  /** Target store name on the remote DL/I server. */
  store?: string;
}

/**
 * The loaded native DL/I addon (`dli.node`).
 *
 * @example
 * ```ts
 * import { Library, Runtime, Ssa } from "@olivia-db/dli";
 * const lib = Library.load();
 * const sys = await lib.open("store");
 * await sys.loadLibrary("dli");
 * const program = await sys.schedule("PARTPSB", Runtime.ASCII_BE);
 * const io = Buffer.alloc(program.ioSize(1), " ");
 * const status = await program.call(1, "GU", io, [new Ssa("PART").build()]);
 * console.log(status);
 * await program.terminate();
 * await sys.close();
 * ```
 */
export class Library {
  /** Filesystem path of the loaded native addon. */
  readonly path: string;
  readonly #version: number;

  constructor(path: string) {
    this.path = path;
    this.#version = loadAddon(path).abiVersion();
    if (this.#version < MIN_ABI_VERSION) {
      throw new LoadError(`${path} has C ABI version ${this.#version}; this package needs ${MIN_ABI_VERSION} or later`);
    }
  }

  /** From `OLIVIADB_DLI_NODE_LIB`, else the package's copy. */
  static load(): Library {
    return new Library(findAddon());
  }

  /** Return the C ABI version reported by the loaded native DL/I addon. */
  abiVersion(): number {
    return this.#version;
  }

  /** Open (or create) the databases stored in a directory; `sync`: commits are durable on
   *  return. With `OLIVIADB_DLI_SERVER` set the system is bound to that DL/I server instead. */
  async open(directory: string, { sync = true }: { sync?: boolean } = {}): Promise<System> {
    return this.#system("open", directory, sync ? 1 : 0);
  }

  /** A system bound to the DL/I server at `address` (host:port, the native protocol over TLS;
   *  or unix:/path): its programs' calls run in the server. */
  async connect(address: string, options: ConnectOptions = {}): Promise<System> {
    const given = {
      key: options.key,
      key_file: options.keyFile,
      ca_file: options.caFile,
      server_name: options.serverName,
      store: options.store,
    };
    return this.#system("connect", address, JSON.stringify(given));
  }

  async #system(method: Method, ...args: unknown[]): Promise<System> {
    const thread = Thread.take(this.path);
    try {
      const { value } = await thread.run(method, ...args);
      return new System(this.path, thread, value as number);
    } catch (e) {
      thread.release();
      throw e;
    }
  }
}

/** The databases of one store directory (or one DL/I server) with their definitions. */
export class System {
  readonly #file: string;
  readonly #thread: Thread;
  #handle: number | undefined;
  /** The programs not yet ended, by their library id, for `waitingFor`. */
  readonly #programs = new Map<number, Program>();

  /** @internal */
  constructor(file: string, thread: Thread, handle: number) {
    this.#file = file;
    this.#thread = thread;
    this.#handle = handle;
  }

  #h(): number {
    if (this.#handle === undefined) throw new ArgumentError("the system is closed");
    return this.#handle;
  }

  async #coded(method: Method, what: string, ...args: unknown[]): Promise<void> {
    const { value } = await this.#thread.run(method, this.#h(), ...args);
    check(value as Coded, what);
  }

  /** Whether the system is bound to a DL/I server (client mode). */
  async isRemote(): Promise<boolean> {
    return (await this.#thread.run("isRemote", this.#h())).value === 1;
  }

  /** Client mode, after `LostError`: whether the last commit point asked for committed. With
   *  several programs ask `Program.outcome()`: since C ABI 24 this one throws rather than choose
   *  between two programs' commit points. */
  async outcome(): Promise<boolean> {
    const r = (await this.#thread.run("outcome", this.#h())).value as Coded;
    if (r.rc === 1) return true;
    check(r, "outcome");
    return false;
  }

  async #programOutcome(id: number | undefined): Promise<boolean> {
    const reply = id === undefined ? undefined : await this.#thread.run("programOutcome", this.#h(), id);
    const r = reply?.value as Coded | undefined;
    if (r === undefined) throw new LibraryError("Program.outcome() needs C ABI 24");
    if (r.rc === 1) return true;
    check(r, "outcome");
    return false;
  }

  /** Import DBDGEN or PSBGEN source text. */
  async define(source: string): Promise<void> {
    await this.#coded("define", "define", source);
  }

  /** Import every `*.dbd` and `*.psb` file of a directory. */
  async loadLibrary(directory: string): Promise<void> {
    await this.#coded("loadLibrary", "load library", directory);
  }

  /** Keep database `dbd` (and its secondary indexes) in the store at `path`, before its first use. */
  async mapDatabase(dbd: string, path: string): Promise<void> {
    await this.#coded("mapDatabase", "map database", dbd, path);
  }

  /** OliviaDB's own randomizing module, OLVHASH1, for HDAM and PHDAM databases whose DBD names
   *  `module` in RMNAME= ("*": every module not registered by its own name). The library includes
   *  no vendor module: a database whose module is registered neither way is refused when first
   *  used. Not in client mode (the server's randomizers decide there). */
  async registerOlvhash1(module = "*"): Promise<void> {
    await this.#coded("registerOlvhash1", `register OLVHASH1 as ${module}`, module);
  }

  async #records(
    what: string,
    dbd: string,
    records: Iterable<readonly [string, Uint8Array]>,
    runtime: Runtime,
    checkOnly: number,
  ): Promise<number> {
    const all = [...records];
    const segments = all.map((r) => r[0]);
    const images = all.map((r) => r[1]);
    const { value } = await this.#thread.run("replaceRecords", this.#h(), dbd, segments, images, runtime, checkOnly);
    const r = value as Coded;
    if (r.rc < 0) throw libraryError(`${what} ${dbd}: ${r.error}`);
    return r.rc;
  }

  /** Replace the whole content of database `dbd` with `records` ([segment name, segment image], in
   *  hierarchic sequence), as one unit of work: any error leaves the old content. The number of
   *  segments. `runtime` says the character set of the images. Not in client mode. */
  async replaceRecords(
    dbd: string,
    records: Iterable<readonly [string, Uint8Array]>,
    runtime: Runtime = Runtime.ASCII_BE,
  ): Promise<number> {
    return this.#records("replaceRecords", dbd, records, runtime, 0);
  }

  /** Validate what `replaceRecords` would load, writing nothing. */
  async checkRecords(
    dbd: string,
    records: Iterable<readonly [string, Uint8Array]>,
    runtime: Runtime = Runtime.ASCII_BE,
  ): Promise<number> {
    return this.#records("checkRecords", dbd, records, runtime, 1);
  }

  /** The committed segments of database `dbd` in hierarchic sequence, as `replaceRecords` takes
   *  them. Not in client mode. */
  async exportRecords(dbd: string): Promise<[string, Buffer][]> {
    const { value } = await this.#thread.run("exportRecords", this.#h(), dbd);
    return (value as [string, Uint8Array][]).map(([segment, image]) => [segment, Buffer.from(image)]);
  }

  /** The data set of a GSAM or HSAM DD for programs scheduled afterwards; null: a dummy. */
  async setDd(dd: string, dataset: string | null): Promise<void> {
    await this.#coded("setDd", "set DD", dd, dataset);
  }

  /** Schedule a program with PSB `psb`; end it with `terminate` (commit) or `abort` (backout).
   *  `lockWaitMs`: how long a call that needs a lock another program holds is tried again before
   *  `LockWaitError` (0: at once); the event loop runs meanwhile. */
  async schedule(
    psb: string,
    runtime: Runtime,
    { lockWaitMs = 0, owner }: { lockWaitMs?: number; owner?: unknown } = {},
  ): Promise<Program> {
    const thread = Thread.take(this.#file);
    try {
      const { value, masks, id } = await thread.run("schedule", this.#h(), psb, runtime);
      const program = value as number;
      const sizes: number[] = [];
      for (let i = 0; i < masks!.length; i++) {
        sizes.push((await thread.run("ioSize", program, i)).value as number);
      }
      const scheduled = new Program(
        thread,
        program,
        runtime,
        masks!,
        sizes,
        lockWaitMs,
        this.#programs,
        id,
        owner,
        () => this.#programOutcome(id),
      );
      if (id !== undefined) this.#programs.set(id, scheduled);
      return scheduled;
    } catch (e) {
      thread.release();
      throw e;
    }
  }

  /** Close the system; its programs have ended. */
  async close(): Promise<void> {
    if (this.#handle === undefined) return;
    await this.#thread.run("close", this.#handle);
    this.#handle = undefined;
    this.#thread.release();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** A member of `callGroup`: the function code, and the I/O area then the SSAs. */
export type GroupMember = readonly [func: string | Uint8Array, args: readonly Uint8Array[]];

/** A member of `callReads`: the PCB, the function code, and the I/O area then the SSAs. */
export type ReadMember = readonly [pcb: number, func: string | Uint8Array, args: readonly Uint8Array[]];

/** A copy of a PCB mask as the last call left it. Offsets: IMS 15.5 Application Programming,
 *  "Specifying the I/O PCB mask", Table 34 (page 208), and "Specifying the DB PCB mask", Table 35
 *  (page 212). Character fields are in the program's character set. */
export class Pcb {
  /** Raw bytes of the PCB mask copied after the last DL/I call. */
  readonly bytes: Buffer;
  /** `true` when this mask is the I/O PCB rather than a database PCB. */
  readonly isIoPcb: boolean;
  readonly #bigEndian: boolean;

  /** @internal */
  constructor(bytes: Buffer, isIoPcb: boolean, bigEndian: boolean) {
    this.bytes = bytes;
    this.isIoPcb = isIoPcb;
    this.#bigEndian = bigEndian;
  }

  /** Status code, bytes 11-12 of both masks. */
  get status(): Buffer {
    return this.bytes.subarray(10, 12);
  }

  #db(): Buffer {
    if (this.isIoPcb) throw new ArgumentError("the I/O PCB has no database fields");
    return this.bytes;
  }

  #word(at: number): number {
    return this.#bigEndian ? this.#db().readUInt32BE(at) : this.#db().readUInt32LE(at);
  }

  /** DBD name (bytes 1-8 of the DB PCB mask); throws {@link ArgumentError} on an I/O PCB. */
  get dbdName(): Buffer {
    return this.#db().subarray(0, 8);
  }

  /** Segment hierarchy level number (bytes 9-10 of the DB PCB mask); throws {@link ArgumentError} on an I/O PCB. */
  get level(): Buffer {
    return this.#db().subarray(8, 10);
  }

  /** Processing options (`PROCOPT`, bytes 13-16 of the DB PCB mask); throws {@link ArgumentError} on an I/O PCB. */
  get processingOptions(): Buffer {
    return this.#db().subarray(12, 16);
  }

  /** Name of the last retrieved segment (bytes 21-28 of the DB PCB mask); throws {@link ArgumentError} on an I/O PCB. */
  get segmentName(): Buffer {
    return this.#db().subarray(20, 28);
  }

  /** Length in bytes of the current key feedback area (bytes 29-32 of the DB PCB mask). */
  get keyFeedbackLength(): number {
    return this.#word(28);
  }

  /** Number of sensitive segments defined for this PCB (bytes 33-36 of the DB PCB mask). */
  get sensitiveSegments(): number {
    return this.#word(32);
  }

  /** Concatenated key feedback bytes from the root to the current segment (bytes 37+). */
  get keyFeedback(): Buffer {
    return this.#db().subarray(36, 36 + this.keyFeedbackLength);
  }
}

/** A scheduled program: its PCBs, its DL/I calls, its unit of work. Its operations run one at a
 *  time, in the order they are asked for. */
export class Program {
  /** Runtime encoding and byte-order mode configured when this program was scheduled. */
  readonly runtime: Runtime;
  readonly #thread: Thread;
  #handle: number | undefined;
  readonly #masks: Uint8Array[];
  readonly #ioSizes: number[];
  readonly #lockWaitMs: number;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #programs: Map<number, Program>;
  /** What the host gave `schedule` to know this program by. */
  readonly owner: unknown;
  /** The library's number of this program, not reused within the process; undefined with a
   *  library older than C ABI 23. */
  readonly id: number | undefined;
  readonly #outcome: () => Promise<boolean>;

  /** @internal */
  constructor(
    thread: Thread,
    handle: number,
    runtime: Runtime,
    masks: Uint8Array[],
    ioSizes: number[],
    lockWaitMs: number,
    programs: Map<number, Program>,
    id: number | undefined,
    owner: unknown,
    outcome: () => Promise<boolean>,
  ) {
    this.#thread = thread;
    this.#handle = handle;
    this.runtime = runtime;
    this.#masks = masks;
    this.#ioSizes = ioSizes;
    this.#lockWaitMs = lockWaitMs;
    this.#programs = programs;
    this.id = id;
    this.owner = owner;
    this.#outcome = outcome;
  }

  /** Client mode: whether this program's last commit point committed, false also when it asked
   *  for none. Ask after `LostError` from a call, `sync` or `terminate` of this program; it answers
   *  for this program alone, also after the program has ended. Needs C ABI 24. */
  async outcome(): Promise<boolean> {
    return this.#outcome();
  }

  #h(): number {
    if (this.#handle === undefined) throw new ArgumentError("the program has ended");
    return this.#handle;
  }

  #next<T>(f: () => Promise<T>): Promise<T> {
    const r = this.#queue.then(f, f);
    this.#queue = r.catch(() => undefined);
    return r;
  }

  #index(pcb: number): void {
    if (!Number.isInteger(pcb) || pcb < 0 || pcb >= this.#masks.length) {
      throw new ArgumentError(`PCB ${pcb}: the program has ${this.#masks.length} PCBs`);
    }
  }

  /** Who blocks this program's call that threw `LockWaitError`, as of now: the programs that
   *  hold a lock it needs and the programs queued before it, each as its `owner` (else the
   *  `Program`). Empty when nothing blocks it any more (call again) or its last call did not
   *  wait. Throws `LibraryError` with a library older than C ABI 23, and in client mode, where a
   *  call waits in the server. While a call is being tried again (`lockWaitMs`), answers between
   *  two tries. */
  async waitingFor(): Promise<unknown[]> {
    const reply = await this.#thread.run("waitingFor", this.#h());
    const r = reply.value as Blockers | undefined;
    if (r === undefined) throw new LibraryError("this library cannot say who holds a lock: it needs C ABI 23");
    if (r.rc < 0) check(r, "waitingFor");
    // A program that ended since the library answered holds nothing any more.
    return r.ids.flatMap((i) => {
      const holder = this.#programs.get(i);
      return holder === undefined ? [] : [holder.owner ?? holder];
    });
  }

  async #lockWait(): Promise<LockWaitError> {
    const message = "the call waits for a lock another program holds";
    try {
      return new LockWaitError(message, await this.waitingFor());
    } catch (e) {
      return new LockWaitError(message, undefined, (e as Error).message);
    }
  }

  #ended(): void {
    if (this.id !== undefined) this.#programs.delete(this.id);
  }

  /** The I/O PCB (0) and the PSB's PCBs (1..). */
  pcbCount(): number {
    return this.#masks.length;
  }

  /** Bytes of the I/O area the library may read or write for calls on PCB `pcb`. */
  ioSize(pcb: number): number {
    this.#index(pcb);
    return this.#ioSizes[pcb];
  }

  /** A copy of PCB `pcb`'s mask. */
  pcb(pcb: number): Pcb {
    this.#index(pcb);
    return new Pcb(Buffer.from(this.#masks[pcb]), pcb === 0, this.runtime !== Runtime.ASCII_LE);
  }

  /** A database call on PCB `pcb`: function (GU, GN, ISRT, ...; padded to 4), the I/O area
   *  (written in place) and the SSAs. Function codes are ASCII: an EBCDIC program uses
   *  `callBytes`. */
  async call(pcb: number, func: string, io: Uint8Array, ssas: readonly Uint8Array[] = []): Promise<Status> {
    if (this.runtime === Runtime.EBCDIC) {
      throw new ArgumentError("the function code of an EBCDIC program is EBCDIC bytes: use callBytes");
    }
    if (!/^[!-~]{1,4}$/.test(func)) throw new ArgumentError(`function code "${func}": 1 to 4 ASCII characters`);
    return this.callBytes(pcb, Buffer.from(func.padEnd(4), "latin1"), [io, ...ssas]);
  }

  /** A call with the function code as the program's 4 bytes and every argument after the PCB:
   *  database calls the I/O area then the SSAs; system service calls on the I/O PCB (0) their
   *  argument areas. The library writes into the areas it returns data in. */
  async callBytes(pcb: number, func: Uint8Array, args: readonly Uint8Array[]): Promise<Status> {
    this.#index(pcb);
    if (func.length !== 4) throw new ArgumentError("the function code is 4 bytes");
    return this.#next(async () => {
      const until = Date.now() + this.#lockWaitMs;
      for (let delay = 1; ; delay = Math.min(delay * 2, 50)) {
        const reply = await this.#thread.run("call", this.#h(), pcb, func, [...args]);
        const r = reply.value as Coded;
        if (reply.masks) this.#masks[pcb] = reply.masks[0]!;
        if (r.rc === -3) {
          // Nothing was done: the same call again, while the event loop runs.
          if (Date.now() >= until) throw await this.#lockWait();
          await sleep(delay);
          continue;
        }
        if (r.rc === -2) throw new AbendError(r.abend);
        if (r.rc < 0) check(r, "call");
        reply.areas!.forEach((a, i) => args[i].set(a));
        return status(r.rc);
      }
    });
  }

  /** A function code as its 4 bytes: ASCII text padded to 4, or an EBCDIC program's bytes. */
  #func(func: string | Uint8Array): Uint8Array {
    if (typeof func !== "string") {
      if (func.length !== 4) throw new ArgumentError("the function code is 4 bytes");
      return func;
    }
    if (this.runtime === Runtime.EBCDIC) {
      throw new ArgumentError("the function code of an EBCDIC program is EBCDIC bytes");
    }
    if (!/^[!-~]{1,4}$/.test(func)) throw new ArgumentError(`function code "${func}": 1 to 4 ASCII characters`);
    return Buffer.from(func.padEnd(4), "latin1");
  }

  #databasePcb(pcb: number): void {
    this.#index(pcb);
    if (pcb < 1) throw new ArgumentError("a grouped call runs on a database PCB (1..)");
  }

  #memberStatus(rc: number, g: Group): Status {
    if (rc === -2) throw new AbendError(g.abend);
    if (rc === -3) throw new LockWaitError("the call waits for a lock another program holds");
    if (rc === -5) throw new LostError(g.error);
    if (rc < 0) throw libraryError(g.error);
    return status(rc);
  }

  async #grouped(method: "callGroup" | "callReads", areas: Uint8Array[], pcbs: number[], ...args: unknown[]) {
    return this.#next(async () => {
      const reply = await this.#thread.run(method, this.#h(), ...args);
      const g = reply.value as Group;
      if (method === "callGroup") this.#masks[pcbs[0]] = reply.masks![0]!;
      else for (const i of pcbs) this.#masks[i] = reply.masks![i]!;
      if (g.rc < 0) check(g, method);
      reply.areas!.forEach((a, i) => areas[i].set(a));
      return { statuses: g.statuses.map((rc) => this.#memberStatus(rc, g)), committed: g.committed !== 0 };
    });
  }

  #group(pcb: number, members: readonly GroupMember[], sync: boolean) {
    if (members.length < 1 || members.length > 4096) throw new ArgumentError("a group has 1 to 4096 members");
    this.#databasePcb(pcb);
    const given = members.map(([func, args], i): [Uint8Array, Uint8Array[]] => {
      if (args.length < 1 || args.length > 64) {
        throw new ArgumentError(`member ${i}: 1 to 64 argument areas (the I/O area, then the SSAs)`);
      }
      return [this.#func(func), [...args]];
    });
    const areas = given.flatMap((m) => m[1]);
    return this.#grouped("callGroup", areas, [pcb], pcb, given, sync ? 1 : 0);
  }

  /** An ordered group of calls on database PCB `pcb` in one request, through a DL/I server only:
   *  all ISRTs, or REPL or DLET followed by GHU, GHN or GHNP. The calls run until the first
   *  nonblank status; one status for each call that ran. Nothing is committed. A group that was
   *  lost (`LostError`) is never repeated: ask `System.outcome()`. */
  async callGroup(pcb: number, members: readonly GroupMember[]): Promise<Status[]> {
    return (await this.#group(pcb, members, false)).statuses;
  }

  /** `callGroup` of ISRTs, or one REPL or DLET, closed by a commit point in the same request.
   *  `committed` is false when a member stopped the group (nothing was committed then). */
  async callGroupSync(pcb: number, members: readonly GroupMember[]) {
    return this.#group(pcb, members, true);
  }

  /** Independent retrievals (GU, GN or GNP) through distinct database PCBs in one request,
   *  through a DL/I server only: 2 to 64 members, each PCB once. A nonblank status of one stops no
   *  other. Each member's status, with its I/O area and its PCB's mask written. */
  async callReads(members: readonly ReadMember[]): Promise<Status[]> {
    if (members.length < 2 || members.length > 64) throw new ArgumentError("callReads takes 2 to 64 members");
    const given = members.map(([pcb, func, args], i): [number, Uint8Array, Uint8Array[]] => {
      this.#databasePcb(pcb);
      if (args.length > 64) throw new ArgumentError(`member ${i}: at most 64 argument areas`);
      return [pcb, this.#func(func), [...args]];
    });
    const areas = given.flatMap((m) => m[2]);
    const pcbs = given.map((m) => m[0]);
    return (await this.#grouped("callReads", areas, pcbs, given)).statuses;
  }

  /** The layout (JSON of spec schema.md 4.1, with its `source`) of the I/O area of this program's
   *  next call through database PCB `pcb`; `variant` the REDEFINES variant the writes record
   *  (1-based, -1: none). Returns the layout's local number. */
  async callLayout(pcb: number, layout: string, variant = -1): Promise<number> {
    this.#databasePcb(pcb);
    if (layout.includes("\0")) throw new ArgumentError("the layout contains a NUL character");
    return this.#next(async () => {
      const r = (await this.#thread.run("callLayout", this.#h(), pcb, layout, variant)).value as Coded;
      if (r.rc < 0) throw libraryError(`callLayout: ${r.error}`);
      return r.rc;
    });
  }

  async #point(method: "sync" | "backout"): Promise<void> {
    return this.#next(async () => {
      const reply = await this.#thread.run(method, this.#h());
      reply.masks!.forEach((m, i) => (this.#masks[i] = m));
      check(reply.value as Coded, method);
    });
  }

  /** Sync point for a program that goes on: commit, release locks, positions reset. */
  async sync(): Promise<void> {
    return this.#point("sync");
  }

  /** Back out the updates since the last sync point and go on. */
  async backout(): Promise<void> {
    return this.#point("backout");
  }

  /** End the program normally: its updates are committed. */
  async terminate(): Promise<void> {
    return this.#next(async () => {
      const handle = this.#h();
      this.#handle = undefined;
      this.#ended();
      try {
        check((await this.#thread.run("terminate", handle)).value as Coded, "terminate");
      } finally {
        this.#thread.release();
      }
    });
  }

  /** End the program abnormally: its uncommitted updates are discarded. Nothing when it has ended. */
  async abort(): Promise<void> {
    return this.#next(async () => {
      const handle = this.#handle;
      if (handle === undefined) return;
      this.#handle = undefined;
      this.#ended();
      try {
        await this.#thread.run("abort", handle);
      } finally {
        this.#thread.release();
      }
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.abort();
  }
}
