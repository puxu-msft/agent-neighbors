#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode that returns an ERROR result on every turn.
// Drives the cloud-driver's genuine-error path (claudeToMa on {type:"result", is_error:true}
// → session.error + session.status_terminated). Used by the SDK-client session.error oracle.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  try { JSON.parse(raw); } catch { return; }
  const result = { type: "result", subtype: "error", is_error: true, result: "boom-error", stop_reason: "error" };
  process.stdout.write(JSON.stringify(result) + "\n");
});
