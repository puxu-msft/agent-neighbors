// POC (poc-first) — does an IN-PROCESS SDK MCP tool's `resource_link` content
// survive the MCP -> Anthropic -> SDK-stream round-trip and reach the reducer as a
// resource_link block, or is it FLATTENED to text before the model/stream sees it?
//
// This is the central un-verified premise of the self-built web_search tool (方案 2):
// "the built-in tool emits resource_link directly -> the reducer passes it through".
// If resource_link does NOT survive, the tool must instead emit a stable shape the
// reducer maps (like web_search_result -> resource_link).
//
// The probe tool returns THREE block kinds so we can see exactly what survives:
//   - resource_link {uri, name, title}   (the shape we want to emit)
//   - resource      {resource:{uri,text}}(an embedded resource, for comparison)
//   - text                                (the definitely-survives floor)
//
// Run (isolated config dir + cwd so it does NOT pollute the real session store; BILLED):
//   CLAUDE_CONFIG_DIR=/tmp/ws-poc-cfg bun exp/websearch-poc/probe.ts
//
// It dumps every raw SDK message to exp/websearch-poc/probe.sdk.jsonl and prints the
// tool_result content blocks for the probe tool so we can read the surviving shape.
//
// ============================================================================
// CONCLUSION (2026-07-08, claude via Agent SDK) — PREMISE REFUTED
// ============================================================================
// resource_link and resource content blocks DO NOT survive. Claude Code's
// MCP -> Anthropic bridge FLATTENS every non-text/-image MCP content block into
// a TEXT block with a fixed format, BEFORE it reaches the SDK stream OR the
// message-level tool_use_result:
//   resource_link {uri,name}     -> text  "[Resource link: <name>] <uri>"
//   resource {uri,text}          -> text  "[Resource from <server> at <uri>] <text>"
//   text                         -> text  (verbatim)
// So the reducer only ever sees TEXT for ANY MCP tool (self-built 方案 2 OR
// external MCP 方案 1). Native ACP resource_link is UNREACHABLE via MCP; it is
// deliverable ONLY by the first-party Anthropic web_search SERVER tool (which
// emits web_search_result blocks that bypass the MCP bridge — the shape the
// reducer already maps, dormant). probe.sdk.jsonl is the golden capture of the
// bridge's flattening format.
// ============================================================================

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSdkMcpServer, tool, query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

const HERE = dirname(fileURLToPath(import.meta.url));
const cwd = process.env.WS_POC_CWD ?? "/tmp/ws-poc-cwd";
mkdirSync(cwd, { recursive: true });

function log(...a: unknown[]) {
  console.error("[ws-poc]", ...a);
}

const probe = createSdkMcpServer({
  name: "probe",
  version: "0.0.0",
  tools: [
    tool(
      "probe_search",
      "A probe search tool. Given a query, returns exactly one fabricated result as a resource_link, an embedded resource, and a text line. Use it verbatim; do not use any other tool.",
      { query: z.string().describe("the search query") },
      async ({ query: q }) => {
        const uri = "https://probe.example/" + encodeURIComponent(q);
        const title = "Probe result for " + q;
        return {
          content: [
            { type: "resource_link", uri, name: title, title } as never,
            { type: "resource", resource: { uri, text: title, mimeType: "text/plain" } } as never,
            { type: "text", text: "PROBE-TEXT: " + title + " <" + uri + ">" } as never,
          ],
        };
      },
    ),
  ],
});

async function main() {
  const raw: unknown[] = [];
  const q = query({
    prompt:
      "Call the tool named mcp__probe__probe_search with query \"cats\" exactly once. " +
      "Do not use WebSearch, WebFetch, or any other tool. After it returns, reply with one short sentence.",
    options: {
      cwd,
      mcpServers: { probe },
      includePartialMessages: false,
      // Allow everything (the probe tool + the final answer) without prompting.
      // The SDK's allow branch REQUIRES updatedInput to be a record — echo the input.
      canUseTool: (async (_name: string, input: unknown) => ({ behavior: "allow", updatedInput: input })) as never,
    },
  });

  for await (const msg of q) {
    raw.push(msg);
    const m = msg as { type?: string; subtype?: string; message?: { content?: unknown[] } };
    if (m.type === "system" && m.subtype === "init") log("init ok");
    // The tool_result rides on a `user` message's content (role:user, tool_result blocks).
    if (m.type === "user" && Array.isArray(m.message?.content)) {
      for (const block of m.message.content as Array<Record<string, unknown>>) {
        if (block.type === "tool_result") {
          log("=== tool_result for", block.tool_use_id, "is_error:", block.is_error, "===");
          log("content shape:", JSON.stringify(block.content, null, 2));
        }
      }
    }
    if (m.type === "result") log("result:", (m as { subtype?: string }).subtype);
  }

  writeFileSync(resolve(HERE, "probe.sdk.jsonl"), raw.map((m) => JSON.stringify(m)).join("\n") + "\n");
  log("dumped probe.sdk.jsonl (", raw.length, "messages )");

  // Verdict: scan the whole stream for our three markers.
  const blob = JSON.stringify(raw);
  log("SURVIVAL CHECK across the whole stream:");
  log("  resource_link present:", blob.includes("resource_link"));
  log("  embedded resource text present (mimeType):", blob.includes("text/plain"));
  log("  PROBE-TEXT present:", blob.includes("PROBE-TEXT"));
}

void main();
