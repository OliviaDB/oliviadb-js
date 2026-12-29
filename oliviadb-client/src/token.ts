// SPDX-License-Identifier: Apache-2.0
// A token given as a function (OliviaDB/oliviadb#1153): the clients ask it again shortly before the
// token ends and after a 401, one call for all who wait. The rules, the same in every SDK:
//
// * The token is kept until it is due: with a JWT that says `exp`, when a fifth of the lifetime it had
//   when it came (30 seconds at most) is left. A token with no `exp` that can be read, or whose `exp`
//   has passed by the local clock when it comes (the clocks differ), is kept until a 401.
// * A 401 drops the token the refused request carried, and only that one. The function is asked again,
//   and the request is sent once more if it now gives another token. A 401 is answered before any work
//   is done, so this is safe for a write.
// * A function that fails while the token is only due leaves the old one in use and is asked again
//   five seconds later. Without a token its error reaches the caller.

/** A function that gives the current access token. */
export type TokenFunction = () => string | Promise<string>;

const MARGIN_MS = 30_000;
const AFTER_FAILURE_MS = 5_000;

/** `exp` of a JWT (RFC 7519 4.1.4) in milliseconds since the epoch, when it can be read. The signature
 *  is not looked at: the server does that. */
function expiry(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const claims = JSON.parse(atob(parts[1].replaceAll("-", "+").replaceAll("_", "/"))) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export class TokenSource {
  readonly #ask: TokenFunction;
  #token: string | undefined;
  /** `performance.now()` from which the token is due. */
  #refreshAt = Infinity;
  #asking: Promise<string> | undefined;

  constructor(ask: TokenFunction) {
    this.#ask = ask;
  }

  /** The token to send now. */
  get(): Promise<string> {
    if (this.#token !== undefined && performance.now() < this.#refreshAt) return Promise.resolve(this.#token);
    this.#asking ??= this.#refresh().finally(() => (this.#asking = undefined));
    return this.#asking;
  }

  async #refresh(): Promise<string> {
    try {
      const token: unknown = await this.#ask();
      if (typeof token !== "string" || token === "") throw new TypeError("the token function must give a string");
      const exp = expiry(token);
      const lifetime = exp === undefined ? 0 : exp - Date.now();
      this.#token = token;
      this.#refreshAt = lifetime > 0 ? performance.now() + lifetime - Math.min(MARGIN_MS, lifetime / 5) : Infinity;
      return token;
    } catch (e) {
      if (this.#token === undefined) throw e;
      this.#refreshAt = performance.now() + AFTER_FAILURE_MS;
      return this.#token;
    }
  }

  /** The server refused `token` with 401. */
  rejected(token: string): void {
    if (this.#token === token) this.#token = undefined;
  }
}
