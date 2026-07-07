#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode that echoes BOTH the child's OWN argv (the flags
// the Session spawned it with) and its resolved CLAUDE_CONFIG_DIR env var. On any stdin user.message
// line it emits an assistant text block whose text is JSON `{argv:[...],cwd:"...",configDir:...}`,
// then a success result — so a server-level test can observe, at a REAL spawn point, both the config
// flags (--model / --allowedTools / --strict-mcp-config / …) AND whether CLAUDE_CONFIG_DIR was
// threaded (undefined -> null). Combines fake-claude-argv.mjs + fake-claude-env.mjs for Phase 3.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  try {
    JSON.parse(raw);
  } catch {
    return;
  }
  const payload = JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    // S5 P2 — the callback-capable credential env (undefined -> null), so a server-level test can observe,
    // at a REAL spawn point, both the config flags AND whether the callback env was injected atomically.
    MA_MCP_WORKER_TOKEN: process.env.MA_MCP_WORKER_TOKEN ?? null,
    MA_MCP_URL: process.env.MA_MCP_URL ?? null,
    MA_PARENT_SESSION_ID: process.env.MA_PARENT_SESSION_ID ?? null,
    CLAUDE_CODE_REMOTE_SESSION_ID: process.env.CLAUDE_CODE_REMOTE_SESSION_ID ?? null,
  });
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: payload }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: "done", stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
