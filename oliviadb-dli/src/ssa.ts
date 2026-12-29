// SPDX-License-Identifier: Apache-2.0
import { Buffer } from "node:buffer";
import { ArgumentError } from "./errors.ts";

const OPERATORS = new Map<string, string>([
  ["=", " ="],
  [">", " >"],
  ["<", " <"],
  ["¬=", "\xac="],
  ["=¬", "=\xac"],
  ...[">=", "=>", "<=", "=<", "EQ", "GE", "LE", "GT", "LT", "NE"].map((o): [string, string] => [o, o]),
]);

function name8(name: string, what: string): Buffer {
  if (!/^[A-Za-z0-9@#$]{1,8}$/.test(name)) {
    throw new ArgumentError(`${what} "${name}": 1 to 8 letters, digits, @, # or $`);
  }
  return Buffer.from(name.padEnd(8), "latin1");
}

/**
 * A segment search argument, by IMS 15.5 Application Programming, "SSA coding rules" (page
 * 222): the segment name in 8 bytes; byte 9 a blank when nothing follows, `*` before command
 * codes (the last followed by a blank or the qualification's left parenthesis); a qualification
 * in parentheses of statements (field name in 8 bytes, a 2-byte relational operator of Table 38,
 * the value as long as the field) joined by `*` (dependent AND), `+` (OR) or `#` (independent
 * AND). Names are ASCII; values are the program's bytes.
 *
 * @example
 * ```ts
 * import { Ssa } from "@olivia-db/dli";
 * const ssa = new Ssa("PART").commandCodes("D").qual("PARTNO", "=", Buffer.from("P001")).build();
 * console.log(ssa.length);
 * ```
 */
export class Ssa {
  readonly #segment: string;
  #codes = "";
  readonly #quals: { join: string; field: string; op: string; value: Buffer }[] = [];

  constructor(segment: string) {
    this.#segment = segment;
  }

  /** Append IMS command codes (`D`, `F`, `L`, `P`, `U`, `V`, `Q`, `-`, ...). Validated by {@link build}. */
  commandCodes(codes: string): this {
    this.#codes += codes;
    return this;
  }

  /** Add the first qualification statement (`field op value`). Must precede {@link and}, {@link or}, or {@link independentAnd}. */
  qual(field: string, op: string, value: Uint8Array): this {
    return this.#push("", field, op, value);
  }

  /** Append a dependent AND (`*`) qualification statement. */
  and(field: string, op: string, value: Uint8Array): this {
    return this.#push("*", field, op, value);
  }

  /** Append an OR (`+`) qualification statement. */
  or(field: string, op: string, value: Uint8Array): this {
    return this.#push("+", field, op, value);
  }

  /** Append an independent AND (`#`) qualification statement. */
  independentAnd(field: string, op: string, value: Uint8Array): this {
    return this.#push("#", field, op, value);
  }

  #push(join: string, field: string, op: string, value: Uint8Array): this {
    this.#quals.push({ join, field, op, value: Buffer.from(value) });
    return this;
  }

  /** Encode this SSA into a wire `Buffer`. Throws {@link ArgumentError} on invalid segment/field names, command codes, or operators. */
  build(): Buffer {
    const out: Buffer[] = [name8(this.#segment, "segment name")];
    const text = (s: string) => out.push(Buffer.from(s, "latin1"));
    if (this.#codes) {
      if (!/^[A-Z-]+$/.test(this.#codes)) {
        throw new ArgumentError(`command codes "${this.#codes}": letters A-Z and -`);
      }
      text(`*${this.#codes}`);
    }
    if (this.#quals.length === 0) {
      text(" ");
      return Buffer.concat(out);
    }
    text("(");
    this.#quals.forEach(({ join, field, op, value }, i) => {
      if (i === 0 && join) throw new ArgumentError("the first qualification statement comes from qual");
      if (i > 0 && !join) {
        throw new ArgumentError("a further qualification statement takes and, or or independentAnd");
      }
      const operator = OPERATORS.get(op);
      if (operator === undefined) {
        throw new ArgumentError(`relational operator "${op}" is not one of Table 38`);
      }
      text(join);
      out.push(name8(field, "field name"));
      text(operator);
      out.push(value);
    });
    text(")");
    return Buffer.concat(out);
  }
}
