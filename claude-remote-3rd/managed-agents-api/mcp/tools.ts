/**
 * tools.ts — the ma-api MCP tool definitions, kept TRANSPORT-FREE.
 *
 * Each tool is a plain descriptor { name, description, params, handler } where
 * `params` is a plain spec (mcp/server.ts maps it to a zod inputSchema at
 * registration). This keeps the tool logic $0-testable without the MCP SDK: a
 * test can call `maTools(ctx)[0].handler(args)` directly with a fake ctx and
 * assert the MCP `{ content:[{ type:"text", text }] }` result — no transport.
 *
 * Handlers translate engine results into MCP text content and surface failures
 * LOUDLY as text (never hang, never silently swallow — mirrors codex-broker's
 * tools.mjs). For P1 there is ONE tool, `list_sessions`; later phases add the
 * lifecycle tools (spawn_peer, send, poll, …) against the same descriptor shape.
 */
import type { SessionObj } from "../core/types";

// A plain param spec — server.ts's paramsToZodShape maps it to a zod field.
// `type` covers what P1 needs (string/number/object); extend as tools grow.
export type ToolParamSpec = {
  type: "string" | "number" | "object";
  required?: boolean;
  description?: string;
  enum?: string[];
};

export type ToolResult = { content: Array<{ type: "text"; text: string }> };

export type MaTool = {
  name: string;
  description: string;
  params: Record<string, ToolParamSpec>;
  handler: (args?: Record<string, unknown>) => Promise<ToolResult>;
};

// The engine surface the P1 tools need. Kept minimal + injectable so tools.ts is
// $0-testable with a fake ctx. `listSessions` applies the status filter + paging
// engine-side (it owns the store); the tool just forwards the query and formats.
export type MaToolCtx = {
  listSessions: (query: { status?: string; limit?: number; page?: number }) => SessionObj[];
};

const STR = (description: string, opts: { required?: boolean; enum?: string[] } = {}): ToolParamSpec => ({
  type: "string",
  required: opts.required ?? false,
  description,
  ...(opts.enum ? { enum: opts.enum } : {}),
});
const NUM = (description: string): ToolParamSpec => ({ type: "number", required: false, description });

function text(t: string): ToolResult {
  return { content: [{ type: "text", text: t }] };
}

function errMsg(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error);
}

/** Build the P1 tool set bound to an engine ctx. */
export function maTools(ctx: MaToolCtx): MaTool[] {
  return [
    {
      name: "list_sessions",
      description:
        "List managed-agent sessions on this backend (id, status, agent snapshot, timestamps, …). Optionally filter by status and page through the results. Returns the full session objects as JSON so a client can drive the lifecycle.",
      params: {
        status: STR("Optional status filter: one of running, idle, rescheduling, terminated.", {
          enum: ["running", "idle", "rescheduling", "terminated"],
        }),
        limit: NUM("Max sessions to return (default 100, capped at 1000)."),
        page: NUM("Zero-based page index (default 0)."),
      },
      handler: async (a = {}) => {
        try {
          const status = typeof a.status === "string" ? a.status : undefined;
          const limit = typeof a.limit === "number" ? a.limit : undefined;
          const page = typeof a.page === "number" ? a.page : undefined;
          const data = ctx.listSessions({ status, limit, page });
          // richest-context-flow: hand the client the FULL session objects, not a
          // trimmed projection — it decides what it needs downstream.
          return text(JSON.stringify({ data }, null, 2));
        } catch (error) {
          return text(`[list_sessions failed] ${errMsg(error)}`);
        }
      },
    },
  ];
}
