/**
 * codex MCP server impl — the stdio entry Claude Code spawns per session (via the
 * codex-server.mjs bootstrap). Lifecycle = session (client-owned; disconnect reaps
 * it, which reaps the shared codex app-server child).
 *
 * ADAPTED from codex-broker/src/mcp/server.mjs with ONE change: sdk/zod are imported
 * via ./_deps.mjs (the createRequire shim that resolves them from
 * CLAUDE_PLUGIN_DATA/node_modules in the marketplace, or the workspace node_modules
 * in dev) instead of bare specifiers — because a marketplace-cache copy has no
 * in-tree node_modules. The bootstrap owns the process entry, so the source's
 * `if (import.meta.main)` tail is dropped here. Everything else mirrors the source;
 * manager/handle/tools/_exit-on-disconnect + codex/* are the vendored copies
 * (regenerate with scripts/sync-core.mjs; drift-guarded in test-selfcheck.mjs).
 */
import process from "node:process";
import { McpServer, StdioServerTransport, z } from "./_deps.mjs";
import { McpCodexManager } from "./manager.mjs";
import { codexTools } from "./tools.mjs";
import { exitOnDisconnect } from "./_exit-on-disconnect.mjs";

/** Map a tool's plain param descriptor into a zod raw-shape inputSchema. */
export function paramsToZodShape(params = {}) {
  const shape = {};
  for (const [name, spec] of Object.entries(params)) {
    let field;
    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      field = z.enum(spec.enum);
    } else if (spec.type === "object") {
      field = z.record(z.string(), z.any());
    } else if (spec.type === "boolean") {
      field = z.boolean();
    } else if (spec.type === "number") {
      field = z.number();
    } else {
      field = z.string();
    }
    if (spec.description) field = field.describe(spec.description);
    if (!spec.required) field = field.optional();
    shape[name] = field;
  }
  return shape;
}

/**
 * Build the MCP server with the 9 codex_* tools registered over `manager`.
 * Returns { server, toolNames } so callers/tests can assert registration.
 */
export function buildServer(manager) {
  const server = new McpServer(
    { name: "codex", version: "0.1.0" },
    {
      instructions:
        "Drive a private, task-scoped, steerable codex subagent: codex_start opens it, codex_send steers it (mid-turn), codex_poll drains output/gates, codex_answer answers gates, codex_interrupt cancels a turn, codex_stop ends it. Requires `codex login`."
    }
  );
  const tools = codexTools(manager);
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: paramsToZodShape(tool.params) },
      async (args) => tool.handler(args ?? {})
    );
  }
  return { server, toolNames: tools.map((t) => t.name) };
}

/** Connect over stdio; reap on disconnect (which reaps the app-server child). */
export async function runStdio() {
  const manager = new McpCodexManager({ cwd: process.env.CODEX_MCP_CWD || process.cwd() });
  const { server } = buildServer(manager);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  exitOnDisconnect(transport, manager); // async teardown -> reaps the app-server child
}
