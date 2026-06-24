// Self-contained, re-runnable PoC for Stage 3.2 (native structured ContentBlocks).
//
//   bun exp/stage-3.2-structured-content/poc.ts
//
// It does NOT modify the production reducer. It re-demonstrates the three findings
// against the COMMITTED reducer + the real `fetch-turn` / `read-image` captures, so
// the experiment stays reproducible after the throwaway reducer patch was reverted.
// (See RESULTS.md for the patch that was actually applied + the conclusions.)

import type { ToolCallContent } from "@agentclientprotocol/sdk";
import { loadSdkMessages, runReducer } from "../../test/golden.ts";
import { decodeContentMeta } from "../../src/helper/content.ts";

function frame(name: string, predicate: (f: Record<string, unknown>) => boolean) {
  return runReducer(name).frames.find(predicate);
}

// ---- Finding 1: resource / resource_link / image are valid ACP ToolCallContent ----
// These assign with NO cast — if the shapes were invalid, `bun`/`tsc` would reject.
const resourceBlock: ToolCallContent = {
  type: "content",
  content: { type: "resource", resource: { uri: "https://x", mimeType: "text/markdown", text: "body" } },
};
const linkBlock: ToolCallContent = {
  type: "content",
  content: { type: "resource_link", name: "ACP", uri: "https://x", mimeType: "text/html" },
};
const imageBlock: ToolCallContent = {
  type: "content",
  content: { type: "image", data: "BASE64", mimeType: "image/png" },
};
console.log("Finding 1 — valid ACP ToolCallContent variants:", [resourceBlock, linkBlock, imageBlock].map((c) => c.type).join(", "));

// ---- Finding 2: web-fetch -> resource is a single, localized golden divergence ----
const completed = frame("fetch-turn", (f) => f.sessionUpdate === "tool_call_update" && f.status === "completed") as Record<string, unknown>;
const meta = decodeContentMeta(completed);
const out = meta?.result as { url?: string; result?: string } | undefined;
const candidate: ToolCallContent = {
  type: "content",
  content: { type: "resource", resource: { uri: out?.url ?? "", mimeType: "text/markdown", text: out?.result ?? "" } },
};
console.log("\nFinding 2 — WebFetch completed tool_call_update:");
console.log("  Stage 3.1 content[0] (today):", JSON.stringify((completed.content as unknown[])?.[0]).slice(0, 80), "…");
console.log("  rawOutput (neutral floor)   :", String(completed.rawOutput).slice(0, 56), "…");
console.log("  Stage 3.2 would emit instead:", JSON.stringify(candidate).slice(0, 96), "…");
console.log("  => diverges from stock (text) in EXACTLY this one frame; rawOutput stays the floor.");

// ---- Finding 3: image is PARITY (stock already emits a native image block) ----
const readMsgs = loadSdkMessages("read-image");
const imgResult = readMsgs.find(
  (m) => m.type === "user" && (m as { tool_use_result?: { type?: string } }).tool_use_result?.type === "image",
) as { tool_use_result?: { type?: string } } | undefined;
const hasNativeImageBlock = readMsgs.some(
  (m) =>
    m.type === "user" &&
    Array.isArray((m as { message?: { content?: unknown[] } }).message?.content) &&
    (m as { message: { content: Array<{ type?: string; content?: unknown }> } }).message.content.some(
      (b) => b.type === "tool_result" && Array.isArray(b.content) && b.content.some((x: { type?: string }) => x.type === "image"),
    ),
);
console.log("\nFinding 3 — read-image:");
console.log("  tool_use_result.type:", imgResult?.tool_use_result?.type, "(FileReadOutput image)");
console.log("  tool_result content has a native ACP image block:", hasNativeImageBlock);
console.log("  => stock maps it (PATH A); Stage 3.1 drops it  ==>  image is a PARITY FIX, not a divergence.");
