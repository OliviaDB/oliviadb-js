// SPDX-License-Identifier: Apache-2.0
// A Letta Code mod: the agent tools `archival_memory_insert` and `archival_memory_search`, kept in
// OliviaDB.
//
// Interface: Letta Code's mod API, `export default function activate(letta)` and
// `letta.tools.register` (https://github.com/letta-ai/letta-code,
// src/skills/builtin/letta/creating-mods/SKILL.md and references/tools.md). Names, parameters and
// results of the two tools are those of the Letta server's archival memory
// (https://github.com/letta-ai/letta, tag 0.16.8, letta/functions/function_sets/base.py and
// services/agent_manager.py `search_agent_archival_memory_async`: an empty query finds nothing,
// ten results by default, tags matched "any" or "all", a date without a time is the whole day).
//
// A passage is one state document {"content", "tags", "created_at"} under
// [...root, agent id], so each agent has its own archive. The mod has no dependency: it calls the
// network API (POST /v1/state/put, /v1/state/search) with `fetch`; for a private certificate set
// NODE_EXTRA_CA_CERTS.
//
// Environment: OLIVIADB_URL, OLIVIADB_API_KEY (read and write; never an admin key),
// OLIVIADB_LETTA_ROOT (default "letta").

type Args = Record<string, unknown>;
interface RunContext {
  args: Args;
  agent: { id: string | null };
  signal?: AbortSignal;
}
type Result = string | { status: "error"; content: string };
interface Letta {
  capabilities: { tools: boolean };
  tools: { register(tool: Record<string, unknown>): () => void };
}

const DEFAULT_TOP_K = 10;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function setting(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

interface Page {
  items: { key: string; value: { content: string; tags: string[]; created_at: string } }[];
}

async function call(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(new URL(path, setting("OLIVIADB_URL")), {
    method: "POST",
    headers: {
      authorization: `Bearer ${setting("OLIVIADB_API_KEY")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: signal ?? null,
    // A redirect is an error: followed, a POST can arrive as a GET without its body.
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400)
    throw new Error(
      `OliviaDB ${path}: HTTP ${res.status}: a redirect to ${res.headers.get("location")} is not followed; set OLIVIADB_URL to the server itself`,
    );
  if (!res.ok) throw new Error(`OliviaDB ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

function namespace(ctx: RunContext): string[] {
  if (!ctx.agent.id) throw new Error("no agent: archival memory belongs to an agent");
  return [process.env.OLIVIADB_LETTA_ROOT || "letta", ctx.agent.id, "archival"];
}

function tagList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((t) => typeof t === "string")) {
    throw new Error("tags must be a list of strings");
  }
  return value;
}

/** An ISO 8601 bound as the stored form (UTC); a date alone means its first or last instant. */
function instant(value: unknown, name: string, end: boolean): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be an ISO 8601 text`);
  const text = value;
  const full = DATE_ONLY.test(text) ? `${text}T${end ? "23:59:59.999" : "00:00:00.000"}Z` : text;
  const t = new Date(full);
  if (Number.isNaN(t.getTime())) throw new Error(`Invalid ${name} format: ${text}. Use ISO 8601`);
  return t.toISOString();
}

async function insert(ctx: RunContext): Promise<string> {
  const content = ctx.args.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("content is required");
  const id = `passage-${crypto.randomUUID()}`;
  await call(
    "/v1/state/put",
    {
      namespace: namespace(ctx),
      key: id,
      value: { content, tags: tagList(ctx.args.tags), created_at: new Date().toISOString() },
      index: ["content"],
    },
    ctx.signal,
  );
  return `Inserted archival memory ${id}.`;
}

async function search(ctx: RunContext): Promise<string> {
  const query = ctx.args.query;
  if (typeof query !== "string") throw new Error("query is required");
  const tags = tagList(ctx.args.tags);
  const mode = ctx.args.tag_match_mode ?? "any";
  if (mode !== "any" && mode !== "all") throw new Error('tag_match_mode must be "any" or "all"');
  const topK = ctx.args.top_k ?? DEFAULT_TOP_K;
  if (typeof topK !== "number" || !Number.isInteger(topK) || topK < 1 || topK > 1000) {
    throw new Error("top_k must be a whole number from 1 to 1000");
  }
  const from = instant(ctx.args.start_datetime, "start_datetime", false);
  const to = instant(ctx.args.end_datetime, "end_datetime", true);
  if (!query.trim()) return "[]";
  const parts: unknown[] = [];
  if (tags.length) {
    const each = tags.map((t) => ({ tags: { $has: t } }));
    parts.push(mode === "all" ? { $and: each } : { $or: each });
  }
  if (from) parts.push({ created_at: { $gte: from } });
  if (to) parts.push({ created_at: { $lte: to } });
  const ns = namespace(ctx);
  const page = (await call(
    "/v1/state/search",
    {
      namespace_prefix: ns,
      query,
      limit: topK,
      ...(parts.length ? { filter: parts.length === 1 ? parts[0] : { $and: parts } } : {}),
    },
    ctx.signal,
  )) as Page;
  return JSON.stringify(
    page.items.map((i) => ({
      id: i.key,
      timestamp: i.value.created_at,
      content: i.value.content,
      tags: i.value.tags,
    })),
  );
}

/** A failed call answers the model with the error, as a tool result of status "error". */
function tool(run: (ctx: RunContext) => Promise<string>): (ctx: RunContext) => Promise<Result> {
  return async (ctx) => {
    try {
      return await run(ctx);
    } catch (e) {
      return { status: "error", content: e instanceof Error ? e.message : String(e) };
    }
  };
}

const TAGS = { type: "array", items: { type: "string" }, description: "Category tags" };

/**
 * Register OliviaDB archival memory tools (`archival_memory_insert`, `archival_memory_search`,
 * `archival_memory_delete`) on a Letta Code runtime. Returns a disposer function, or `undefined`
 * if the runtime does not expose tool registration.
 */
export default function activate(letta: Letta): (() => void) | undefined {
  if (!letta.capabilities.tools) return undefined;
  const disposers = [
    letta.tools.register({
      name: "archival_memory_insert",
      description:
        "Add information to long-term archival memory for later retrieval: facts, knowledge or " +
        "context to remember across all future conversations. Store self-contained statements.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "The information to store" },
          tags: TAGS,
        },
        required: ["content"],
        additionalProperties: false,
      },
      requiresApproval: false,
      run: tool(insert),
    }),
    letta.tools.register({
      name: "archival_memory_search",
      description:
        "Search long-term archival memory for information from past conversations or stored " +
        "knowledge. Describe what you are looking for; narrow with tags or dates.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What you are looking for" },
          tags: TAGS,
          tag_match_mode: { type: "string", enum: ["any", "all"] },
          top_k: { type: "integer", description: "Maximum results (default 10)" },
          start_datetime: { type: "string", description: "Only memories from this ISO 8601 time" },
          end_datetime: { type: "string", description: "Only memories up to this ISO 8601 time" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      requiresApproval: false,
      parallelSafe: true,
      run: tool(search),
    }),
  ];
  return () => disposers.forEach((dispose) => dispose());
}
