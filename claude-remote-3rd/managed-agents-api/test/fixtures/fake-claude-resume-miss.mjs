#!/usr/bin/env node
// Deterministic fake of `claude` for S2 A3f (Task 4). It branches on its OWN argv:
//   - A `--resume <id>` spawn (a reawaken of a purged transcript) writes the real claude resume-miss
//     signature ("No conversation found with session ID: <id>") to STDERR and exits NONZERO, BEFORE
//     reading any stdin — mimicking a lost transcript. The Session (spawned with captureStderr:true)
//     then fires onResumeMiss → the reawaken path re-spawns FRESH + emits session.reawaken_fresh.
//   - A `--session-id <id>` spawn (create, or the A3f fresh re-spawn) behaves like fake-claude.mjs:
//     it echoes each stdin user.message as an assistant text block + a success result.
// This lets A3f be exercised at $0: one binary, argv-driven, no real claude.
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
  let text = "ok";
  try {
    const msg = JSON.parse(raw);
    const c = msg?.message?.content;
    text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? "").join("") : "ok";
  } catch {
    return;
  }
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: `echo:${text}` }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: `echo:${text}`, stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
