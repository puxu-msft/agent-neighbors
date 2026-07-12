/**
 * await-contract — $0 manager/handle contract for await (Task 3 of spawn
 * async parity). Builds a real McpCodexManager over a fake connector, drives real
 * codex notifications, and exercises every await branch.
 *
 * Timer seam (M1): the attach window uses a SHORT REAL timeout (not a manual clock) —
 * mirrors the precedent in mcp-handle-contract's waitForIdle({timeoutMs:5}).
 *
 * Covers: AC2, AC3, AC5, AC5b, AC6, AC7, AC10, and completion-collected migration.
 *
 * Run: bun scenarios/await-contract.mjs
 */
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}
const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function fakeConnector() {
  const clients = [];
  let threadSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      pid: 1000 + clients.length,
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++threadSeq}` } }),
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

async function makeMgrHandle() {
  const { connectFn, clients } = fakeConnector();
  const mgr = new McpCodexManager({ cwd: "/repo", connectFn });
  const { handle: h } = await mgr.start({});
  const handle = mgr.handles.get(h);
  const client = clients[clients.length - 1];
  // The manager routes notifications to sessions BY threadId (CodexConnection), so every
  // emitted notification MUST carry the handle's threadId or it won't reach the session.
  const emit = (method, params) => client.emitNotification(method, { threadId: handle.threadId, ...params });
  return { mgr, h, handle, client, emit };
}

const agentMessage = (text) => [NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text } }];
const turnStarted = (turnId) => [NOTIFY.TURN_STARTED, { turnId }];
const turnCompleted = (turnId, status = "completed") => [NOTIFY.TURN_COMPLETED, { turnId, turn: { status } }];

/** Finalize a turn on a handle (turnStarted -> messages -> complete). Reset is carried
 *  by TURN_STARTED itself post-Phase-2 (no more armDistillTurn). */
function runDistilledTurn(emit, handle, turnId, text) {
  emit(...turnStarted(turnId));
  emit(...agentMessage(text));
  emit(...turnCompleted(turnId));
}

async function run() {
  // ---- AC3: idle + snapshot -> immediate completed; await does not collect completion -----------
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    runDistilledTurn(emit, handle, "t1", "answer-A");
    const t0 = Date.now();
    const r = await mgr.await(h, 5000);
    check("AC3 idle+snapshot returns completed", r.status === "completed");
    check("AC3 idle+snapshot returns the distilled text", r.text === "answer-A");
    check("AC3 idle+snapshot carries from_turn", r.from_turn === "t1");
    check("AC3 idle+snapshot does NOT block (returns fast, no attach window)", Date.now() - t0 < 100);
    check("await completed return does NOT collect the ring completion", handle.collected === false);
    check("polling the completion sets collected", mgr.poll(h, []).some((event) => event.kind === "completion") && handle.collected === true);
    await mgr.stop(h);
  }

  // ---- AC3: idle + no snapshot -> immediate idle; collected NOT set ----------
  {
    const { mgr, h, handle } = await makeMgrHandle();
    const r = await mgr.await(h, 5000);
    check("AC3 idle+no-snapshot returns idle", r.status === "idle");
    check("SEAM-2 idle return does NOT set collected", handle.collected === false);
    await mgr.stop(h);
  }

  // ---- AC5b (contract reversal, spec §7.3): raw turn in flight + OLD snapshot ----
  // Old claim ("immediate old snapshot, <100ms, never blocks") no longer holds — await
  // is generalized to race ANY in-flight turn (raw included) against the attach window.
  // A short attach_timeout_ms either times out to "running", or a completion emitted
  // within the window resolves to the NEW raw turn's completed snapshot.
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    runDistilledTurn(emit, handle, "t1", "answer-A");
    // Start a RAW turn (ll_send) — activeTurnId set, backgroundTurn stays FALSE.
    await handle.send("raw follow-up");
    check("AC5b precondition: a raw turn is in flight (activeTurnId set)", handle.session.activeTurnId != null);
    check("AC5b precondition: backgroundTurn is FALSE for the raw turn", handle.backgroundTurn === false);
    const r = await mgr.await(h, 20); // short REAL timeout, no completion emitted
    check("AC5b raw-in-flight + old snapshot: window elapses -> running (generalized await races it)", r.status === "running");
    await mgr.stop(h);
  }
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    runDistilledTurn(emit, handle, "t1", "answer-A");
    await handle.send("raw follow-up");
    const p = mgr.await(h, 5000);
    await settle(0);
    emit(...turnCompleted(handle.session.activeTurnId ?? "raw-turn"));
    const r = await p;
    check("AC5b raw-in-flight completes within window -> NEW raw turn's completed snapshot", r.status === "completed" || r.status === "completed-with-errors");
    await mgr.stop(h);
  }

  // ---- AC5b (contract reversal): raw turn in flight + NO snapshot -> running --
  // Old claim ("immediate idle") no longer holds — a raw turn in flight means
  // activeTurnId != null, so await races it just like any other in-flight turn.
  {
    const { mgr, h, handle } = await makeMgrHandle();
    await handle.send("raw only");
    const r = await mgr.await(h, 20); // short REAL timeout, no completion emitted
    check("AC5b raw-in-flight + no snapshot: window elapses -> running (not idle)", r.status === "running");
    await mgr.stop(h);
  }

  // ---- AC2: in-flight turn completes within window -> completed --------------
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    emit(...turnStarted("t2"));
    emit(...agentMessage("answer-B"));
    // no completion yet — start the await, THEN complete within the window.
    const p = mgr.await(h, 5000);
    await settle(0);
    emit(...turnCompleted("t2"));
    const r = await p;
    check("AC2 in-flight turn completes within window -> completed", r.status === "completed" && r.text === "answer-B");
    check("AC2 await completion does NOT set collected", handle.collected === false);
    check("AC2 poll completion sets collected", mgr.poll(h, []).some((event) => event.kind === "completion") && handle.collected === true);
    await mgr.stop(h);
  }

  // ---- stale old completion cannot satisfy the current turn's private await race -------------
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    // Turn 1 owns a timeout terminal, then turn 2 starts with a distinct partial result.
    emit(...turnStarted("stale-t1"));
    emit(...agentMessage("old-result"));
    handle.emitTerminalCompletion("stale-t1", { status: "timeout", text: "old-result", tokens: null, errors: [] });
    handle.session.activeTurnId = null; // timeout/interrupt made the session idle before continuation
    await handle.send("current turn");
    const turnTwoId = handle.session.activeTurnId;
    emit(...turnStarted(turnTwoId));
    emit(...agentMessage("current-result"));
    const p = mgr.await(h, 5000);
    let settled = false;
    p.then(() => { settled = true; });
    await settle(0);

    emit(...turnCompleted("stale-t1"));
    await settle(0);
    check("stale await precondition: old completion traversed while turn 2 remains active", handle.session.activeTurnId === turnTwoId && handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnTwoId).length === 0);
    check("stale old completion does not resolve current await race", settled === false);
    emit(...turnCompleted(turnTwoId));
    const r = await p;
    check("only real current completion resolves await with current snapshot", r.status === "completed" && r.from_turn === turnTwoId && r.text === "current-result");
    await mgr.stop(h);
  }

  // ---- AC2: in-flight turn does NOT complete within window -> running --------
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    emit(...turnStarted("t3"));
    emit(...agentMessage("in-progress"));
    const r = await mgr.await(h, 20); // short REAL timeout, no completion emitted
    check("AC2 in-flight turn, window elapses -> running", r.status === "running");
    check("SEAM-2 running return does NOT set collected", handle.collected === false);
    await mgr.stop(h);
  }

  // ---- gated branch (hand-set openGate; full wiring lands Task 4) -------------
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    emit(...turnStarted("t4")); // activeTurnId!=null so await doesn't hit the idle branch first
    handle.openGate = { gate_id: "g1", action: "approval", prompt: "Approve?" };
    const r = await mgr.await(h, 5000);
    check("gated: await on a pinned gate returns status gated", r.status === "gated" && r.gate_id === "g1" && r.action === "approval");
    check("SEAM-2 gated return does NOT set collected", handle.collected === false);
    await mgr.stop(h);
  }

  // ---- AC5: await(running) then stop -> resolves running, no unhandledRejection
  {
    let unhandled = null;
    const onUR = (e) => { unhandled = e; };
    process.on("unhandledRejection", onUR);
    const { mgr, h, handle, emit } = await makeMgrHandle();
    emit(...turnStarted("t5"));
    const p = mgr.await(h, 5000); // long window; we stop before it fires
    await settle(0);
    await mgr.stop(h); // stop must resolve the in-flight race (not leak / reject)
    const r = await p;
    check("AC5 await + stop resolves running (private listener, no _idleWaiter leak)", r.status === "running");
    await settle(10);
    check("AC5 no unhandledRejection after stop", unhandled === null);
    process.removeListener("unhandledRejection", onUR);
  }

  // ---- AC10: connection dead -> partial snapshot + connection-dead status -----
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    emit(...turnStarted("t6"));
    emit(...agentMessage("partial-before-death"));
    mgr.connectionDead = true; // simulate death detected (no TURN_COMPLETED will arrive)
    const r = await mgr.await(h, 5000);
    check("AC10 connection-dead returns connection-dead status", r.status === "connection-dead");
    check("AC10 connection-dead surfaces the PARTIAL accumulator (not swallowed)", r.text === "partial-before-death");
    mgr.connectionDead = false;
    await mgr.stop(h);
  }

  // ---- AC7: ll_send never revives; live idle handle starts a raw turn ------
  {
    const { mgr } = await makeMgrHandle();
    let sendErr = "";
    try { await mgr.send("no-such-handle", "hi"); } catch (e) { sendErr = String(e?.message ?? e); }
    check("AC7 ll_send(unknown) error points to ll_resume", /ll_resume/.test(sendErr) && /ll_start/.test(sendErr));
  }
  {
    const { mgr, h, handle } = await makeMgrHandle();
    const r = await mgr.send(h, "start a raw turn");
    check("AC7 ll_send on a live idle handle starts a raw turn", r.status === "ok" || r.status === "deferred");
    check("AC7 raw turn is NOT a background turn (poll path, not await)", handle.backgroundTurn === false);
    await mgr.stop(h);
  }

  // ---- §5.2 防丢边: TURN_COMPLETED lands exactly at raceTurnCompletion() registration
  // time (activeTurnId already null when the race starts) -> immediate "completed", not
  // a missed wakeup / stuck "running" (raceTurnCompletion's post-registration recheck).
  {
    const { mgr, h, handle, emit } = await makeMgrHandle();
    emit(...turnStarted("t7"));
    emit(...agentMessage("answer-C"));
    emit(...turnCompleted("t7")); // completes BEFORE await() is ever called — activeTurnId back to null
    check("防丢边 precondition: activeTurnId is null before await() is called", handle.session.activeTurnId == null);
    const t0 = Date.now();
    const r = await mgr.await(h, 5000);
    check("防丢边: await after-the-fact completion returns completed immediately (not running)", r.status === "completed" && r.text === "answer-C");
    check("防丢边: does not wait out the attach window", Date.now() - t0 < 100);
    await mgr.stop(h);
  }

  if (failures) { console.log(`\nFAIL: ${failures} check(s)`); process.exit(1); }
  console.log("\nPASS");
}

run();
