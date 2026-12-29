// SPDX-License-Identifier: Apache-2.0
import type { Worker } from "node:worker_threads";
import { LibraryError, libraryError } from "./errors.ts";
import { startWorker } from "./start-worker.ts";
import type { Method, Reply } from "./worker.ts";

const WORKER = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);

/** One worker thread: its requests run in order. Idle, it does not keep the process alive. */
export class Thread {
  static readonly #idle = new Map<string, Thread[]>();
  readonly #file: string;
  readonly #worker: Worker;
  readonly #waiting: { resolve: (r: Reply) => void; reject: (e: Error) => void }[] = [];
  #failed: Error | undefined;

  private constructor(file: string) {
    this.#file = file;
    this.#worker = startWorker(WORKER, { file });
    this.#worker.on("message", (r: Reply) => {
      this.#waiting.shift()?.resolve(r);
      if (this.#waiting.length === 0) this.#worker.unref();
    });
    const fail = (e: Error) => {
      this.#failed = e;
      for (const w of this.#waiting.splice(0)) w.reject(e);
    };
    this.#worker.on("error", fail);
    this.#worker.on("exit", (c) => fail(new LibraryError(`the DL/I thread ended (${c})`)));
    this.#worker.unref();
  }

  /** A thread of its own for the caller until `release`. */
  static take(file: string): Thread {
    return Thread.#idle.get(file)?.pop() ?? new Thread(file);
  }

  release(): void {
    if (this.#failed) return;
    const idle = Thread.#idle.get(this.#file) ?? [];
    Thread.#idle.set(this.#file, idle);
    if (idle.length < 4) idle.push(this);
    else void this.#worker.terminate();
  }

  async run(method: Method, ...args: unknown[]): Promise<Extract<Reply, { ok: true }>> {
    if (this.#failed) throw this.#failed;
    const reply = await new Promise<Reply>((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      this.#worker.ref();
      this.#worker.postMessage({ method, args });
    });
    if (!reply.ok) throw libraryError(reply.message);
    return reply;
  }
}
