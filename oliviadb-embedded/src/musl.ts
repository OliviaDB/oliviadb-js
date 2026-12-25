// SPDX-License-Identifier: Apache-2.0
// The packaged library is linked against glibc: what musl's loader says about it, and what to tell then
// (OliviaDB/oliviadb#943).

/** Whether a dlopen error is musl's loader refusing a glibc library (glibc words its errors otherwise). */
export function isMuslRefusal(message: string): boolean {
  return /Error loading shared library ld-linux|Error relocating /.test(message);
}

export const NO_MUSL_LIBRARY =
  "@olivia-db/embedded carries no library for this C library (musl, as on Alpine). It has libraries for Linux x86_64 and aarch64 with glibc 2.28 or later and for macOS arm64 and x86_64. On musl, use a glibc-based image (Debian, Ubuntu, UBI), or run the OliviaDB server (container image ghcr.io/oliviadb/oliviadb) and reach it with a network client.";
