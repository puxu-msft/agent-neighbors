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
 * Build the MCP server with 17 tools: 11 ll_* primitives + 6 high-level
 * compositions (spawn/send/poll/recv/stop/resume), registered over `manager`.
 * Returns { server, toolNames } so callers/tests can assert registration.
 */
export function buildServer(manager) {
  return _buildServer(manager, { McpServer, z });
}

/**
 * A post-connect notify seam (P-D) — the plugin-side twin of the broker shell's
 * makeNotify. Returns a best-effort `(content, meta) => void` that fires a
 * `notifications/claude/channel` frame at the top-level session stdout. POST-connect
 * (not constructor injection): the manager is built before the server, so runStdio
 * sets `manager.notify = makeNotify(server)` only AFTER server.connect. Best-effort:
 * server.server.notification() resolves once written (CC silently drops it when the
 * channel isn't enabled) and rejects only on a real disconnect; we swallow both and
 * detach the (possible) promise so a push never blocks the caller's poll/gate.
 */
export function makeNotify(server) {
  return (content, meta) => {
    try {
      Promise.resolve(
        server.server.notification({ method: "notifications/claude/channel", params: { content, meta } })
      ).catch(() => {
        /* best-effort: CC-not-patched silently drops; only a real disconnect rejects */
      });
    } catch {
      /* synchronous throw (e.g. not connected) — best-effort, never block poll/gate */
    }
  };
}

/** Connect over stdio; reap on disconnect (which reaps the app-server child). */
export async function runStdio() {
  const manager = new McpCodexManager({ cwd: process.env.CODEX_MCP_CWD || process.cwd() });
  const { server } = buildServer(manager);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  manager.notify = makeNotify(server); // post-connect push seam (P-D); no-op until set
  exitOnDisconnect(transport, manager); // async teardown -> reaps the app-server child
}
