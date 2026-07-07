// PoC #2 — does claude inject a MID-TURN pushed message at TOOL-USE boundaries
// (true "steer"), or still queue it as a separate turn (FIFO)? Turn 1 is a
// multi-step tool task (create files one at a time → several tool-use boundaries);
// ~3s in we push a steer. SIGNAL: if the STEER echo (uuid2) appears BEFORE turn 1's
// result → true mid-turn steer; if only AFTER → FIFO (no mid-turn injection).
//
// Run: CLAUDE_CONFIG_DIR=/tmp/steer-cfg bun scenarios/steer-poc2.ts

import { randomUUID } from "node:crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { Pushable } from "../src/pushable.ts";

const cwd = "/tmp/steer-cwd";
const sid = randomUUID();
const t0 = Date.now();
const ms = () => String(Date.now() - t0).padStart(5, " ");

const input = new Pushable<any>();
const uuid1 = randomUUID();
input.push({
  type: "user",
  message: {
    role: "user",
    content:
      "Using the Write tool, create ten files named step1.txt through step10.txt, ONE AT A TIME in order, each containing just its number. Create them one per tool call, do not batch. After each, briefly note progress.",
  },
  parent_tool_use_id: null,
  uuid: uuid1,
});

// Auto-allow every tool (isolated temp cwd; benign file-writes).
const canUseTool = async () => ({ behavior: "allow" as const, updatedInput: {} });

const q = query({
  prompt: input,
  options: {
    cwd,
    sessionId: sid,
    includePartialMessages: true,
    extraArgs: { "replay-user-messages": "" },
    abortController: new AbortController(),
    canUseTool: canUseTool as any,
  },
});

let steered = false;
const uuid2 = randomUUID();
setTimeout(() => {
  console.error(`[${ms()}] >>> PUSHING STEER (uuid2=${uuid2.slice(0, 8)}) — "STOP writing files, reply only APPLE"`);
  input.push({
    type: "user",
    message: { role: "user", content: "STEER: stop creating files right now. Do not create any more. Reply with only the word APPLE." },
    parent_tool_use_id: null,
    uuid: uuid2,
  });
  steered = true;
}, 3000);

let n = 0;
let resultCount = 0;
let steerEchoBeforeResult1: boolean | undefined;
let toolUsesSeen = 0;
for await (const m of q as any) {
  const uuid = (m as any).uuid;
  const isReplay = (m as any).isReplay ? " REPLAY" : "";
  const which = uuid === uuid1 ? "[=P1]" : uuid === uuid2 ? "[=STEER]" : "";
  // Log tool_use names from assistant messages.
  let extra = "";
  const content = (m as any)?.message?.content;
  if (Array.isArray(content)) {
    const tools = content.filter((b: any) => b?.type === "tool_use").map((b: any) => `${b.name}(${JSON.stringify(b.input).slice(0, 40)})`);
    if (tools.length) { extra = " TOOL:" + tools.join(","); toolUsesSeen += tools.length; }
    const txt = content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("").slice(0, 50);
    if (txt) extra += " " + JSON.stringify(txt);
  }
  if (m.type === "user" && isReplay) extra = " " + JSON.stringify(String(content).slice(0, 40));
  if (m.type === "result") extra = ` stop=${m.stop_reason}`;
  if (m.type === "user" || m.type === "assistant" || m.type === "result" || m.type === "system") {
    console.error(`[${ms()}] #${n} ${m.type}${m.subtype ? "/" + m.subtype : ""}${isReplay} ${which}${extra}`);
  }
  if (m.type === "user" && isReplay && uuid === uuid2 && steerEchoBeforeResult1 === undefined) {
    steerEchoBeforeResult1 = resultCount === 0;
    console.error(`[${ms()}] *** STEER echo observed; before turn-1 result? ${steerEchoBeforeResult1} (toolUsesSeen=${toolUsesSeen}) ***`);
  }
  if (m.type === "result") {
    resultCount++;
    console.error(`[${ms()}] === RESULT #${resultCount} (steered=${steered}, toolUses=${toolUsesSeen}) ===`);
    if (resultCount >= 2) break;
  }
  if (++n > 800 || Date.now() - t0 > 90000) break;
}
console.error(`\n[${ms()}] SUMMARY: results=${resultCount} toolUsesSeen=${toolUsesSeen} steerEchoBeforeResult1=${steerEchoBeforeResult1}`);
console.error(steerEchoBeforeResult1 ? ">>> TRUE MID-TURN STEER (injected between tool uses)" : ">>> FIFO (steer ran as a separate turn after result)");
process.exit(0);
