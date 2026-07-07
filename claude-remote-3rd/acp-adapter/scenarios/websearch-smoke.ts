// WEB_SEARCH GATE — a MANUAL real-`claude` smoke for the built-in web_search tool
// (方案 2, design docs/web-search-tool-design.md). Drives the REAL Agent SDK with
// CLAUDE_ACP_WEB_SEARCH=builtin (DuckDuckGo) so a green run confirms the model calls
// `mcp__websearch__web_search` and its markdown result reaches the ACP frames.
//
// Run (isolated config dir + cwd so it doesn't pollute the real session store; BILLED):
//   CLAUDE_CONFIG_DIR=/tmp/ws-smoke-cfg bun scenarios/websearch-smoke.ts
//
// NOT part of CI (spawns a real subprocess + spends credits).
//
// SPLIT ASSERTION (review — don't conflate wiring with provider success):
//   (a) acceptance-1 / WIRING: a `mcp__websearch__web_search` tool_call frame reached the
//       ACP frames. This proves the tool registered + the model called it. ROBUST to a
//       blocked IP (DDG rate-limits datacenter IPs — design §5).
//   (b) best-effort / PROVIDER: that call carried non-empty markdown results. ALLOWED to be
//       empty/isError when run from a datacenter IP where DDG is blocked. Do NOT gate on it.
// Without the split the gate would be unfalsifiable from a cloud IP.

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createSessionRuntime } from "../src/consumer.ts";
import { createLocalQueryFactory, defaultAgentSdk, type AgentSdk } from "../src/driver/local-sdk.ts";
import { readWebSearchConfig } from "../src/websearch/config.ts";
import { buildWebSearchMcp } from "../src/websearch/index.ts";
import { createInitialState } from "../src/reducer/state.ts";
import type { MessageIndex } from "../src/reducer/rewind.ts";
import type { TurnConnection } from "../src/turn.ts";
import type { ResolvePermission } from "../src/driver/types.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const cwd = process.env.WS_SMOKE_CWD ?? "/tmp/ws-smoke-cwd";

// The allow branch MUST echo `updatedInput` (mirrors the real adapter's permission.ts:129
// + the PoC finding): an in-process MCP tool (mcp__*) is REJECTED at the permission layer
// if `updatedInput` is absent, so a bare `{behavior:"allow"}` would deny web_search before
// it ever runs. Echo the input so the tool actually executes.
const allow: ResolvePermission = (async (_toolName: string, input: Record<string, unknown>) => ({
  behavior: "allow",
  updatedInput: input,
})) as unknown as ResolvePermission;

function log(...a: unknown[]) {
  console.error("[ws-smoke]", ...a);
}

/** Wrap the real SDK so every message the reducer consumes is recorded (golden .sdk.jsonl). */
function recordingSdk(sink: SdkMessage[]): AgentSdk {
  return {
    ...defaultAgentSdk,
    query: ((args: Parameters<AgentSdk["query"]>[0]) => {
      const q = defaultAgentSdk.query(args);
      const origNext = q.next.bind(q);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (q as any).next = async () => {
        const r = await origNext();
        if (!r.done && r.value) sink.push(r.value as unknown as SdkMessage);
        return r;
      };
      return q;
    }) as AgentSdk["query"],
  };
}

async function runTurn(prompt: string): Promise<{ frames: Record<string, unknown>[]; sdk: SdkMessage[] }> {
  const frames: Record<string, unknown>[] = [];
  const sdk: SdkMessage[] = [];
  const connection: TurnConnection = {
    async sessionUpdate(p) {
      frames.push((p as { update: Record<string, unknown> }).update);
    },
    async requestPermission() {
      return { outcome: { outcome: "selected", optionId: "allow" } } as never;
    },
    async notify() {},
  };
  const state = createInitialState();
  state.cwd = cwd;
  const index: MessageIndex = { byAcpId: new Map(), order: [] };

  // Build the REAL builtin web_search mcpServers (DuckDuckGo) exactly as the front-ends do,
  // and thread it into the query factory — this is the wiring under test.
  const mcpServers = buildWebSearchMcp(readWebSearchConfig({ ...process.env, CLAUDE_ACP_WEB_SEARCH: "builtin" }));
  if (!mcpServers) {
    throw new Error("buildWebSearchMcp returned undefined for builtin — config/env misread");
  }

  const rt = createSessionRuntime({
    sessionId: randomUUID(),
    cwd,
    connection,
    state,
    index,
    createQuery: createLocalQueryFactory(recordingSdk(sdk), mcpServers),
    canUseTool: allow,
    forceCancelGraceMs: 30_000,
  });
  try {
    const res = await rt.submit(prompt);
    log("settled:", JSON.stringify(res.stopReason));
  } finally {
    await rt.teardown();
  }
  return { frames, sdk };
}

/** tool_call + tool_call_update frames. */
function toolFrames(frames: Record<string, unknown>[]): Record<string, unknown>[] {
  return frames.filter(
    (f) => f.sessionUpdate === "tool_call" || f.sessionUpdate === "tool_call_update",
  );
}

async function main() {
  let failed = false;

  log("turn — live web search via mcp__websearch__web_search (DuckDuckGo)");
  try {
    const t = await runTurn(
      "Use the web_search tool (the one named mcp__websearch__web_search — do NOT use WebFetch or WebSearch) " +
        "to search the web for the latest news about the Agent Client Protocol. I need live info you cannot know " +
        "without searching. Report one result's title and URL in one sentence. " +
        "If the tool returns an error, report that error in one sentence and STOP — do NOT retry.",
    );

    // (a) WIRING gate: did a mcp__websearch__web_search tool_call frame reach the ACP frames?
    const calledOurTool = toolFrames(t.frames).some((f) => JSON.stringify(f).includes("mcp__websearch__web_search"));

    // (b) PROVIDER best-effort: does a completed tool_call_update carry a markdown link (not
    // isError / not "No results")?
    const markdownHit = toolFrames(t.frames).some((f) => {
      const blob = JSON.stringify(f);
      return blob.includes("mcp__websearch__web_search") && /\]\(https?:\/\//.test(blob);
    });

    log(`(a) WIRING — mcp__websearch__web_search tool_call frame present: ${calledOurTool}`);
    log(`(b) PROVIDER (best-effort) — markdown link in the result: ${markdownHit}`);

    if (calledOurTool) {
      log("PASS-1 (acceptance-1): the built-in web_search tool registered + was called on the real wire.");
    } else {
      log("FAIL-1: no mcp__websearch__web_search tool_call frame — the tool did not register / was not called.");
      failed = true;
    }
    if (markdownHit) {
      log("PASS-2 (best-effort): the result carried markdown [title](url) — provider returned live results.");
    } else {
      log("NOTE-2 (allowed): no markdown link — likely a blocked/rate-limited IP (design §5) or the model summarized. Not a gate failure.");
    }

    writeFileSync(resolve(HERE, "../test/fixtures/websearch.sdk.jsonl"), t.sdk.map((m) => JSON.stringify(m)).join("\n") + "\n");
    log("dumped websearch.sdk.jsonl (", t.sdk.length, "messages )");
  } catch (e) {
    log("FAIL: turn threw:", e);
    failed = true;
  }

  log(failed ? "RESULT: FAIL (acceptance-1 not met or a turn threw)" : "RESULT: PASS (acceptance-1 met; see NOTE for provider best-effort)");
  process.exit(failed ? 1 : 0);
}

void main();
