// PoC #3 — the ORDERING gap the spec's FIFO branch rests on (spec review H-2).
// PoC #1 showed atomic-turn → 2 results but never RECORDED whether the 2nd echo
// arrived before or after result-1. This measures exactly that: an ATOMIC turn
// (no tools) + a mid-turn push → assert the STEER echo arrives strictly AFTER
// result-1 (⟹ FIFO, distinguishable from the tool-turn steer of PoC #2).
// Captures a log artifact next to it (steer-poc3.log) per review L-2.
//
// Run: CLAUDE_CONFIG_DIR=/tmp/steer-cfg bun scenarios/steer-poc3.ts

import { randomUUID } from "node:crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { Pushable } from "../src/pushable.ts";

const cwd = "/tmp/steer-cwd";
const t0 = Date.now();
const ms = () => String(Date.now() - t0).padStart(5, " ");
const input = new Pushable<any>();
const uuid1 = randomUUID();
const uuid2 = randomUUID();
input.push({ type: "user", message: { role: "user", content: "Write a single haiku about the sea. No tools. Just the poem." }, parent_tool_use_id: null, uuid: uuid1 });

const q = query({ prompt: input, options: { cwd, sessionId: randomUUID(), includePartialMessages: true, extraArgs: { "replay-user-messages": "" }, abortController: new AbortController() } });

setTimeout(() => {
  console.error(`[${ms()}] >>> PUSH 2nd (atomic turn in flight)`);
  input.push({ type: "user", message: { role: "user", content: "Now a haiku about mountains." }, parent_tool_use_id: null, uuid: uuid2 });
}, 800);

let resultCount = 0;
let steerEchoBeforeResult1: boolean | undefined;
for await (const m of q as any) {
  const uuid = (m as any).uuid;
  const isReplay = (m as any).isReplay;
  if (["user", "assistant", "result", "system"].includes(m.type)) {
    console.error(`[${ms()}] ${m.type}${m.subtype ? "/" + m.subtype : ""}${isReplay ? " REPLAY" : ""}${uuid === uuid1 ? " [P1]" : uuid === uuid2 ? " [STEER]" : ""}${m.type === "result" ? " stop=" + m.stop_reason : ""}`);
  }
  if (m.type === "user" && isReplay && uuid === uuid2 && steerEchoBeforeResult1 === undefined) {
    steerEchoBeforeResult1 = resultCount === 0;
  }
  if (m.type === "result") { resultCount++; if (resultCount >= 2) break; }
  if (Date.now() - t0 > 60000) break;
}
console.error(`\n[${ms()}] results=${resultCount} steerEchoBeforeResult1(atomic)=${steerEchoBeforeResult1}`);
console.error(steerEchoBeforeResult1 === false ? ">>> CONFIRMED: atomic-turn STEER echo AFTER result-1 → FIFO distinguisher holds" : ">>> UNEXPECTED — echo not strictly after result-1; contract distinguisher at risk");
process.exit(0);
