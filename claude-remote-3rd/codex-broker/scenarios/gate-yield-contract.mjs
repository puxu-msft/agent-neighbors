/**
 * gate-yield-contract — $0 contract for gate-yield (Task 4 of spawn async parity).
 * The plugin NEVER auto-declines a gate: any turn hitting a gate PINS the handle (exempt
 * from the watchdog, session self-default timer cancelled) and SURFACES it (openGate +
 * push frame) for Claude/user to ll_answer. Deletes the old tier-1 gate-kill + the
 * spawn auto-decline (spec §2.4, invariant 4, AC11 a/b/c/d + 反证).
 *
 * Run: bun scenarios/gate-yield-contract.mjs
 */
import { CodexSession } from "../src/codex/session.mjs";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { METHOD, NOTIFY, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent, attachSession } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}
const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const STEER_OK = {
  [METHOD.THREAD_START]: () => ({ thread: { id: "thr_1" } }),
  [METHOD.TURN_START]: () => ({ turn: { id: "turn_1", status: "inProgress" } }),
  [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
  [METHOD.TURN_INTERRUPT]: () => ({})
};

// Direct session+handle rig with an injectable clock + captured push frames.
async function makeHandleRig(clock, opts = {}) {
  const client = new FakeCodexClient({ responses: STEER_OK });
  const session = new CodexSession(client, { gateTimeoutMs: 50 }); // short so a self-default WOULD fire if not pinned
  attachSession(client, session);
  await session.start();
  const pushed = [];
  const handle = new McpCodexHandle(session, {
    handleId: "gh", now: () => clock.t, emitPush: true,
    pushFn: (payload) => pushed.push(payload), ...opts
  });
  return { client, session, handle, pushed };
}

// Manager rig for the ll_await→answer→TURN_COMPLETED state-change flow (default clock, no watchdog).
function fakeConnector() {
  const clients = [];
  let ts = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++ts}` } }),
        [METHOD.TURN_START]: () => ({ turn: { id: "turn_x", status: "inProgress" } }),
        [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}
async function makeMgrRig() {
  const { connectFn, clients } = fakeConnector();
  const mgr = new McpCodexManager({ cwd: "/repo", connectFn });
  const { handle: h } = await mgr.start({});
  const handle = mgr.handles.get(h);
  const client = clients[clients.length - 1];
  const tid = handle.threadId;
  const emit = (m, p) => client.emitNotification(m, { threadId: tid, ...p });
  const gate = (id) => client.emitServerRequest(id, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId: tid, path: "z.ts" });
  return { mgr, h, handle, client, emit, gate };
}
// Spawn-path rig (real manager.spawn: registers the death-backstop timer + completion listener)
// with captured push frames — for the gate-yield ∩ death-backstop integration seam.
async function makeSpawnRig() {
  const { connectFn, clients } = fakeConnector();
  const frames = [];
  const mgr = new McpCodexManager({ cwd: "/repo", connectFn });
  mgr.notify = (msg) => frames.push({ msg });
  const clientFor = (tid) => clients.find((c) => c.sent.some((s) => s.params?.threadId === tid)) ?? clients[clients.length - 1];
  return { mgr, clients, frames, clientFor };
}

async function run() {
  const WD = { stalePollMs: 1000, turnStalledMs: 2000 };

  // ---- gate-close unifies session + handle state on successful interrupt ----------------------
  {
    const clock = { t: 1_000_000 };
    const { client, session, handle } = await makeHandleRig(clock);
    await handle.send("success interrupt gate");
    client.emitNotification(NOTIFY.TURN_STARTED, { turnId: "turn_1" });
    const gateP = client.emitServerRequest(801, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "success.ts" });
    handle.poll();
    handle.reapMode = "after-completion";
    check("gate-close success precondition: both layers pinned", session.gates.size === 1 && handle.gates.size === 1 && handle.gatedPinned === true);
    await handle.interrupt();
    check("successful interrupt clears session and handle gate state", session.gates.size === 0 && handle.gates.size === 0 && handle.openGate == null && handle.gatedPinned === false);
    check("successful interrupt gate resolves safe-default decline", (await gateP)?.decision === "decline");
    check("successful interrupt poll does not replay phantom gate", !handle.poll().some((event) => event.kind === "requires-action"));
    check("successful interrupt phantom pin no longer blocks reap", handle.gatedPinned === false && handle.isReapEligible(handle.completedAt + 60_000, 60_000) === true);
  }

  // ---- failed interrupt also closes target gates while preserving active turn for W8 retry -----
  {
    const clock = { t: 1_000_000 };
    const responses = { ...STEER_OK, [METHOD.TURN_INTERRUPT]: () => { throw new Error("interrupt failed"); } };
    const { client, session, handle } = await makeHandleRig(clock, { });
    client.responses = responses;
    await handle.send("failed interrupt gate");
    client.emitNotification(NOTIFY.TURN_STARTED, { turnId: "turn_1" });
    const gateP = client.emitServerRequest(802, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "failed.ts" });
    const activeBefore = session.activeTurnId;
    let failed = false;
    try { await handle.interrupt(); } catch { failed = true; }
    check("failed interrupt precondition: RPC failed and active turn retained", failed && session.activeTurnId === activeBefore);
    check("failed interrupt clears session and handle gate state", session.gates.size === 0 && handle.gates.size === 0 && handle.openGate == null && handle.gatedPinned === false);
    check("failed interrupt gate resolves safe-default decline", (await gateP)?.decision === "decline");
    check("failed interrupt poll does not replay phantom gate", !handle.poll().some((event) => event.kind === "requires-action"));
  }

  // ---- multiple gates on one target turn all close together -----------------------------------
  {
    const clock = { t: 1_000_000 };
    const { client, session, handle } = await makeHandleRig(clock);
    await handle.send("multi gates");
    client.emitNotification(NOTIFY.TURN_STARTED, { turnId: "turn_1" });
    const p1 = client.emitServerRequest(803, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "one.ts" });
    const p2 = client.emitServerRequest(804, SERVER_REQUEST.COMMAND_EXECUTION_APPROVAL, { command: "true" });
    check("multi-gate precondition: both layers hold two gates", session.gates.size === 2 && handle.gates.size === 2);
    await handle.interrupt();
    check("interrupt closes every gate owned by target turn", session.gates.size === 0 && handle.gates.size === 0 && handle.gatedPinned === false);
    check("all target-turn gates resolve decline", (await p1)?.decision === "decline" && (await p2)?.decision === "decline");
  }

  // ---- turn-scoped close preserves gates owned by another turn --------------------------------
  {
    const clock = { t: 1_000_000 };
    const { client, session, handle } = await makeHandleRig(clock);
    await handle.send("cross-turn gates");
    client.emitNotification(NOTIFY.TURN_STARTED, { turnId: "turn_1" });
    const oldP = client.emitServerRequest(805, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "old.ts" });
    // Build an explicit mixed-turn fixture. Session now rejects a stale started while turn 1 is
    // active, so set the synthetic second owner directly rather than relying on an impossible wire overwrite.
    session.activeTurnId = "turn_2";
    handle.registerTurn("turn_2");
    const newP = client.emitServerRequest(806, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "new.ts" });
    session._rejectGatesForTurn("turn_1", "test target close");
    check("cross-turn close removes only target owner in both layers", session.gates.size === 1 && handle.gates.size === 1 && handle.gatedPinned === true);
    check("cross-turn close surfaces remaining turn gate", handle.openGate != null && [...handle.gates.values()][0]?.turnId === "turn_2");
    check("target turn gate resolves decline", (await oldP)?.decision === "decline");
    const remainingId = handle.openGate.gate_id;
    check("other-turn gate remains normally answerable", handle.answer(remainingId, "approve")?.ok === true && (await newP)?.decision === "accept");
  }

  // ---- AC11(a): distilled turn hits gate -> pushed + pinned; watchdog does NOT kill --
  {
    const clock = { t: 1_000_000 };
    const { client, handle, pushed } = await makeHandleRig(clock);
    handle.backgroundTurn = true;
    await handle.send("go");
    client.emitNotification(NOTIFY.TURN_STARTED, { turnId: "t1", turn: { id: "t1" } });
    const gateP = client.emitServerRequest(200, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/a.ts" });
    check("AC11a gate is surfaced as openGate (not declined)", handle.openGate && handle.openGate.action === "approval");
    check("AC11a a gate push frame is emitted (surface, not swallowed)", pushed.some((p) => p.reason === "gate"));
    check("AC11a handle is pinned (gatedPinned)", handle.gatedPinned === true);
    // advance the watchdog WELL past stalePollMs, several ticks, with the gate open:
    clock.t += 10_000;
    handle.watchdogTick(clock.t, WD);
    clock.t += 10_000;
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("AC11a 反证: watchdog did NOT interrupt a pinned gate (tier-1 gate-kill deleted)", !lastSent(client, METHOD.TURN_INTERRUPT));
    check("AC11a 反证: the gate is STILL open (never auto-declined)", handle.gates.size === 1 && handle.openGate != null);
    // pin cancels the session self-default: wait > gateTimeoutMs and confirm no decline.
    await settle(80);
    let declined = false;
    gateP.then((r) => { if (r?.decision === "decline") declined = true; }).catch(() => {});
    await settle(0);
    check("AC11a 反证: pinned gate did NOT self-default after gateTimeoutMs", declined === false && handle.gates.size === 1);
  }

  // ---- AC11 反证 (non-vacuous tier-0): a RAW (non-background) gated turn is watchdog-exempt
  //      via gatedPinned ALONE. Isolates the tier-0 gate-yield exemption from the backgroundTurn
  //      one (a background gated turn would be exempt anyway via backgroundTurn — this proves
  //      gatedPinned is load-bearing on its own; deleting the tier-0 guard red-lines THIS check). --
  {
    const clock = { t: 1_000_000 };
    const { client, handle } = await makeHandleRig(clock);
    await handle.send("raw work"); // RAW turn — backgroundTurn stays FALSE
    client.emitNotification(NOTIFY.TURN_STARTED, { turnId: "turn_raw", turn: { id: "turn_raw" } });
    void client.emitServerRequest(700, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "r.ts" });
    check("反证 precondition: raw gated turn (backgroundTurn false, gatedPinned true)", handle.backgroundTurn === false && handle.gatedPinned === true);
    clock.t += 10_000; // unattended + turnLong under WD (stale 1000, stalled 2000)
    handle.watchdogTick(clock.t, { stalePollMs: 1000, turnStalledMs: 2000 });
    await settle();
    check("反证: a RAW gated turn is watchdog-exempt via gatedPinned ALONE (not interrupted)", !lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // ---- AC11(b): ll_await on pinned gate -> gated; answer(approve) -> turn resumes -> completed
  {
    const { mgr, h, handle, emit, gate } = await makeMgrRig();
    await handle.send("do a thing");
    emit(NOTIFY.TURN_STARTED, { turnId: "turn_x", turn: { id: "turn_x" } });
    gate(300);
    const gatedId = handle.openGate?.gate_id;
    const r1 = await mgr.await(h, 5000);
    check("AC11b await on pinned gate returns gated", r1.status === "gated" && r1.gate_id === gatedId);
    // answer approve -> clears the gate -> then ll_await observes the accepted completion state transition.
    const ans = mgr.answer(h, gatedId, "approve");
    check("AC11b ll_answer(approve) resolves the gate", ans.ok === true);
    check("AC11b answering clears openGate/gatedPinned", handle.openGate == null && handle.gatedPinned === false);
    const completedWait = mgr.await(h, 5000);
    emit(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: "resumed-and-done" } });
    emit(NOTIFY.TURN_COMPLETED, { turnId: "turn_x", turn: { id: "turn_x" } });
    const r2 = await completedWait;
    check("AC11b after answer ll_await returns the idle state without distilled text", r2.status === "idle" && r2.change === "turn-completed" && r2.text === undefined);
    await mgr.stop(h);
  }

  // ---- AC11(c): a RAW (ll_send) turn hits gate -> same surface, answerable ---------
  {
    const { mgr, h, handle, gate } = await makeMgrRig();
    await handle.send("raw work"); // raw turn, NOT distilled
    gate(400);
    check("AC11c raw turn gate is surfaced (openGate set, not declined)", handle.openGate != null && handle.gatedPinned === true);
    const gid = handle.openGate.gate_id;
    const ans = mgr.answer(h, gid, "approve");
    check("AC11c raw turn gate is answerable", ans.ok === true);
    check("AC11c backgroundTurn stays false for the raw turn", handle.backgroundTurn === false);
    await mgr.stop(h);
  }

  // ---- AC11(d): no gate raised (approval_policy:never pass-through) -> turn completes --
  {
    const { mgr, h, handle, emit } = await makeMgrRig();
    await handle.send("autonomous");
    emit(NOTIFY.TURN_STARTED, { turnId: "turn_x", turn: { id: "turn_x" } });
    const completedWait = mgr.await(h, 5000);
    emit(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: "no-gate-needed" } });
    emit(NOTIFY.TURN_COMPLETED, { turnId: "turn_x", turn: { id: "turn_x" } });
    check("AC11d no gate raised -> no openGate, turn completed", handle.openGate == null);
    const r = await completedWait;
    check("AC11d ll_await returns the idle state, not the completion body", r.status === "idle" && r.change === "turn-completed" && r.text === undefined);
    await mgr.stop(h);
  }

  // ---- AC11a integration (gate-yield ∩ death-backstop): a REAL manager.spawn pinned on a gate
  //      past timeout_ms is NOT interrupted and pushes NO spurious timeout frame (a gate does not
  //      clear activeTurnId, so the death-backstop must honor gatedPinned). Seam T4 × T5/T6. -----
  {
    const { mgr, frames, clientFor } = await makeSpawnRig();
    const r = await mgr.spawn({ prompt: "gated work", timeout_ms: 20 }); // short death-backstop
    const handle = mgr.handles.get(r.handle);
    const client = clientFor(r.thread_id);
    client.emitServerRequest(500, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId: r.thread_id, path: "z.ts" });
    check("AC11a seam precondition: spawn is pinned on a gate (activeTurnId still set)", handle.gatedPinned === true && handle.session.activeTurnId != null);
    await settle(50); // let the 20ms death-backstop timer fire
    check("AC11a seam: pinned gate past timeout_ms is NOT interrupted (death-backstop honors gatedPinned)", !lastSent(client, METHOD.TURN_INTERRUPT));
    check("AC11a seam: NO spurious timeout frame for a pinned gate", !frames.some((f) => /timeout/i.test(f.msg)));
    check("AC11a seam: the gate is still open after timeout_ms", handle.gatedPinned === true && handle.openGate != null);
    await mgr.stop(r.handle);
  }

  if (failures) { console.log(`\nFAIL: ${failures} check(s)`); process.exit(1); }
  console.log("\nPASS");
}

run();
