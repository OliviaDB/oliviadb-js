// SPDX-License-Identifier: Apache-2.0
import { Worker } from "node:worker_threads";

/** Options of the program's command line that are about its own code, not about a worker's: with them a
 *  worker whose code is a file does not start (`ERR_INPUT_TYPE_NOT_ALLOWED`). */
const OWN = /^(--input-type|--eval|--print|-e|-p|-pe|--check|-c|--interactive|-i)(=|$)/;
const TAKES_VALUE = new Set(["--input-type", "--eval", "--print", "-e", "-p", "-pe"]);

/** The parent's options for a worker, or undefined when they can be inherited as they are. */
function options(argv: readonly string[]): string[] | undefined {
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (!OWN.test(a)) kept.push(a);
    else if (TAKES_VALUE.has(a)) i++;
  }
  return kept.length === argv.length ? undefined : kept;
}

/** `new Worker(file)` for a program started in any way, also `node --input-type=module -e ...`. The other
 *  options (`--import`, `--require` ...) stay. */
export function startWorker(file: URL, workerData: unknown): Worker {
  const listed = options(process.execArgv);
  if (!listed) return new Worker(file, { workerData });
  let execArgv: string[] = listed;
  for (;;) {
    try {
      return new Worker(file, { workerData, execArgv });
    } catch (e) {
      // An option of the whole process (`--max-old-space-size`) is refused when it is listed; it holds
      // for the worker anyway. The message names the refused ones.
      const { code, message } = e as Error & { code?: string };
      const rest: string[] = execArgv.filter((a) => !message.includes(a));
      if (code !== "ERR_WORKER_INVALID_EXEC_ARGV" || rest.length === execArgv.length) throw e;
      execArgv = rest;
    }
  }
}
