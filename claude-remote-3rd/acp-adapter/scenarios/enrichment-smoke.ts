// ENRICHMENT GATE — a MANUAL real-`claude` smoke for the Stage-3.2 enrichment gaps
// closed in reduce.ts: web_search_result → native ACP resource_link, and is_error
// tool-result text → plain ``` fences. These shipped with UNIT tests only (no golden
// fixture — the shapes came from the SDK types + the stock oracle). This drives the
// REAL Agent SDK so a green run confirms the mapping fires on the REAL wire, and dumps
// the captured SDK message stream so it can be committed as a golden fixture.
//
// Run (isolated config dir + cwd so it doesn't pollute the real session store; BILLED):
//   CLAUDE_CONFIG_DIR=/tmp/enrich-smoke-cfg bun scenarios/enrichment-smoke.ts
//
// NOT part of CI (spawns a real subprocess + spends credits; web_search is billed).
//
// FINDING (2026-07-08, claude 2.1.186): is_error is real-wire VERIFIED (turn B →
// test/fixtures/is-error.sdk.jsonl). web_search could NOT be captured HERE: the model DOES
// call WebSearch, but the backend rejects it — `API Error: 400 "Tool 'web_search' not
// found in provided tools"`. WebSearch is in Claude Code's tool LIST but the Agent SDK
// `query()` as our adapter calls it (createLocalQueryFactory) does not PROVISION the
// `web_search_20250305` SERVER tool in the request, so no web_search_result ever reaches
// the reducer. The resource_link mapping is correct + unit-tested but DORMANT until the
// adapter enables the web_search SERVER tool (option C — Anthropic-billed).
//
// SUPERSEDED for the general capability: the built-in web_search tool now ships (方案 2,
// docs/web-search-tool-design.md) — it delivers results as markdown TEXT via an in-process
// MCP tool (the MCP bridge flattens result blocks to text, so it does NOT use the dormant
// resource_link path above; that path stays reserved for option C). Its own real-claude
// gate is scenarios/websearch-smoke.ts. Re-run THIS smoke only to capture the resource_link
// golden if/when the Anthropic server tool is provisioned.

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createSessionRuntime } from "../src/consumer.ts";
import { createLocalQueryFactory, defaultAgentSdk, type AgentSdk } from "../src/driver/local-sdk.ts";
import { createInitialState } from "../src/reducer/state.ts";
import type { MessageIndex } from "../src/reducer/rewind.ts";
import type { TurnConnection } from "../src/turn.ts";
import type { ResolvePermission } from "../src/driver/types.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const cwd = process.env.ENRICH_CWD ?? "/tmp/enrich-smoke-cwd";

const allow: ResolvePermission = (async () => ({ behavior: "allow" })) as unknown as ResolvePermission;

function log(...a: unknown[]) {
  console.error("[enrich-smoke]", ...a);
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

/** Run one prompt through the real runtime; return the reducer frames + the raw SDK stream. */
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
  const rt = createSessionRuntime({
    sessionId: randomUUID(),
    cwd,
    connection,
    state,
    index,
    createQuery: createLocalQueryFactory(recordingSdk(sdk)),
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

/** Find tool_call_update frames + their content blocks. */
function toolUpdates(frames: Record<string, unknown>[]): Array<{ status?: string; content?: Array<{ content?: { type?: string } }> }> {
  return frames.filter((f) => f.sessionUpdate === "tool_call_update") as never;
}

async function main() {
  let failed = false;

  // ---- Turn A: web_search → resource_link -----------------------------------
  log("turn A — web search");
  let a: Awaited<ReturnType<typeof runTurn>> | undefined;
  try {
    a = await runTurn(
      "Use the web_search tool (do NOT use WebFetch) to search the web for the current weather in Tokyo right now. I need live, up-to-the-minute info you cannot know without searching. Report one search result's title and URL in one sentence.",
    );
    const links = toolUpdates(a.frames).flatMap((u) => (u.content ?? [])).filter((b) => b.content?.type === "resource_link");
    log(`web_search: ${a.sdk.filter((m) => JSON.stringify(m).includes("web_search_result")).length} web_search_result blocks in the SDK stream; ${links.length} resource_link ACP blocks emitted`);
    if (links.length === 0) {
      log("WARN: no resource_link emitted — web_search may not have fired (tool disabled / model chose not to). SDK stream dumped anyway for inspection.");
    } else {
      log("PASS-A: resource_link emitted on the real wire:", JSON.stringify(links[0]));
    }
    writeFileSync(resolve(HERE, "../test/fixtures/web-search.sdk.jsonl"), a.sdk.map((m) => JSON.stringify(m)).join("\n") + "\n");
    log("dumped web-search.sdk.jsonl (", a.sdk.length, "messages )");
  } catch (e) {
    log("FAIL: turn A threw:", e);
    failed = true;
  }

  // ---- Turn B: is_error → ``` fenced ----------------------------------------
  log("turn B — failing tool (Read a nonexistent path)");
  try {
    const b = await runTurn(
      `Use the Read tool to read the file at the absolute path /tmp/enrich-smoke-nonexistent-${randomUUID()}.txt. Just try it; report what happens in one sentence.`,
    );
    const failedUpdates = toolUpdates(b.frames).filter((u) => u.status === "failed");
    const fenced = failedUpdates.flatMap((u) => u.content ?? []).filter((bl) => {
      const t = bl.content as { type?: string; text?: string } | undefined;
      return t?.type === "text" && typeof t.text === "string" && t.text.startsWith("```\n");
    });
    log(`is_error: ${failedUpdates.length} failed tool_call_update(s); ${fenced.length} with plain-fenced text`);
    if (failedUpdates.length === 0) {
      log("WARN: no failed tool_call_update — the Read may have been auto-declined or not attempted. SDK stream dumped for inspection.");
    } else if (fenced.length === 0) {
      log("NOTE: failed update present but text not ```-fenced — inspect the shape (error may be a non-text block).");
    } else {
      log("PASS-B: is_error text ```-fenced on the real wire:", JSON.stringify(fenced[0]));
    }
    writeFileSync(resolve(HERE, "../test/fixtures/is-error.sdk.jsonl"), b.sdk.map((m) => JSON.stringify(m)).join("\n") + "\n");
    log("dumped is-error.sdk.jsonl (", b.sdk.length, "messages )");
  } catch (e) {
    log("FAIL: turn B threw:", e);
    failed = true;
  }

  log(failed ? "RESULT: FAIL (a turn threw)" : "RESULT: DONE (see PASS/WARN per turn + the dumped .sdk.jsonl)");
  process.exit(failed ? 1 : 0);
}

void main();
