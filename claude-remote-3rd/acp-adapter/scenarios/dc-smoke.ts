// D-C GATE — a MANUAL real-`claude` smoke for the long-lived consumer (Phase C).
//
// The plan requires ONE real prompt+cancel through the long-lived query()+consumer
// before the cutover commit, because the exact long-lived + streaming-input +
// {"replay-user-messages":""} + initializationResult() shape is not covered by the
// fake-only CI. This drives createSessionRuntime with the REAL Agent SDK factory —
// no ACP wire, just the runtime — so a green run confirms:
//   1. sdk.query({ prompt: <async-iterable>, extraArgs:{replay-user-messages}, ... })
//      accepts the streaming input and the control methods exist,
//   2. initializationResult() resolves (or maps resume-not-found),
//   3. the --replay-user-messages echo comes back so the turn correlates + settles,
//   4. interrupt() + the trailing idle settle a turn "cancelled".
//
// Run (isolated config dir + cwd so it doesn't pollute the real session store):
//   CLAUDE_CONFIG_DIR=/tmp/dc-smoke-cfg \
//   bun scenarios/dc-smoke.ts
//
// NOT part of CI (spawns a real subprocess + spends credits). Reusable gate tool.

import { randomUUID } from "node:crypto";
import { createSessionRuntime } from "../src/consumer.ts";
import { createLocalQueryFactory, defaultAgentSdk } from "../src/driver/local-sdk.ts";
import { createInitialState } from "../src/reducer/state.ts";
import type { MessageIndex } from "../src/reducer/rewind.ts";
import type { TurnConnection } from "../src/turn.ts";
import type { ResolvePermission } from "../src/driver/types.ts";

const cwd = process.env.DC_SMOKE_CWD ?? "/tmp/dc-smoke-cwd";

const connection: TurnConnection = {
  async sessionUpdate() {},
  async requestPermission() {
    return { outcome: { outcome: "selected", optionId: "allow" } } as never;
  },
  async notify() {},
};
// Auto-allow any tool (a trivial prompt shouldn't need one, but be safe).
const allow: ResolvePermission = (async () => ({ behavior: "allow" })) as unknown as ResolvePermission;

function makeRuntime(sessionId: string, onSessionId?: (id: string) => void) {
  const state = createInitialState();
  state.cwd = cwd;
  const index: MessageIndex = { byAcpId: new Map(), order: [] };
  return createSessionRuntime({
    sessionId,
    cwd,
    connection,
    state,
    index,
    createQuery: createLocalQueryFactory(defaultAgentSdk),
    canUseTool: allow,
    onSessionId,
    forceCancelGraceMs: 30_000,
  });
}

function log(...a: unknown[]) {
  console.error("[dc-smoke]", ...a);
}

async function main() {
  let failed = false;

  // ---- Turn 1: a real prompt settles end_turn with usage --------------------
  log("turn 1 — real prompt");
  let reconciled: string | undefined;
  const rt1 = makeRuntime(randomUUID(), (id) => { reconciled = id; });
  try {
    const res = await rt1.submit("Reply with exactly one word: pong");
    log("turn 1 settled:", JSON.stringify(res));
    if (res.stopReason !== "end_turn") {
      log("FAIL: expected end_turn, got", res.stopReason);
      failed = true;
    }
    if (!res.usage || (res.usage.totalTokens ?? 0) <= 0) {
      log("FAIL: expected non-zero usage, got", JSON.stringify(res.usage));
      failed = true;
    }
    // F2: reconciliation must fire against real claude (else fork-after-first-prompt breaks).
    if (typeof reconciled !== "string" || reconciled.length === 0) {
      log("FAIL: onSessionId never fired — sdkSessionId would be undefined (fork regression)");
      failed = true;
    } else {
      log("reconciled sdk session_id:", reconciled);
    }
  } catch (e) {
    log("FAIL: turn 1 threw:", e);
    failed = true;
  } finally {
    await rt1.teardown();
  }

  // ---- Turn 2: cancel mid-turn settles cancelled ----------------------------
  log("turn 2 — prompt then cancel");
  const rt2 = makeRuntime(randomUUID());
  try {
    const p = rt2.submit("Count slowly from 1 to 30, one number per line, pausing between each.");
    // Let the turn get going, then cancel.
    await new Promise((r) => setTimeout(r, 2500));
    log("cancelling…");
    await rt2.cancel();
    const res = await p;
    log("turn 2 settled:", JSON.stringify(res));
    if (res.stopReason !== "cancelled") {
      log("FAIL: expected cancelled, got", res.stopReason);
      failed = true;
    }
  } catch (e) {
    log("FAIL: turn 2 threw:", e);
    failed = true;
  } finally {
    await rt2.teardown();
  }

  log(failed ? "RESULT: FAIL" : "RESULT: PASS");
  process.exit(failed ? 1 : 0);
}

void main();
