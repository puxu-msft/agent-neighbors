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
 * `if (import.meta.main)` tail is dropped here. The sdk/zod-free construction core
 * (buildServer/paramsToZodShape) lives in the vendored _build-server.mjs and is
 * injected the McpServer/z from _deps here; everything else mirrors the source;
 * _build-server/manager/handle/tools/_exit-on-disconnect + codex/* are the vendored
 * copies (regenerate with scripts/sync-core.mjs; drift-guarded in test-selfcheck.mjs).
 */
import process from "node:process";
import { McpServer, StdioServerTransport, z } from "./_deps.mjs";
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
