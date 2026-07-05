#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode that echoes the child's OWN argv (the flags the
// Session spawned it with) and its working directory. On any stdin user.message line it emits an
// assistant text block whose text is JSON `{argv:[...],cwd:"..."}`, then a success result — so a
// server-level test can observe, at a REAL spawn point, both the injected `--session-id <id>` and
// the threaded cwd. argv is process.argv.slice(2): the flags after `node <script>`.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  try {
    JSON.parse(raw);
  } catch {
    return;
  }
  const payload = JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() });
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: payload }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: "done", stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
