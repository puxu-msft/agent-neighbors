#!/usr/bin/env node
// S5 P2 A3f fixture — combines fake-claude-resume-miss.mjs (argv-branch) with fake-claude-argv-env.mjs
// (argv+callback-env echo). It branches on its OWN argv:
//   - A `--resume <id>` spawn (a reawaken of a purged transcript) writes the real claude resume-miss
//     signature to STDERR + exits NONZERO BEFORE reading stdin → the Session fires onResumeMiss → the
//     A3f fresh-fallback re-spawns FRESH (`--session-id`, this same binary).
//   - A `--session-id <id>` spawn (create OR the A3f fresh re-spawn) echoes each stdin user.message as an
//     assistant text block whose text is JSON {argv, cwd, configDir, callback-env} — so a test can assert
//     the FRESH-fallback re-spawn re-injected the callback token/url/parent + re-wrote the ma-peers config.
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const ri = argv.indexOf("--resume");
if (ri >= 0) {
  process.stderr.write(`No conversation found with session ID: ${argv[ri + 1] ?? "unknown"}\n`);
  process.exit(1);
}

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
