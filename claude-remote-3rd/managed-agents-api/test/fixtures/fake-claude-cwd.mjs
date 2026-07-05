#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode that echoes the child's actual working
// directory. On any stdin user.message line it emits an assistant text block `cwd:<process.cwd()>`
// followed by a success result, so a test can observe which cwd the Session spawned the child in.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  try {
    JSON.parse(raw);
  } catch {
    return;
  }
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: `cwd:${process.cwd()}` }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: "done", stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
