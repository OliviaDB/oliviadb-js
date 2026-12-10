// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";

/** The text of a CA file, which must hold at least one PEM certificate: a file with none (a key, a
 *  mistyped path's neighbour, an empty file) would leave the connection verified against nothing
 *  the caller meant, so it is refused here. */
export function readCaFile(path: string): string {
  const text = readFileSync(path, "utf8");
  if (!/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.test(text))
    throw new Error(`${path}: the CA file holds no PEM certificate`);
  return text;
}
