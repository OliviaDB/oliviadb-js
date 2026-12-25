// SPDX-License-Identifier: Apache-2.0
// A thread that makes the library's calls, one at a time: a call that waits (a lock at a DL/I
// server, the network) holds this thread, not the event loop.
import { parentPort, workerData } from "node:worker_threads";
import { loadAddon, type Addon, type Coded } from "./addon.ts";

export type Method = keyof Addon;

export interface Request {
  method: Method;
  args: unknown[];
}

/** `masks`: the PCB masks of the program a call or sync point was made for, as it left them. */
export type Reply =
  | { ok: true; value: unknown; areas?: Uint8Array[]; masks?: Uint8Array[]; id?: number }
  | { ok: false; message: string };

const addon = loadAddon((workerData as { file: string }).file);

function masks(program: number): Uint8Array[] {
  return Array.from({ length: addon.pcbCount(program) }, (_, i) => addon.mask(program, i));
}

parentPort!.on("message", ({ method, args }: Request) => {
  let reply: Reply;
  try {
    // A function a library older than this package lacks gives undefined.
    const value = (addon as unknown as Record<Method, ((...a: unknown[]) => unknown) | undefined>)[method]?.(...args);
    reply = { ok: true, value };
    const program = args[0] as number;
    if (method === "call") {
      const i = args[1] as number;
      reply.areas = args[3] as Uint8Array[];
      // A call writes its own PCB's mask.
      if ((value as Coded).rc !== -1) reply.masks = [addon.mask(program, i)];
    } else if (method === "callGroup") {
      reply.areas = (args[2] as [Uint8Array, Uint8Array[]][]).flatMap((m) => m[1]);
      reply.masks = [addon.mask(program, args[1] as number)];
    } else if (method === "callReads") {
      reply.areas = (args[1] as [number, Uint8Array, Uint8Array[]][]).flatMap((m) => m[2]);
      reply.masks = masks(program);
    } else if (method === "schedule") {
      reply.masks = masks(value as number);
      if (addon.programId) reply.id = addon.programId(value as number);
    } else if (method === "sync" || method === "backout") {
      reply.masks = masks(program);
    }
  } catch (e) {
    reply = { ok: false, message: (e as Error).message };
  }
  parentPort!.postMessage(reply);
});
