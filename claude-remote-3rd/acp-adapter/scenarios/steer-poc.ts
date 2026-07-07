// PoC — observe how the SDK/claude handles a MID-TURN pushed message ("steer").
// Drives the RAW sdk.query() streaming input (not our consumer) so we see the
// unfiltered message stream. Prompt 1 is a slow task; ~2.5s in we push a 2nd
// ("steer") message and log every frame (type/subtype/isReplay/session_id/text
// snippet + timing) to decide steer semantics: 1 result or 2? echoes? interrupt?
//
// Run: CLAUDE_CONFIG_DIR=/tmp/steer-cfg bun scenarios/steer-poc.ts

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
  message: { role: "user", content: "Count slowly from 1 to 20, one number per line, pausing ~300ms between each. Do not stop early." },
  parent_tool_use_id: null,
  uuid: uuid1,
});

const q = query({
  prompt: input,
  options: {
    cwd,
    sessionId: sid,
    includePartialMessages: true,
    extraArgs: { "replay-user-messages": "" },
    abortController: new AbortController(),
  },
});

let steered = false;
const uuid2 = randomUUID();
// Push the steer after a delay (once counting is underway).
setTimeout(() => {
  console.error(`[${ms()}] >>> PUSHING STEER MESSAGE (uuid2=${uuid2.slice(0, 8)})`);
  input.push({
    type: "user",
    message: { role: "user", content: "STEER: stop counting immediately and reply with just the single word BANANA." },
    parent_tool_use_id: null,
    uuid: uuid2,
  });
  steered = true;
}, 2500);

function snip(m: any): string {
  const c = m?.message?.content;
  if (typeof c === "string") return JSON.stringify(c.slice(0, 60));
  if (Array.isArray(c)) {
    const t = c.map((b: any) => (b?.type === "text" ? b.text : `<${b?.type}>`)).join("").slice(0, 60);
    return JSON.stringify(t);
  }
  if (m?.type === "stream_event") return `evt=${m?.event?.type ?? "?"}`;
  if (m?.type === "result") return `stop=${m?.stop_reason} subtype=${m?.subtype}`;
  if (m?.type === "system") return `state=${m?.state ?? ""}`;
  return "";
}

let n = 0;
let resultCount = 0;
const echoes: string[] = [];
for await (const m of q as any) {
  const uuid = (m as any).uuid;
  const isReplay = (m as any).isReplay ? " REPLAY" : "";
  const which = uuid === uuid1 ? " [=P1]" : uuid === uuid2 ? " [=STEER]" : "";
  console.error(`[${ms()}] #${n} ${m.type}${m.subtype ? "/" + m.subtype : ""}${isReplay}${which} ${snip(m)}`);
  if (m.type === "user" && isReplay) echoes.push(uuid === uuid2 ? "STEER" : uuid === uuid1 ? "P1" : "?");
  if (m.type === "result") {
    resultCount++;
    console.error(`[${ms()}] === RESULT #${resultCount} (steered=${steered}) ===`);
    // Stop after the FIRST result if no steer happened yet would be wrong; wait for
    // steer + one more result, or bail after 2 results / 60s.
    if (resultCount >= 2 || (steered && resultCount >= 1 && Date.now() - t0 > 20000)) break;
    if (resultCount >= 1 && !steered) continue;
  }
  if (++n > 400 || Date.now() - t0 > 60000) break;
}
console.error(`\n[${ms()}] SUMMARY: results=${resultCount} echoes=[${echoes.join(",")}]`);
process.exit(0);
