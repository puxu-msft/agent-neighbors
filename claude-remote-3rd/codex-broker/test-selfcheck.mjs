/**
 * test-selfcheck — tiered byte/behaviour contract guard. No billing, no real
 * codex. Exits non-zero on any failure.
 *
 *   Tier 1  pure protocol builders + capabilities (M1 guard)
 *   Tier 2  session state machine + gate lifecycle (delegates to the
 *           steer-contract scenario)
 *   Tiers 3–29 cover the integrated broker, MCP, async, and category contracts.
 *
 * Run: bun test-selfcheck.mjs
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BROKER_CAPABILITIES,
  turnSteerParams,
  turnStartParams,
  safeDefaultResponse,
  userInputResult,
  SERVER_REQUEST,
  isServerRequestMethod
} from "./src/codex/protocol.mjs";
import { classifyServerRequest, ACTION } from "./src/codex/events.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

// ---- Tier 1: protocol purity + capabilities --------------------------------

console.log("Tier 1 — protocol builders + capabilities");

check("experimentalApi is true (gates turn/steer)", BROKER_CAPABILITIES.experimentalApi === true);
check(
  "optOutNotificationMethods is empty (no delta-stream loss — plan M1)",
  Array.isArray(BROKER_CAPABILITIES.optOutNotificationMethods) &&
    BROKER_CAPABILITIES.optOutNotificationMethods.length === 0
);

check(
  "turn/steer builder requires expectedTurnId",
  (() => {
    try {
      turnSteerParams({ threadId: "t", input: "x" });
      return false;
    } catch {
      return true;
    }
  })()
);

check(
  "turn/steer builder normalizes string input to text UserInput",
  turnSteerParams({ threadId: "t", expectedTurnId: "u", input: "hi" }).input[0].text === "hi"
);

check(
  "turn/start omits optional overrides when absent",
  (() => {
    const p = turnStartParams({ threadId: "t", input: "x" });
    return !("cwd" in p) && !("sandboxPolicy" in p) && !("approvalPolicy" in p);
  })()
);

check(
  "turn/start passes through cwd/sandbox/approval overrides",
  (() => {
    const p = turnStartParams({
      threadId: "t",
      input: "x",
      cwd: "/repo",
      sandboxPolicy: { type: "workspaceWrite" },
      approvalPolicy: "on-request"
    });
    return p.cwd === "/repo" && p.sandboxPolicy.type === "workspaceWrite" && p.approvalPolicy === "on-request";
  })()
);

check("all five server-request methods classified", [
  SERVER_REQUEST.COMMAND_EXECUTION_APPROVAL,
  SERVER_REQUEST.FILE_CHANGE_APPROVAL,
  SERVER_REQUEST.PERMISSIONS_APPROVAL,
  SERVER_REQUEST.TOOL_REQUEST_USER_INPUT,
  SERVER_REQUEST.MCP_ELICITATION
].every(isServerRequestMethod));

check("approval safe default is decline (continues turn, not cancel)", safeDefaultResponse(SERVER_REQUEST.FILE_CHANGE_APPROVAL).decision === "decline");
check("permissions safe default grants nothing", Object.keys(safeDefaultResponse(SERVER_REQUEST.PERMISSIONS_APPROVAL).permissions).length === 0);
check("user-input safe default has empty answers", Object.keys(safeDefaultResponse(SERVER_REQUEST.TOOL_REQUEST_USER_INPUT).answers).length === 0);
check("elicitation safe default declines", safeDefaultResponse(SERVER_REQUEST.MCP_ELICITATION).action === "decline");

check(
  "userInputResult wraps answers into {answers:[...]}",
  userInputResult({ q1: ["a", "b"] }).answers.q1.answers.length === 2
);

// permissions is a distinct neutral action (not folded into APPROVAL) so the
// relationship answers it with a { permissions } envelope, not { decision } (M1);
// user-input keys by the real question id, not a literal "answer" (M2).
check(
  "permissions gate classifies to its own neutral action (M1)",
  classifyServerRequest({ id: 1, method: SERVER_REQUEST.PERMISSIONS_APPROVAL, params: {} }).actionType === ACTION.PERMISSIONS
);
check(
  "command/file approval classifies to approval action",
  classifyServerRequest({ id: 2, method: SERVER_REQUEST.FILE_CHANGE_APPROVAL, params: {} }).actionType === ACTION.APPROVAL
);
check(
  "requires-action descriptor carries raw params (for question ids — M2)",
  Array.isArray(
    classifyServerRequest({ id: 3, method: SERVER_REQUEST.TOOL_REQUEST_USER_INPUT, params: { questions: [{ id: "q7" }] } }).raw.questions
  )
);

// C1=D1-A is a supported-topology contract, not a product-code workaround.
// Guard semantic anchors instead of freezing prose: every live broker surface must name subagent + pull and the top-level/routing-wall limitation within one bounded paragraph/string.
const semanticWindow = (text) => String(text).split(/\n\s*\n|\n(?=#{1,6}\s)/).some((part) => {
  const normalized = part.toLowerCase();
  return /pull/.test(normalized) && /subagent|子代理/.test(normalized) && /top[- ]level|顶层|routing wall|routing-wall|路由墙/.test(normalized);
});
const brokerDocSurfaces = [
  ["MCP server instructions", join(import.meta.dir, "src/mcp/_build-server.mjs")],
  ["broker README", join(import.meta.dir, "README.md")]
];
for (const [label, path] of brokerDocSurfaces) {
  check(`${label} preserves subagent pure-pull + top-level channel routing-wall semantics`, semanticWindow(readFileSync(path, "utf8")));
}
const toolSource = readFileSync(join(import.meta.dir, "src/mcp/tools.mjs"), "utf8");
for (const tool of ["ll_poll", "ll_recv_mode", "poll", "recv"]) {
  const start = toolSource.indexOf(`name: "${tool}"`);
  const end = toolSource.indexOf("handler:", start);
  check(`${tool} description preserves subagent pull + top-level channel routing-wall semantics`, start >= 0 && end > start && semanticWindow(toolSource.slice(start, end)));
}

// ---- Tier 2: session state machine (delegate to scenario) ------------------

console.log("\nTier 2 — session state machine + gate lifecycle");
const scen = spawnSync("bun", ["scenarios/steer-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(scen.stdout ?? ""));
if (scen.stderr) process.stderr.write(scen.stderr);
check("steer-contract scenario passes", scen.status === 0);

// ---- Tier 3: bus port + adapters ------------------------------------------

console.log("\nTier 3 — bus port + adapters");
const busScen = spawnSync("bun", ["scenarios/bus-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(busScen.stdout ?? ""));
if (busScen.stderr) process.stderr.write(busScen.stderr);
check("bus-contract scenario passes", busScen.status === 0);

// ---- Tier 4: subagent relationship (bidirectional loop) --------------------

console.log("\nTier 4 — subagent relationship");
const subScen = spawnSync("bun", ["scenarios/subagent-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(subScen.stdout ?? ""));
if (subScen.stderr) process.stderr.write(subScen.stderr);
check("subagent-contract scenario passes", subScen.status === 0);

// ---- Tier 5: real IntercomBus wire (Redis-gated; skips at $0) --------------

console.log("\nTier 5 — real IntercomBus wire (Redis-gated)");
const rtScen = spawnSync("bun", ["scenarios/intercom-roundtrip.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(rtScen.stdout ?? ""));
if (rtScen.stderr) process.stderr.write(rtScen.stderr);
check("intercom-roundtrip passes or skips", rtScen.status === 0);

// ---- Tier 6: CodexConnection multi-session pool ----------------------------

console.log("\nTier 6 — connection pool (multi-session fan-out)");
const poolScen = spawnSync("bun", ["scenarios/pool-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(poolScen.stdout ?? ""));
if (poolScen.stderr) process.stderr.write(poolScen.stderr);
check("pool-contract scenario passes", poolScen.status === 0);

// ---- Tier 7: thread-registry SQLite store ----------------------------------

console.log("\nTier 7 — thread-registry store (persistence + corrupt-quarantine)");
const storeScen = spawnSync("bun", ["scenarios/store-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(storeScen.stdout ?? ""));
if (storeScen.stderr) process.stderr.write(storeScen.stderr);
check("store-contract scenario passes", storeScen.status === 0);

// ---- Tier 8: boot-resume reconciliation ------------------------------------

console.log("\nTier 8 — boot-resume reconcile + session-before-RPC attach seam");
for (const scenario of ["resume-contract.mjs", "resume-pre-attach-contract.mjs"]) {
  const result = spawnSync("bun", [`scenarios/${scenario}`], { cwd: import.meta.dir, encoding: "utf8" });
  process.stdout.write(indent(result.stdout ?? ""));
  if (result.stderr) process.stderr.write(result.stderr);
  check(`${scenario} scenario passes`, result.status === 0);
}

// ---- Tier 9: peer relationship (multi-parent, per-thread isolation) --------

console.log("\nTier 9 — peer relationship (multi-parent isolation + cap)");
const peerScen = spawnSync("bun", ["scenarios/peer-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(peerScen.stdout ?? ""));
if (peerScen.stderr) process.stderr.write(peerScen.stderr);
check("peer-contract scenario passes", peerScen.status === 0);

// ---- Tier 10: broker orchestration (restart-resume + peer eviction) --------

console.log("\nTier 10 — broker orchestration (stable-sid restart-resume + eviction)");
const restartScen = spawnSync("bun", ["scenarios/broker-restart.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(restartScen.stdout ?? ""));
if (restartScen.stderr) process.stderr.write(restartScen.stderr);
check("broker-restart scenario passes", restartScen.status === 0);

// ---- Tier 11: transport close lifecycle (SIGKILL escalation, no orphan) -----

console.log("\nTier 11 — transport close lifecycle (graceful teardown, no orphan)");
const closeScen = spawnSync("bun", ["scenarios/close-lifecycle.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(closeScen.stdout ?? ""));
if (closeScen.stderr) process.stderr.write(closeScen.stderr);
check("close-lifecycle scenario passes", closeScen.status === 0);

// ---- Tier 12: thread naming (alias round-trip to app-server) ----------------

console.log("\nTier 12 — thread naming (thread/name/set alias round-trip)");
const nameScen = spawnSync("bun", ["scenarios/name-set-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(nameScen.stdout ?? ""));
if (nameScen.stderr) process.stderr.write(nameScen.stderr);
check("name-set-contract scenario passes", nameScen.status === 0);

// ---- Tier 13: context compaction (observe + steerability guard) -------------

console.log("\nTier 13 — context compaction (tokenUsage/compacted + non-steerable guard)");
const compactScen = spawnSync("bun", ["scenarios/compact-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(compactScen.stdout ?? ""));
if (compactScen.stderr) process.stderr.write(compactScen.stderr);
check("compact-contract scenario passes", compactScen.status === 0);

// ---- Tier 14: connection live-death (clean-exit + opt-in reconnect) ----------

console.log("\nTier 14 — connection live-death (clean-exit stops beat/poll; reconnect rebuilds)");
const deathScen = spawnSync("bun", ["scenarios/connection-death.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(deathScen.stdout ?? ""));
if (deathScen.stderr) process.stderr.write(deathScen.stderr);
check("connection-death scenario passes", deathScen.status === 0);

// ---- Tier 15: MCP face — per-handle direct-drive translator ----------------

console.log("\nTier 15 — MCP handle (direct-drive buffer/cursor + structured gates)");
const mcpHandleScen = spawnSync("bun", ["scenarios/mcp-handle-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(mcpHandleScen.stdout ?? ""));
if (mcpHandleScen.stderr) process.stderr.write(mcpHandleScen.stderr);
check("mcp-handle-contract scenario passes", mcpHandleScen.status === 0);

// ---- Tier 16: MCP face — handle manager + tool surface ---------------------

console.log("\nTier 16 — MCP manager (lazy spawn, isolation, task-scoped teardown, death, tools)");
const mcpToolsScen = spawnSync("bun", ["scenarios/mcp-tools-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(mcpToolsScen.stdout ?? ""));
if (mcpToolsScen.stderr) process.stderr.write(mcpToolsScen.stderr);
check("mcp-tools-contract scenario passes", mcpToolsScen.status === 0);

// ---- Tier 17: MCP server wiring (tool registration + async reaper) ---------

console.log("\nTier 17 — MCP server wiring (final 17-tool registration, zod schema, teardown-before-exit)");
const mcpServerScen = spawnSync("bun", ["scenarios/mcp-server-smoke.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(mcpServerScen.stdout ?? ""));
if (mcpServerScen.stderr) process.stderr.write(mcpServerScen.stderr);
check("mcp-server-smoke scenario passes", mcpServerScen.status === 0);

// ---- Tier 18: durable label->thread registry (per-sid files, resolve, prune) --

console.log("\nTier 18 — MCP label registry (per-sid files, resume-by-label resolve, ambiguity, prune, age-cap)");
const labelRegScen = spawnSync("bun", ["scenarios/label-registry-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(labelRegScen.stdout ?? ""));
if (labelRegScen.stderr) process.stderr.write(labelRegScen.stderr);
check("label-registry-contract scenario passes", labelRegScen.status === 0);

// ---- Tier 19: server-initiated push nudges (capability + wire + opt-in + debounce) --

console.log("\nTier 19 — MCP push nudges (real McpServer capability + capturing transport, opt-in, best-effort, debounce)");
const pushScen = spawnSync("bun", ["scenarios/push-nudge-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(pushScen.stdout ?? ""));
if (pushScen.stderr) process.stderr.write(pushScen.stderr);
check("push-nudge-contract scenario passes", pushScen.status === 0);

// ---- Tier 20: push body carriage (formatBody + real-server body-push + water-mark dedup) --

console.log("\nTier 20 — MCP push body (PUSH_BODY carriage, real McpServer body-push, truncation, water-mark dedup)");
const pushBodyScen = spawnSync("bun", ["scenarios/push-body-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(pushBodyScen.stdout ?? ""));
if (pushBodyScen.stderr) process.stderr.write(pushBodyScen.stderr);
check("push-body-contract scenario passes", pushBodyScen.status === 0);

// ---- Tier 21: category-driven push eligibility -----------------------------

console.log("\nTier 21 — MCP unified category-driven push (10 categories, filtering, mode timing)");
for (const scenario of ["push-filter-contract.mjs", "push-event-contract.mjs"]) {
  const result = spawnSync("bun", [`scenarios/${scenario}`], { cwd: import.meta.dir, encoding: "utf8" });
  process.stdout.write(indent(result.stdout ?? ""));
  if (result.stderr) process.stderr.write(result.stderr);
  check(`${scenario} scenario passes`, result.status === 0);
}

// ---- Tier 22: request_user_input unlock (feature dotted-key passthrough + env-default fallback) --

console.log("\nTier 22 — QA unlock (features.default_mode_request_user_input passthrough + userConfig empty-string fallback)");
const qaUnlockScen = spawnSync("bun", ["scenarios/qa-unlock-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(qaUnlockScen.stdout ?? ""));
if (qaUnlockScen.stderr) process.stderr.write(qaUnlockScen.stderr);
check("qa-unlock-contract scenario passes", qaUnlockScen.status === 0);

// ---- Tier 23: spawn distill accumulator (two-slot no-loss + ring-feed-all) --

console.log("\nTier 23 — spawn distill accumulator (two-slot no-loss, ring fed for distilled turn, per-turn arm)");
const spawnAccScen = spawnSync("bun", ["scenarios/spawn-accumulator-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(spawnAccScen.stdout ?? ""));
if (spawnAccScen.stderr) process.stderr.write(spawnAccScen.stderr);
check("spawn-accumulator-contract scenario passes", spawnAccScen.status === 0);

// ---- Tier 24: ll_await state-change semantics --------------------------------

console.log("\nTier 24 — ll_await state changes (accepted lifecycle, expected-turn filter, gate/death, no conclusion)");
const awaitScen = spawnSync("bun", ["scenarios/ll-await-statechange-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(awaitScen.stdout ?? ""));
if (awaitScen.stderr) process.stderr.write(awaitScen.stderr);
check("ll-await-statechange-contract scenario passes", awaitScen.status === 0);

// ---- Tier 25: gate-yield (delete auto-decline, pin + surface, answerable, 反证) --

console.log("\nTier 25 — gate-yield (never auto-decline: pin + surface gate to Claude, watchdog does not kill, answerable)");
const gateYieldScen = spawnSync("bun", ["scenarios/gate-yield-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(gateYieldScen.stdout ?? ""));
if (gateYieldScen.stderr) process.stderr.write(gateYieldScen.stderr);
check("gate-yield-contract scenario passes", gateYieldScen.status === 0);

// ---- Tier 26: spawn pure-async (immediate handle, no waitForIdle, push completion, interleave, busy) --

console.log("\nTier 26 — spawn async (immediate {handle,running}, non-blocking proof, completion frame, spawn({handle})/busy/category push)");
const spawnAsyncScen = spawnSync("bun", ["scenarios/spawn-async-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(spawnAsyncScen.stdout ?? ""));
if (spawnAsyncScen.stderr) process.stderr.write(spawnAsyncScen.stderr);
check("spawn-async-contract scenario passes", spawnAsyncScen.status === 0);

// ---- Tier 27: graceful reclaim (completion-collected gate, grace, de-duplication, resume) --

console.log("\nTier 27 — reclaim (reapMode, completion-collected gate + grace, death-timer clear, seq dedupe, interrupt-finalize, resume-back)");
const reclaimScen = spawnSync("bun", ["scenarios/reclaim-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(reclaimScen.stdout ?? ""));
if (reclaimScen.stderr) process.stderr.write(reclaimScen.stderr);
check("reclaim-contract scenario passes", reclaimScen.status === 0);

// ---- Tier 28: MAX_HANDLES default 1024 (env-unset code fallback + >8 handles, AC14) --

console.log("\nTier 28 — MAX_HANDLES default 1024 (env-unset code fallback; >8 handles no longer capped)");
const maxHandlesScen = spawnSync("bun", ["scenarios/max-handles-contract.mjs"], { cwd: import.meta.dir, encoding: "utf8" });
process.stdout.write(indent(maxHandlesScen.stdout ?? ""));
if (maxHandlesScen.stderr) process.stderr.write(maxHandlesScen.stderr);
check("max-handles-contract scenario passes", maxHandlesScen.status === 0);

// ---- Tier 29: output categories + high-level compositions ---------------------

console.log("\nTier 29 — output categories and high-level tool compositions");
for (const scenario of ["events-category-contract.mjs", "message-text-split-contract.mjs", "ring-filter-contract.mjs", "accumulator-text-contract.mjs", "accumulator-generalized-contract.mjs", "manager-filter-passthrough-contract.mjs", "completion-per-turn-contract.mjs", "recv-mode-contract.mjs", "ll-status-contract.mjs", "highlevel-tools-contract.mjs", "presentation-block-contract.mjs"]) {
  const result = spawnSync("bun", [`scenarios/${scenario}`], { cwd: import.meta.dir, encoding: "utf8" });
  process.stdout.write(indent(result.stdout ?? ""));
  if (result.stderr) process.stderr.write(result.stderr);
  check(`${scenario} scenario passes`, result.status === 0);
}

function indent(text) {
  return text
    .split("\n")
    .map((l) => (l ? `    ${l}` : l))
    .join("\n");
}

console.log(
  failures === 0
    ? "\nSELF-CONSISTENCY: PASS — not a real-codex test; see scenarios/e2e-subagent.mjs for the billed E2E."
    : `\nFAIL: ${failures} check(s)`
);
process.exit(failures === 0 ? 0 : 1);
