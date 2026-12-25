const warned = new Set<string>();

/** Says once per host that the credential goes unencrypted, unless it stays on this machine. */
export function warnClearText(host: string): void {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  const local = h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
  if (local || warned.has(h)) return;
  warned.add(h);
  console.warn(
    `oliviadb: the connection to ${host} is not encrypted: the API key or token and the data can be read on the way; use https:// (native protocol: connectTls)`,
  );
}
