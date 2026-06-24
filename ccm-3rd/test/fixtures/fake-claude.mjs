#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode for tests.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  let text = "ok";
  try {
    const msg = JSON.parse(raw);
    const c = msg?.message?.content;
    text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? "").join("") : "ok";
  } catch {
    return;
  }
  if (process.env.CCM_FAKE_CRASH) { process.exit(1); }
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: `echo:${text}` }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: `echo:${text}`, stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
