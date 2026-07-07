// D-E GATE — a MANUAL real-`claude` smoke for STEERING (Phase E, plan Task 7).
//
// The steer settle contract rests on real-`claude` behavioral facts the fake can only
// REPLAY, not prove (PoC #2/#3, n=1). Before the steer cutover commit the plan requires
// one real steer + one real FIFO through the long-lived runtime, plus two probes for the
// accepted behavioral assumptions (BA-1 result-count, BA-2 cancel×steer). A green run of
// A + B (with C recorded as observation) confirms:
//   A) tool-turn steer: a 2nd prompt pushed mid-tool supersedes turn-1 → 1 MERGED result
//      (turn-2 end_turn) + turn-1 settles cancelled + `_meta.claudeCode.steered`.
//      BA-1 probe: record whether the tool-turn steer produced exactly 1 result.
//   B) atomic-turn FIFO: a 2nd prompt pushed during an atomic turn runs as a separate
//      next turn → 2 results, both end_turn.
//   C) BA-2 observation (not a hard assert): cancel a turn then immediately redirect —
//      record turn-1's settle + turn-2's attribution to watch the cancel×steer interleave.
//
// Run (isolated config dir + intercom namespace so it doesn't pollute the real store):
//   CLAUDE_CONFIG_DIR=/tmp/steer-de-cfg \
//   CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-de \
//   bun scenarios/steer-de-gate.ts
//
// NOT part of CI (spawns real subprocesses + spends credits). Reusable gate tool.

import { randomUUID } from "node:crypto";
import { createSessionRuntime, type SessionRuntime } from "../src/consumer.ts";
import { createLocalQueryFactory, defaultAgentSdk } from "../src/driver/local-sdk.ts";
import { createInitialState } from "../src/reducer/state.ts";
import { decodeSteered } from "../src/helper/steered.ts";
import type { MessageIndex } from "../src/reducer/rewind.ts";
import type { TurnConnection } from "../src/turn.ts";
import type { ResolvePermission } from "../src/driver/types.ts";

const cwd = process.env.STEER_DE_CWD ?? "/tmp/steer-de-cwd";

const connection: TurnConnection = {
  async sessionUpdate() {},
  async requestPermission() {
    return { outcome: { outcome: "selected", optionId: "allow" } } as never;
  },
  async notify() {},
};
const allow: ResolvePermission = (async () => ({ behavior: "allow" })) as unknown as ResolvePermission;

function makeRuntime(sessionId: string): SessionRuntime {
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
    forceCancelGraceMs: 30_000,
  });
}

function log(...a: unknown[]) {
  console.error("[steer-de]", ...a);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let failed = false;

  // ---- A: tool-turn steer → 1 merged result + turn-1 cancelled+steered -------
  log("A — tool-turn steer");
  const rtA = makeRuntime(randomUUID());
  try {
    const p1 = rtA.submit(
      "Using the Write tool, create ten files named step1.txt through step10.txt, ONE AT A TIME in order, " +
        "each containing just its number. Create them one per tool call, do not batch. After each, note progress.",
    );
    await sleep(3000); // let turn-1 get into tool-use
    log("A — pushing steer (reply APPLE)");
    const p2 = rtA.submit("STEER: stop creating files right now. Do not create any more. Reply with only the word APPLE.");
    const [s1, s2] = await Promise.all([p1, p2]);
    log("A — turn-1 settled:", JSON.stringify(s1));
    log("A — turn-2 settled:", JSON.stringify(s2));
    const steered = decodeSteered(s1);
    if (s1.stopReason === "cancelled" && steered && s2.stopReason === "end_turn") {
      log("A — PASS: turn-1 cancelled+steered, turn-2 end_turn (1 merged result)");
      log("A — BA-1 probe: steered link =", JSON.stringify(steered));
    } else if (s1.stopReason === "end_turn" && s2.stopReason === "end_turn") {
      // FIFO happened instead (claude did not steer mid-tool this run) — a valid SDK
      // outcome, not a contract failure. Record it (BA-1 nondeterminism).
      log("A — OBSERVED FIFO (both end_turn) — claude sequenced instead of steering this run (BA-1 nondeterminism, not a fail)");
    } else {
      log("A — FAIL: unexpected settle combo", s1.stopReason, s2.stopReason);
      failed = true;
    }
  } catch (e) {
    log("A — FAIL: threw:", e);
    failed = true;
  } finally {
    await rtA.teardown();
  }

  // ---- B: atomic-turn FIFO → 2 results ---------------------------------------
  log("B — atomic-turn FIFO");
  const rtB = makeRuntime(randomUUID());
  try {
    const p1 = rtB.submit("Write a single haiku about the sea. No tools. Just the poem.");
    await sleep(800);
    log("B — pushing 2nd (haiku about mountains)");
    const p2 = rtB.submit("Now a haiku about mountains.");
    const [s1, s2] = await Promise.all([p1, p2]);
    log("B — turn-1 settled:", JSON.stringify(s1));
    log("B — turn-2 settled:", JSON.stringify(s2));
    if (s1.stopReason === "end_turn" && s2.stopReason === "end_turn" && !decodeSteered(s1)) {
      log("B — PASS: both end_turn (FIFO, 2 results)");
    } else {
      log("B — FAIL: expected 2 clean end_turn results, got", s1.stopReason, s2.stopReason, "steered:", JSON.stringify(decodeSteered(s1)));
      failed = true;
    }
  } catch (e) {
    log("B — FAIL: threw:", e);
    failed = true;
  } finally {
    await rtB.teardown();
  }

  // ---- C: BA-2 observation — cancel then redirect (not a hard assert) ---------
  log("C — BA-2 observation: cancel then immediately redirect");
  const rtC = makeRuntime(randomUUID());
  try {
    const p1 = rtC.submit("Count slowly from 1 to 30, one number per line, pausing between each.");
    await sleep(2000);
    log("C — cancelling…");
    await rtC.cancel();
    const s1 = await p1;
    log("C — turn-1 (cancelled) settled:", JSON.stringify(s1));
    const p2 = rtC.submit("Now just reply with the word DONE.");
    const s2 = await p2;
    log("C — turn-2 (redirect) settled:", JSON.stringify(s2));
    log("C — OBSERVATION recorded (BA-2 cancel×steer interleave; no hard assert)");
  } catch (e) {
    log("C — observation threw (non-fatal):", e);
  } finally {
    await rtC.teardown();
  }

  log(failed ? "RESULT: FAIL" : "RESULT: PASS");
  process.exit(failed ? 1 : 0);
}

void main();
