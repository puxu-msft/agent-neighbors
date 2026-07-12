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
 * Build the MCP server with 17 tools: 11 ll_* primitives + 6 high-level compositions.
 * Returns { server, toolNames } so callers/tests can assert registration.
 */
export function buildServer(manager) {
  return _buildServer(manager, { McpServer, z });
}

/**
 * A post-connect notify seam (P-D). Returns a best-effort `(content, meta) => void`
 * that fires a `notifications/claude/channel` frame at the top-level session stdout.
 * This is a POST-connect writable seam — NOT constructor injection — because the
 * manager is built BEFORE the server (chicken/egg), so runStdio sets
 * `manager.notify = makeNotify(server)` only AFTER `server.connect(transport)`.
 *
 * Best-effort by design: `server.server.notification()` resolves as soon as the frame
 * is written to stdout (CC silently drops it when the channel isn't enabled — no patch
 * flag), and rejects ONLY on a true transport failure (a broken pipe = CC disconnect,
 * which is already tearing us down). We swallow both so a push never blocks the
 * caller's poll/gate path; `notification()` may return a promise, so we detach it via
 * Promise.resolve(...).catch() (fire-and-forget, never awaited).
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

if (import.meta.main) {
  runStdio().catch((error) => {
    process.stderr.write(`[codex-mcp] failed to start: ${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
