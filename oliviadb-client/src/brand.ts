// SPDX-License-Identifier: Apache-2.0
// The package has two builds (ESM and CommonJS), each with its own error classes, and one program
// can hold both: a CommonJS application and an ESM-only package (`@olivia-db/embedded`, the
// adapters). `instanceof` answers for the class whichever build made the error
// (OliviaDB/oliviadb#951).

const BRAND = Symbol.for("olivia-db.error-class");

type ErrorClass = abstract new (...args: never[]) => Error;

function brandOf(c: unknown): unknown {
  return typeof c === "function" && Object.hasOwn(c, BRAND) ? (c as unknown as Record<symbol, unknown>)[BRAND] : null;
}

/** `instanceof` as the language has it, or an error whose chain holds the other build's copy of
 *  this class. A subclass of the application's own has no brand and keeps the language's answer. */
function hasInstance(this: unknown, value: unknown): boolean {
  if (Function.prototype[Symbol.hasInstance].call(this, value)) return true;
  const want = brandOf(this);
  if (want === null || typeof value !== "object" || value === null) return false;
  for (
    let p = Object.getPrototypeOf(value) as object | null;
    p !== null;
    p = Object.getPrototypeOf(p) as object | null
  ) {
    if (brandOf((p as { constructor?: unknown }).constructor) === want) return true;
  }
  return false;
}

/** Marks the package's error classes, by their names. */
export function brandErrors(classes: Record<string, ErrorClass>): void {
  for (const [name, c] of Object.entries(classes)) {
    Object.defineProperty(c, BRAND, { value: name });
    Object.defineProperty(c, Symbol.hasInstance, { value: hasInstance, configurable: true });
  }
}
