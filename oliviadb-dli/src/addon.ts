// SPDX-License-Identifier: Apache-2.0
// The N-API addon (the core's `oliviadb-dli-node`): where it is, and its functions.
import { existsSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { LoadError } from "./errors.ts";
import { isMuslRefusal, NO_MUSL_LIBRARY } from "./musl.ts";

/** What a call of the library that returns a code gives. */
export interface Coded {
  rc: number;
  error: string;
  abend: string;
}

/** A grouped call: `statuses` are those of the members that ran. */
export interface Group extends Coded {
  statuses: number[];
  committed: number;
}

/** `waitingFor`: `rc` the number of `ids`, or -1. */
export interface Blockers extends Coded {
  ids: number[];
}

export interface Addon {
  abiVersion(): number;
  open(directory: string, sync: number): number;
  connect(address: string, options: string): number;
  isRemote(system: number): number;
  outcome(system: number): Coded;
  /** C ABI 24: absent from older libraries. */
  programOutcome?(system: number, programId: number): Coded;
  define(system: number, source: string): Coded;
  loadLibrary(system: number, directory: string): Coded;
  mapDatabase(system: number, dbd: string, path: string): Coded;
  setDd(system: number, dd: string, dataset: string | null): Coded;
  close(system: number): void;
  schedule(system: number, psb: string, runtime: number): number;
  pcbCount(program: number): number;
  /** C ABI 23: absent from older libraries, as `waitingFor`. */
  programId?(program: number): number;
  waitingFor?(program: number): Blockers;
  ioSize(program: number, pcb: number): number;
  mask(program: number, pcb: number): Uint8Array;
  call(program: number, pcb: number, func: Uint8Array, areas: Uint8Array[]): Coded;
  callGroup(program: number, pcb: number, members: [Uint8Array, Uint8Array[]][], sync: number): Group;
  callReads(program: number, members: [number, Uint8Array, Uint8Array[]][]): Group;
  callLayout(program: number, pcb: number, layout: string, variant: number): Coded;
  registerOlvhash1(system: number, module: string): Coded;
  replaceRecords(
    system: number,
    dbd: string,
    segments: string[],
    images: Uint8Array[],
    runtime: number,
    checkOnly: number,
  ): Coded;
  exportRecords(system: number, dbd: string): [string, Uint8Array][];
  sync(program: number): Coded;
  backout(program: number): Coded;
  terminate(program: number): Coded;
  abort(program: number): void;
}

/** The platform directory of the package's copies: linux-x86_64, linux-aarch64, macos-aarch64, macos-x86_64. */
export function platform(): string {
  const os = process.platform === "darwin" ? "macos" : process.platform;
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  return `${os}-${arch}`;
}

/** The addon's file: `OLIVIADB_DLI_NODE_LIB`, else this package's `native/<os>-<arch>/dli.node`. */
export function findAddon(): string {
  const env = process.env.OLIVIADB_DLI_NODE_LIB;
  if (env) return env;
  const packaged = fileURLToPath(new URL(`../native/${platform()}/dli.node`, import.meta.url));
  if (existsSync(packaged)) return packaged;
  throw new LoadError(`this package has no library for ${platform()}; set OLIVIADB_DLI_NODE_LIB to the file`);
}

export function loadAddon(file: string): Addon {
  const mod = { exports: {} } as { exports: Addon };
  try {
    // dlopen takes any file name; the core's library is liboliviadb_dli_node.<so|dylib>.
    process.dlopen(mod, file);
  } catch (e) {
    const why = (e as Error).message;
    const sentence = isMuslRefusal(why) ? `${NO_MUSL_LIBRARY} ` : "";
    throw new LoadError(`${sentence}cannot load ${file}: ${why}`, { cause: e });
  }
  return mod.exports;
}
