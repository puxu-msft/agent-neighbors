#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode that echoes the child's OWN identity-related env
// vars — the three native worker-side signals the cloud spawner may inject. On any stdin
// user.message line it emits an assistant text block whose text is JSON
// `{CLAUDE_CODE_REMOTE_SESSION_ID, CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE, CLAUDE_CODE_REMOTE}` reading
// the values straight from process.env (undefined -> absent key), then a success result — so a
// test can observe, at a REAL spawn point, exactly which env vars the Session threaded into the child.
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
    CLAUDE_CODE_REMOTE_SESSION_ID: process.env.CLAUDE_CODE_REMOTE_SESSION_ID,
    CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: process.env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE,
    CLAUDE_CODE_REMOTE: process.env.CLAUDE_CODE_REMOTE,
    MA_MCP_SPAWN_DEPTH: process.env.MA_MCP_SPAWN_DEPTH,
    // S5 P2 — the callback-capable credential env (undefined -> absent key, so a non-callback spawn echoes null).
    MA_MCP_WORKER_TOKEN: process.env.MA_MCP_WORKER_TOKEN,
    MA_MCP_URL: process.env.MA_MCP_URL,
    MA_PARENT_SESSION_ID: process.env.MA_PARENT_SESSION_ID,
  });
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: payload }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: "done", stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
