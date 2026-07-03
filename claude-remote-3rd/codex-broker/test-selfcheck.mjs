/**
 * test-selfcheck — tiered byte/behaviour contract guard. No billing, no real
 * codex. Exits non-zero on any failure.
 *
 *   Tier 1  pure protocol builders + capabilities (M1 guard)
 *   Tier 2  session state machine + gate lifecycle (delegates to the
 *           steer-contract scenario)
 *   (Tier 3 bus/adapter checks are added in Phase 2.)
 *
 * Run: bun test-selfcheck.mjs
 */
import { spawnSync } from "node:child_process";
import {
  BROKER_CAPABILITIES,
  turnSteerParams,
  turnStartParams,
  safeDefaultResponse,
  userInputResult,
  SERVER_REQUEST,
  isServerRequestMethod
} from "./src/codex/protocol.mjs";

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
