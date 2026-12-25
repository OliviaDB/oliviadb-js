// SPDX-License-Identifier: Apache-2.0
/** An error of this package. */
export class DliError extends Error {
  override readonly name: string = "DliError";
}

/** The addon could not be loaded, or is older than MIN_ABI_VERSION. */
export class LoadError extends DliError {
  override readonly name = "LoadError";
}

/** A call of the library failed (its oliviadb_last_error text; a DL/I call's -1). */
export class LibraryError extends DliError {
  override readonly name = "LibraryError";
}

/** The DL/I call ended the program abnormally (-2); `code` is the abend code (U0778, U0777).
 *  The unit of work was backed out; end the program with `abort`. */
export class AbendError extends DliError {
  override readonly name = "AbendError";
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
  override readonly name = "LostError";
}

/** The call needs a lock another program holds (-3); nothing was done, call again later. */
export class LockWaitError extends DliError {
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
  override readonly name = "ArgumentError";
}
