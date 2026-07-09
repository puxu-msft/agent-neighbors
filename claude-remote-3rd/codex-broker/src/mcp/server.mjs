/**
 * codex MCP server — the stdio entry Claude Code spawns per session (registered
 * in .mcp.json). Lifecycle = session (client-owned; disconnect reaps it, which
 * reaps the shared codex app-server child). See
 * docs/plans/2026-07-04-codex-mcp-face-plan.md §2/§5.
 *
 * Deps (@modelcontextprotocol/sdk, zod) are declared in package.json and resolve
 * from the workspace node_modules — a repo-local Bun module, NOT marketplace-cache
 * distributed, so no ensure-deps shim and no Redis (plan §1 #5).
 */
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { McpCodexManager } from "./manager.mjs";
import { buildServer as _buildServer, paramsToZodShape as _paramsToZodShape } from "./_build-server.mjs";
import { exitOnDisconnect } from "./_exit-on-disconnect.mjs";

/** Map a tool's plain param descriptor into a zod raw-shape inputSchema. */
export function paramsToZodShape(params = {}) {
  return _paramsToZodShape(params, { z });
}

/**
 * Build the MCP server with the 9 codex_* tools registered over `manager`.
 * Returns { server, toolNames } so callers/tests can assert registration.
 */
export function buildServer(manager) {
  return _buildServer(manager, { McpServer, z });
}

/** Connect over stdio; reap on disconnect (which reaps the app-server child). */
export async function runStdio() {
  const manager = new McpCodexManager({ cwd: process.env.CODEX_MCP_CWD || process.cwd() });
  const { server } = buildServer(manager);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  exitOnDisconnect(transport, manager); // async teardown -> reaps the app-server child
}

if (import.meta.main) {
  runStdio().catch((error) => {
    process.stderr.write(`[codex-mcp] failed to start: ${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
