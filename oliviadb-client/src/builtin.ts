// SPDX-License-Identifier: Apache-2.0

/**
 * A Node.js built-in module, loaded when it is first needed (`process.getBuiltinModule`: Node.js
 * 22.3+, Deno 2, Bun). The HTTP client needs `node:https` and `node:fs` only for `ca` and
 * `caFile`, so a bundle for a browser or an edge runtime that gives neither never reaches them.
 */
export function builtin<T>(name: string): T {
  const p = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown; versions?: { node?: string } } })
    .process;
  const m = p?.getBuiltinModule?.(`node:${name}`);
  if (m === undefined) {
    const node = p?.versions?.node;
    throw new Error(
      node === undefined
        ? `node:${name} is not available here: \`ca\` and \`caFile\` need Node.js, Deno or Bun`
        : `\`ca\` and \`caFile\` need Node.js 22.18 or later, the minimum of this package (this is Node.js ${node})`,
    );
  }
  return m as T;
}
