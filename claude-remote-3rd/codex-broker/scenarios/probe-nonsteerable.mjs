/**
 * probe-nonsteerable — BILLED wire probe (~$0.3). GATED on CODEX_BROKER_E2E_BILL=1.
 *
 * Confirms three wire facts the compaction plan (#1) depends on, none of which
 * are knowable from the generated schema alone:
 *
 *   1. The EXACT error envelope when `turn/steer` hits a non-steerable
 *      (compact) turn — is the `activeTurnNotSteerable` marker at
 *      error.data.codexErrorInfo, error.data.data.codexErrorInfo, or only in
 *      the message string? This decides whether the session guard reads the
 *      structured field or falls back to the message regex.
 *   2. Whether `thread/tokenUsage/updated` fires, and whether modelContextWindow
 *      comes back non-null (the opt-in threshold policy depends on it).
 *   3. Whether `thread/compacted` fires and its shape.
 *
 * Drives the RAW transport client (not CodexConnection/session) for full control
 * over the compact-turn steer race. Prints everything; asserts nothing — this is
 * a diagnostic, run once to lock the guard's field path, then kept as a $0-skip
 * doc of how the probe was done. Uses raw wire method strings (not the #1
 * protocol constants, which are not added yet) so it runs standalone.
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/probe-nonsteerable.mjs
 */
import process from "node:process";
import { connectCodex } from "../src/codex/transport.mjs";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("probe-nonsteerable: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run (~$0.3).");
  process.exit(0);
}

// Raw wire method / notification strings (probe is standalone of protocol.mjs).
const THREAD_START = "thread/start";
const TURN_START = "turn/start";
const TURN_STEER = "turn/steer";
const TURN_STARTED = "turn/started";
const COMPACT_START = "thread/compact/start";
const TOKEN_USAGE = "thread/tokenUsage/updated";
const COMPACTED = "thread/compacted";

function dump(label, obj) {
  console.log(`\n===== ${label} =====`);
  try {
    console.log(JSON.stringify(obj, Object.getOwnPropertyNames(obj ?? {}), 2));
  } catch {
    console.log(String(obj));
  }
}

// Mutable probe state, declared up front so the notification handler closes over
// stable bindings (no TDZ / var-hoisting fragility).
const state = {
  threadId: null,
  compactAsked: false,
  compactTurnId: null,
  steerFired: false,
  steerResult: null,
  steerError: null,
  tokenUsageEvents: [],
  compactedEvents: [],
};

async function run() {
  const cwd = process.cwd();
  const client = await connectCodex(cwd, {});

  client.setNotificationHandler(async (msg) => {
    const { method, params = {} } = msg;
    if (method === TOKEN_USAGE) {
      state.tokenUsageEvents.push(params);
      console.log(`[tokenUsage] total=${params?.tokenUsage?.total?.totalTokens} window=${params?.tokenUsage?.modelContextWindow}`);
    } else if (method === COMPACTED) {
      state.compactedEvents.push(params);
      console.log(`[compacted] ${JSON.stringify(params)}`);
    } else if (method === TURN_STARTED) {
      const turnId = params.turnId ?? params.turn?.id ?? null;
      // The compact turn is the one that starts AFTER we issue compact/start.
      if (state.compactAsked && !state.compactTurnId && turnId) {
        state.compactTurnId = turnId;
        state.steerFired = true;
        console.log(`[compact turn started] ${turnId} — steering it now to force the error`);
        try {
          state.steerResult = await client.request(TURN_STEER, {
            threadId: state.threadId,
            expectedTurnId: turnId,
            input: [{ type: "text", text: "steer during compact" }],
          });
        } catch (err) {
          state.steerError = err;
        }
      }
    }
  });
  client.setServerRequestHandler(async () => ({})); // auto-answer any gate so nothing wedges

  // 1) open a thread
  const startRes = await client.request(THREAD_START, {});
  state.threadId = startRes.threadId ?? startRes.thread?.id ?? null;
  console.log("threadId:", state.threadId);

  // 2) a tiny real turn so there is context to compact + a tokenUsage sample
  await client.request(TURN_START, {
    threadId: state.threadId,
    input: [{ type: "text", text: "Reply with the single word OK and nothing else." }],
  });
  await waitFor(() => state.tokenUsageEvents.length > 0, 60_000, 20_000);

  // 3) issue compact — this starts a NON-steerable compact turn
  state.compactAsked = true;
  console.log("\nissuing thread/compact/start ...");
  const compactAck = await client.request(COMPACT_START, { threadId: state.threadId });
  dump("thread/compact/start ACK", compactAck);

  // 4) give the notif handler time to catch the compact turn/started and steer it
  await waitFor(() => state.steerFired && (state.steerResult || state.steerError), 30_000, 10_000);

  // 5) report
  if (state.steerError) {
    const e = state.steerError;
    dump("STEER-DURING-COMPACT ERROR (message)", { message: e.message });
    dump("STEER ERROR .data", e.data);
    console.log("STEER ERROR .rpcCode =", e.rpcCode);
    console.log("\n--- field-path probe for activeTurnNotSteerable ---");
    const d = e.data ?? {};
    console.log("error.data.codexErrorInfo         =", JSON.stringify(d.codexErrorInfo));
    console.log("error.data.data?.codexErrorInfo   =", JSON.stringify(d.data?.codexErrorInfo));
    console.log("message regex match               =", /activeTurnNotSteerable|not steerable|non-steerable/i.test(String(e.message)));
  } else if (state.steerResult) {
    dump("STEER-DURING-COMPACT UNEXPECTEDLY SUCCEEDED", state.steerResult);
    console.log("(compact turn may have completed before the steer landed — rerun; compaction was fast)");
  } else {
    console.log("\n(no compact turn/started was caught — compaction may have run inline; steer never fired)");
  }

  console.log("\n--- tokenUsage summary ---");
  console.log("events:", state.tokenUsageEvents.length, "| any non-null modelContextWindow:",
    state.tokenUsageEvents.some((e) => e?.tokenUsage?.modelContextWindow != null));
  console.log("--- compacted summary ---");
  console.log("events:", state.compactedEvents.length, JSON.stringify(state.compactedEvents));

  await client.close();
  process.exit(0);
}

function waitFor(pred, timeoutMs, minMs = 0) {
  return new Promise((resolve) => {
    const started = Date.now();
    const iv = setInterval(() => {
      const elapsed = Date.now() - started;
      if ((pred() && elapsed >= minMs) || elapsed > timeoutMs) {
        clearInterval(iv);
        resolve();
      }
    }, 200);
  });
}

run().catch((err) => {
  console.error("probe crashed:", err);
  process.exit(1);
});
