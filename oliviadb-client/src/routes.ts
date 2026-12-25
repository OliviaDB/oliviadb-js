// SPDX-License-Identifier: Apache-2.0
// Which requests of the network API only read, so that one whose answer was lost is sent again
// (OliviaDB/oliviadb#969).

/** The `POST` routes that only read (the API description's other `POST` routes change something;
 *  `test/lost-read.test.ts` checks every one of the server's against this list). A recall records
 *  only what its pack held, so a repeated one is harmless. */
const READ_POSTS: ReadonlySet<string> = new Set([
  "/v1/admin/subjects/export",
  "/v1/aggregates:batch-get",
  "/v1/aggregates:batchGet",
  "/v1/data/recall",
  "/v1/memory/episodes/list",
  "/v1/memory/expand",
  "/v1/memory/export",
  "/v1/memory/facts/list",
  "/v1/memory/query",
  "/v1/memory/read",
  "/v1/memory/recall",
  "/v1/memory/search",
  "/v1/state/get",
  "/v1/state/get_many",
  "/v1/state/list",
  "/v1/state/namespaces",
  "/v1/state/search",
  // The Mem0-compatible searches and listings (`POST /v1/memories/` adds: not one of them).
  "/v2/memories/",
  "/v2/memories/search/",
  "/v3/memories/",
  "/v3/memories/search/",
]);

/** Whether a request cannot change anything. */
export function isRead(method: string, path: string): boolean {
  if (method === "GET") return true;
  const p = path.split("?", 1)[0];
  return method === "POST" && (READ_POSTS.has(p) || p.startsWith("/v1/search/") || p.startsWith("/v1/vector-search/"));
}
