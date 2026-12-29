// SPDX-License-Identifier: Apache-2.0
/** An error of this package. */
export class DliError extends Error {
  /** Standard error name (`"DliError"`). */
  override readonly name: string = "DliError";
}

/** The addon could not be loaded, or is older than MIN_ABI_VERSION. */
export class LoadError extends DliError {
  /** Standard error name (`"LoadError"`). */
  override readonly name = "LoadError";
}

/** A call of the library failed (its oliviadb_last_error text; a DL/I call's -1). `status` is the
 *  HTTP status a DL/I server refused with (client mode), else undefined. */
export class LibraryError extends DliError {
  /** Standard error name (`"LibraryError"`). */
  override readonly name: string = "LibraryError";
  /** HTTP status code returned by a DL/I server in client mode, or `undefined` in local mode. */
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** The store's directory is damaged or incomplete (`corruption:` in the library's text, which names
 *  the directory or file): nothing was changed. Do not try again; restore the store. */
export class StoreDamagedError extends LibraryError {
  /** Standard error name (`"StoreDamagedError"`). */
  override readonly name = "StoreDamagedError";
  /** The directory or file of the damaged store that the text names, else undefined. */
  readonly path: string | undefined;
  constructor(message: string) {
    super(message);
    this.path = /corruption: (.*?): /.exec(message)?.[1];
    if (this.path !== undefined && !/[/\\]/.test(this.path)) this.path = undefined;
  }
}

/** A DL/I server refused with 403: the key or token may not do this. `scope` is the scope the
 *  server says is missing (`oliviadb.read`, `oliviadb.write`), else undefined. */
export class ForbiddenError extends LibraryError {
  /** Standard error name (`"ForbiddenError"`). */
  override readonly name = "ForbiddenError";
  /** Missing scope reported by the DL/I server (`oliviadb.read`, `oliviadb.write`), or `undefined`. */
  readonly scope: string | undefined;
  constructor(message: string, scope?: string) {
    super(message, 403);
    this.scope = scope;
  }
}

/** The class of a library error, by the parts of its text the server and the engine write. */
export function libraryError(message: string): LibraryError {
  if (message.includes("corruption: ")) return new StoreDamagedError(message);
  const found = / \((\d{3})\)$/.exec(message);
  const status = found ? Number(found[1]) : undefined;
  if (status === 403) return new ForbiddenError(message, /\((oliviadb\.[a-z_]+)\)/.exec(message)?.[1]);
  return new LibraryError(message, status);
}

/** The DL/I call ended the program abnormally (-2); `code` is the abend code (U0778, U0777).
 *  The unit of work was backed out; end the program with `abort`. */
export class AbendError extends DliError {
  /** Standard error name (`"AbendError"`). */
  override readonly name = "AbendError";
  /** DL/I user abend code (for example `U0778` or `U0777`). */
  readonly code: string;
  constructor(code: string) {
    super(`the program ended abnormally: ${code}`);
    this.code = code;
  }
}

/** Client mode: the connection to the DL/I server ended during the call (-5). The unit of work
 *  since the last commit point is backed out in the server; after a commit point,
 *  `System.outcome()` says whether it committed. */
export class LostError extends DliError {
  /** Standard error name (`"LostError"`). */
  override readonly name = "LostError";
}

/** The call needs a lock another program holds (-3); nothing was done, call again later. */
export class LockWaitError extends DliError {
  /** Standard error name (`"LockWaitError"`). */
  override readonly name = "LockWaitError";
  readonly #holders: readonly unknown[] | undefined;
  readonly #unknown: string;

  constructor(message: string, holders?: readonly unknown[], unknown = "who holds the lock is not known") {
    super(message);
    this.#holders = holders;
    this.#unknown = unknown;
  }

  /** Who blocked the call when it was refused: each the `owner` given to `schedule`, else the
   *  `Program`. Empty: nothing blocks it any more, call again. Throws `LibraryError` when the
   *  holders are not known (client mode, or a library older than C ABI 23). */
  get holders(): unknown[] {
    if (this.#holders === undefined) throw new LibraryError(this.#unknown);
    return [...this.#holders];
  }
}

/** An argument this package cannot pass. */
export class ArgumentError extends DliError {
  /** Standard error name (`"ArgumentError"`). */
  override readonly name = "ArgumentError";
}
