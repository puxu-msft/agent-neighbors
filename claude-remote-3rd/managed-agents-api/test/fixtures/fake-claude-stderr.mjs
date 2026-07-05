#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode that writes a known marker to STDERR on each stdin
// line (in addition to a normal stdout assistant+result). Lets a Session spawned with captureStderr:true
// be observed to expose the child's stderr via `lastStderr`. The marker mimics real claude's --resume
// miss ("No conversation found with session ID: <id>") that S2 A3f (Task 4) matches on after a nonzero
// exit. With captureStderr off (default) the Session inherits stderr, so this line goes to the parent
// and `lastStderr` stays empty — the byte-equivalent create-path behaviour.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  try {
    JSON.parse(raw);
  } catch {
    return;
  }
  process.stderr.write("No conversation found with session ID: fake-sess\n");
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: "ok", stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
