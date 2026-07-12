/**
 * reclaim-contract — $0 contract for graceful reclaim (Task 6). reapMode (until-stop vs
 * after-completion), default-on after-completion reap (independent of IDLE_REAP), completion-
 * collected gating, death-timer clear + death-backstop frame dedupe, interrupt-on-distill
 * finalize, and the resume-back leg.
 *
 * Covers: AC3b, AC8, AC12, AC12b, AC13, AC15, M2 de-duplication, M3 thread_id surfacing.
 *
 * Run: bun scenarios/reclaim-contract.mjs
 */
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { NOTIFY, METHOD, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}
const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// Connector with unique thread/turn ids + resume support (THREAD_RESUME) for the AC12b leg.
function reclaimConnector() {
  const clients = [];
  let ts = 0, turnSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++ts}` } }),
        [METHOD.TURN_START]: () => ({ turn: { id: `turn_${++turnSeq}`, status: "inProgress" } }),
        [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
        [METHOD.TURN_INTERRUPT]: () => ({}),
        [METHOD.THREAD_RESUME]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

function makeMgr(opts = {}) {
  const { connectFn, clients } = reclaimConnector();
  const frames = [];
  const mgr = new McpCodexManager({ cwd: "/repo", connectFn, idleStaleMs: 1000, reapIdle: false, ...opts });
  mgr.notify = (msg, meta) => frames.push({ msg, meta });
  const emitFor = (handle) => {
    const tid = handle.threadId;
    const client = clients.find((c) => c.sent.some((s) => s.params?.threadId === tid)) ?? clients[clients.length - 1];
    return (m, p) => client.emitNotification(m, { threadId: tid, ...p });
  };
  return { mgr, clients, frames, emitFor };
}

const agentMessage = (text) => [NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text } }];
const turnCompleted = (turnId) => [NOTIFY.TURN_COMPLETED, { turnId, turn: { status: "completed" } }];

async function completeTurn(emit, handle, text) {
  const turnId = handle.session.activeTurnId;
  emit(NOTIFY.TURN_STARTED, { turnId });
  emit(...agentMessage(text));
  emit(...turnCompleted(turnId));
  await settle(0);
  return turnId;
}

async function run() {
  // ---- AC3b: reapMode from keep_alive; until-stop NOT reaped after completion (reapIdle off) ----
  {
    const { mgr, emitFor } = makeMgr();
    const rk = await mgr.spawn({ prompt: "keep", keep_alive: true });
    const hk = mgr.handles.get(rk.handle);
    check("AC3b keep_alive -> reapMode until-stop", hk.reapMode === "until-stop");
    const rd = await mgr.spawn({ prompt: "drop" });
    const hd = mgr.handles.get(rd.handle);
    check("AC3b default -> reapMode after-completion", hd.reapMode === "after-completion");
    await completeTurn(emitFor(hk), hk, "K");
    mgr._watchdogTick(Date.now() + 5000);
    check("AC3b until-stop is NOT reaped after completion (reapIdle off)", mgr.handles.has(rk.handle));
    await mgr.stop(rk.handle);
  }

  // ---- AC12: after-completion handle reaped via grace even when completion remains uncollected ----
  {
    const { mgr, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "work", label: "job1" });
    const handle = mgr.handles.get(r.handle);
    mgr.notify = null; // simulate a subagent/no-channel consumer: completion remains ring-only
    await completeTurn(emitFor(handle), handle, "distilled-result");
    check("AC12 completion remains uncollected before poll", handle.collected === false);
    check("AC12 not reap-eligible immediately after completion (within grace, uncollected)", handle.isReapEligible(Date.now(), 1000) === false && handle.completedAt != null);
    // grace elapses (idleStaleMs=1000) -> reap-eligible; no distilled snapshot persistence exists.
    mgr._watchdogTick(Date.now() + 5000);
    check("AC12 after-completion handle reaped past grace (reapIdle OFF)", !mgr.handles.has(r.handle));
  }

  // ---- AC12 (collected path): polling completion makes it immediately reap-eligible ----
  {
    const { mgr, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "work2" });
    const handle = mgr.handles.get(r.handle);
    handle.setRecvMode({ mode: "pull" });
    await completeTurn(emitFor(handle), handle, "collected-result");
    const completion = mgr.poll(r.handle, []).find((event) => event.kind === "completion");
    check("AC12 poll returns completion + sets collected", completion?.text === "collected-result" && handle.collected === true);
    mgr._watchdogTick(Date.now()); // collected -> eligible regardless of grace
    check("AC12 collected after-completion handle is reaped (reapIdle OFF)", !mgr.handles.has(r.handle));
  }

  // ---- AC12 turn binding: collecting turn 1 after turn 2 starts cannot collect turn 2 ----------
  {
    const { mgr, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "turn-one", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    handle.setRecvMode({ mode: "pull" });
    await completeTurn(emit, handle, "turn-one-result");
    await mgr.send(r.handle, "turn-two");
    // Pull turn 1 only after turn 2 has started. The old shared boolean becomes true here.
    const turnOneCompletion = mgr.poll(r.handle, []).find((event) => event.kind === "completion");
    await completeTurn(emit, handle, "turn-two-result");
    // Exercise after-completion GC without changing the two-turn setup above.
    handle.reapMode = "after-completion";
    check("AC12 turn binding precondition: delayed poll collected turn 1", turnOneCompletion?.text === "turn-one-result");
    check("AC12 turn binding: latest turn 2 completion remains uncollected", handle.collected === false);
    mgr._watchdogTick(handle.completedAt);
    check("AC12 turn binding: uncollected turn 2 is not reaped immediately", mgr.handles.has(r.handle));
    mgr._watchdogTick(handle.completedAt + 1001);
    check("AC12 turn binding: uncollected turn 2 is reaped after grace", !mgr.handles.has(r.handle));
  }

  // ---- AC13: ll_stop clears the death timer + unsubscribes the private listener ----
  {
    const { mgr, emitFor, frames } = makeMgr();
    const r = await mgr.spawn({ prompt: "stop-me" });
    const handle = mgr.handles.get(r.handle);
    const turnId = handle.session.activeTurnId;
    await mgr.stop(r.handle);
    check("AC13 stop removes the handle", !mgr.handles.has(r.handle));
    // firing the (now-cleared) death backstop for that turn pushes NOTHING (listener/timer gone)
    const before = frames.length;
    await mgr._spawnDeathBackstop(r.handle, turnId, r.thread_id);
    check("AC13 death backstop after stop pushes no frame (timer cleared, handle gone)", frames.length === before);
  }

  // ---- AC15: interrupt an in-flight distilled turn -> finalized partial; await not stuck running --
  {
    const { mgr, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "long" });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    emit(...agentMessage("partial-so-far")); // no completion
    check("AC15 precondition: background turn in flight", handle.backgroundTurn === true);
    await mgr.interrupt(r.handle);
    check("AC15 interrupt clears the per-turn backgroundTurn flag", handle.backgroundTurn === false);
    check("AC15 interrupt finalizes a PARTIAL snapshot", handle.lastFinalizedSnapshot && handle.lastFinalizedSnapshot.text === "partial-so-far");
    const a = await mgr.await(r.handle, 50);
    check("AC15 await is NOT stuck on running after interrupt (returns the partial)", a.status === "completed" && a.text === "partial-so-far");
    await mgr.stop(r.handle);
  }

  // ---- AC8 + M2: a started death-backstop wins before late TURN_COMPLETED, terminal exactly once
  {
    const { mgr, emitFor, frames } = makeMgr();
    const r = await mgr.spawn({ prompt: "once" });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const turnId = handle.session.activeTurnId;
    emit(NOTIFY.TURN_STARTED, { turnId });
    emit(...agentMessage("one-and-only"));

    // A successful interrupt clears activeTurnId before the backstop emits timeout. Only after that
    // terminal frame exists do we deliver the real late TURN_COMPLETED notification. This traverses
    // both producers; no early-return/no-op can make the assertion vacuous.
    const backstop = mgr._spawnDeathBackstop(r.handle, turnId, r.thread_id);
    await backstop;
    const backstopRingCount = handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnId).length;
    check("AC8 competition precondition: death backstop emitted its terminal ring frame", backstopRingCount === 1);
    emit(...turnCompleted(turnId));
    await settle(0);

    const terminalFrames = frames.filter((f) => /\[codex .* done\]/.test(f.msg));
    const ringTerminals = handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnId);
    check("AC8 late normal completion after backstop pushes one terminal frame", terminalFrames.length === 1);
    check("AC8 late normal completion after backstop leaves one terminal ring completion", ringTerminals.length === 1);
    check("AC8 backstop winner remains timeout", /status=timeout/.test(terminalFrames[0]?.msg ?? "") && ringTerminals[0]?.status === "timeout");
    // M2 cross-layer de-duplication: the winning completion's pushed ring seq is not polled again.
    check("M2 dedupe: poll suppresses the terminal seq already delivered by rich push", !mgr.poll(r.handle, []).some((event) => event.kind === "completion"));
    await mgr.stop(r.handle);
  }

  // ---- late old completion cannot mutate or claim the currently running turn ----------------
  {
    const { mgr, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "turn-one", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const turnOneId = handle.session.activeTurnId;
    emit(NOTIFY.TURN_STARTED, { turnId: turnOneId });

    // 1-2: timeout wins turn 1's terminal claim and interrupts it locally.
    await mgr._spawnDeathBackstop(r.handle, turnOneId, r.thread_id);
    check("late terminal precondition: turn 1 timeout terminal exists", handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnOneId && event.status === "timeout").length === 1);

    // 3: start turn 2 and accumulate real turn-2 text before turn 1's wire terminal arrives.
    await mgr.spawn({ handle: r.handle, prompt: "turn-two" });
    const turnTwoId = handle.session.activeTurnId;
    emit(NOTIFY.TURN_STARTED, { turnId: turnTwoId });
    emit(...agentMessage("turn-two-result"));
    const turnTwoStartedAt = handle.turnStartedAt;
    check("late terminal precondition: turn 2 is running with accumulated text", turnTwoId !== turnOneId && handle.session.activeTurnId === turnTwoId && handle.liveAccumulator.messages.join("") === "turn-two-result");

    // 4: the delayed aborted completion for turn 1 traverses session + handle listeners.
    emit(NOTIFY.TURN_COMPLETED, { turnId: turnOneId, turn: { status: "aborted" } });
    check("late turn 1 terminal leaves turn 2 running", handle.session.activeTurnId === turnTwoId);
    check("late turn 1 terminal preserves turn 2 lifetime/background state", handle.turnStartedAt === turnTwoStartedAt && handle.backgroundTurn === true);
    check("late turn 1 terminal does not prematurely finalize turn 2", handle.liveAccumulator.from_turn === turnTwoId && handle.liveAccumulator.messages.join("") === "turn-two-result" && handle.lastFinalizedSnapshot?.from_turn !== turnTwoId);

    // 5-6: the real turn-2 completion must still own its claim and carry the unpolluted result.
    emit(...turnCompleted(turnTwoId));
    await settle(0);
    const turnTwoTerminals = handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnTwoId);
    check("real turn 2 completion is emitted exactly once after late turn 1", turnTwoTerminals.length === 1);
    check("real turn 2 completion retains correct status/text", turnTwoTerminals[0]?.status === "completed" && turnTwoTerminals[0]?.text === "turn-two-result");
    await mgr.stop(r.handle);
  }

  // ---- session is sole lifecycle acceptance source after old handle claim is evicted ---------
  {
    const { mgr, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "accepted-1", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const turnOneId = handle.session.activeTurnId;
    await completeTurn(emit, handle, "R1");
    // Complete enough turns to evict turn 1 from handle's bounded duplicate window.
    for (let i = 2; i <= 10; i++) {
      await mgr.spawn({ handle: r.handle, prompt: `accepted-${i}` });
      await completeTurn(emit, handle, `R${i}`);
    }
    check("single acceptance precondition: old handle claim was evicted", !handle._terminalClaims.has(turnOneId));
    await mgr.spawn({ handle: r.handle, prompt: "accepted-current" });
    const currentTurnId = handle.session.activeTurnId;
    emit(NOTIFY.TURN_STARTED, { turnId: currentTurnId });
    emit(...agentMessage("current-after-eviction"));
    check("single acceptance precondition: session and handle own current turn", currentTurnId !== turnOneId && handle.session.activeTurnId === currentTurnId && handle.liveAccumulator.from_turn === currentTurnId);
    // Session rejects this stale transition and must not emit it to handle for a second decision.
    emit(NOTIFY.TURN_STARTED, { turnId: turnOneId });
    check("ignored old started leaves session and handle on current owner", handle.session.activeTurnId === currentTurnId && handle.liveAccumulator.from_turn === currentTurnId);
    check("ignored old started cannot reset current accumulator", handle.liveAccumulator.messages.join("") === "current-after-eviction");
    emit(...turnCompleted(currentTurnId));
    const currentTerminals = handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === currentTurnId);
    check("current turn completion survives ignored evicted-old started", currentTerminals.length === 1 && currentTerminals[0].text === "current-after-eviction");
    await mgr.stop(r.handle);
  }

  // ---- idle session does not resurrect a terminal turn from late TURN_STARTED ----------------
  {
    const { mgr, clients, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "idle-resurrection", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const client = clients[0];
    const turnId = handle.session.activeTurnId;
    // Timeout/interrupt closes turn 1 and records it terminal in session while leaving handle reusable.
    await mgr._spawnDeathBackstop(r.handle, turnId, r.thread_id);
    check("idle resurrection precondition: session is idle after timeout", handle.session.activeTurnId == null && handle.session.isTurnTerminal(turnId));
    emit(NOTIFY.TURN_STARTED, { turnId });
    check("late started for terminal turn does not resurrect session owner", handle.session.activeTurnId == null);
    const sentBefore = client.sent.length;
    const sendResult = await handle.send("must start fresh");
    const newRequests = client.sent.slice(sentBefore);
    check("send after ignored terminal started issues turn/start", sendResult.status === "ok" && newRequests.some((request) => request.method === METHOD.TURN_START));
    check("send after ignored terminal started does not steer old turn", !newRequests.some((request) => request.method === METHOD.TURN_STEER && request.params?.expectedTurnId === turnId));
    await mgr.stop(r.handle);
  }

  // ---- polling an old completion cannot undo collection of the latest pushed completion ------
  {
    const { mgr, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "old-poll", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    handle.setRecvMode({ mode: "pull" });
    await completeTurn(emit, handle, "old-result");
    const oldCompletionSeq = handle.latestCompletionSeq;
    await mgr.spawn({ handle: r.handle, prompt: "new-push" });
    handle.setRecvMode({ mode: "push" });
    await completeTurn(emit, handle, "new-result");
    const latestCompletionSeq = handle.latestCompletionSeq;
    check("old poll precondition: latest completion was fully pushed and collected", latestCompletionSeq !== oldCompletionSeq && handle.collected === true);
    const oldCompletion = mgr.poll(r.handle, []).find((event) => event.kind === "completion" && event.seq === oldCompletionSeq);
    check("old poll precondition: poll actually returned turn 1 completion", oldCompletion?.text === "old-result");
    check("polling old completion does not revoke latest push collection", handle.collected === true && handle.collectedCompletionSeq === latestCompletionSeq);
    await mgr.stop(r.handle);
  }

  // ---- terminal ownership, not claim-window timing, rejects an evicted old backstop -----------
  {
    const { mgr, emitFor, frames } = makeMgr();
    const r = await mgr.spawn({ prompt: "bounded-0", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const firstTurnId = handle.session.activeTurnId;
    await completeTurn(emit, handle, "R0");
    for (let i = 1; i <= 24; i++) {
      await mgr.spawn({ handle: r.handle, prompt: `bounded-${i}` });
      await completeTurn(emit, handle, `R${i}`);
    }
    check("terminal claim metadata is bounded independently of turn count", handle._terminalClaims.size <= 8);
    check("ownership precondition: first turn claim was truly evicted", !handle._terminalClaims.has(firstTurnId));
    const ringBefore = handle.buffer.filter((event) => event.kind === "completion").length;
    const framesBefore = frames.filter((frame) => /\[codex .* done\]/.test(frame.msg)).length;
    const delayedAccepted = mgr._pushCompletion(r.handle, firstTurnId, { thread_id: r.thread_id, status: "timeout", text: "stale-timeout", tokens: null, errors: [] });
    check("evicted old backstop is rejected by current-turn ownership", delayedAccepted === false);
    check("evicted old backstop adds no ring completion", handle.buffer.filter((event) => event.kind === "completion").length === ringBefore);
    check("evicted old backstop adds no push frame", frames.filter((frame) => /\[codex .* done\]/.test(frame.msg)).length === framesBefore);
    await mgr.stop(r.handle);
  }

  // ---- stale interrupt RPC response cannot clear a continuation turn --------------------------
  {
    const { mgr, clients, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "interrupt-race-one", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const turnOneId = handle.session.activeTurnId;
    const client = clients[0];
    let resolveOldInterrupt;
    client.responses[METHOD.TURN_INTERRUPT] = () => new Promise((resolve) => { resolveOldInterrupt = resolve; });

    // Start the old interrupt RPC, then let the old turn complete normally before its response.
    const backstop = mgr._spawnDeathBackstop(r.handle, turnOneId, r.thread_id);
    await settle(0);
    check("stale interrupt precondition: old interrupt RPC is pending", typeof resolveOldInterrupt === "function");
    emit(...agentMessage("turn-one-normal"));
    emit(...turnCompleted(turnOneId));
    await mgr.spawn({ handle: r.handle, prompt: "interrupt-race-two" });
    const turnTwoId = handle.session.activeTurnId;
    emit(NOTIFY.TURN_STARTED, { turnId: turnTwoId });
    emit(...agentMessage("turn-two-normal"));
    check("stale interrupt precondition: continuation turn 2 is active", turnTwoId !== turnOneId && handle.session.activeTurnId === turnTwoId);

    resolveOldInterrupt({});
    await backstop;
    check("old interrupt response leaves continuation turn active", handle.session.activeTurnId === turnTwoId);
    emit(...turnCompleted(turnTwoId));
    const turnTwoTerminals = handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnTwoId);
    check("continuation turn completes once after stale interrupt response", turnTwoTerminals.length === 1 && turnTwoTerminals[0].text === "turn-two-normal");
    await mgr.stop(r.handle);
  }

  // ---- stale interrupt response cannot reject a continuation turn's gate ---------------------
  {
    const { mgr, clients, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "gate-race-one", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const turnOneId = handle.session.activeTurnId;
    const client = clients[0];
    let resolveOldInterrupt;
    client.responses[METHOD.TURN_INTERRUPT] = () => new Promise((resolve) => { resolveOldInterrupt = resolve; });
    const oldInterrupt = handle.session.interrupt();
    await settle(0);
    emit(...turnCompleted(turnOneId));
    await mgr.spawn({ handle: r.handle, prompt: "gate-race-two" });
    const turnTwoId = handle.session.activeTurnId;
    emit(NOTIFY.TURN_STARTED, { turnId: turnTwoId });
    const gateAnswer = client.emitServerRequest(911, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId: handle.threadId, path: "/tmp/new-turn" });
    await settle(0);
    check("stale gate precondition: continuation gate exists", handle.session.gates.size === 1 && handle.gates.size === 1);
    resolveOldInterrupt({});
    await oldInterrupt;
    check("old interrupt response preserves continuation session gate", handle.session.gates.size === 1);
    const stableGateId = handle.openGate?.gate_id;
    check("continuation gate remains resolvable after stale interrupt", handle.answer(stableGateId, "approve")?.ok === true);
    check("continuation gate resolves with accept rather than stale decline", (await gateAnswer)?.decision === "accept");
    emit(...turnCompleted(turnTwoId));
    await mgr.stop(r.handle);
  }

  // ---- death after inject response but before TURN_STARTED still emits timeout completion ------
  {
    const { mgr, emitFor, frames } = makeMgr();
    const r = await mgr.spawn({ prompt: "pre-start-death", keep_alive: true });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    const turnId = handle.session.activeTurnId;
    check("pre-start death precondition: owner registered without TURN_STARTED", handle.liveAccumulator.from_turn === turnId && handle.turnStartedAt == null);
    await mgr._spawnDeathBackstop(r.handle, turnId, r.thread_id);
    const terminals = handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnId);
    check("pre-start death emits exactly one timeout ring completion", terminals.length === 1 && terminals[0].status === "timeout");
    check("pre-start death emits exactly one timeout push", frames.filter((frame) => /\[codex .* done\].*status=timeout/.test(frame.msg)).length === 1);
    // Late lifecycle notifications for the already-claimed turn must be absorbed without reset/double terminal.
    emit(NOTIFY.TURN_STARTED, { turnId });
    emit(...turnCompleted(turnId));
    check("late started/completed after pre-start timeout do not double-produce", handle.buffer.filter((event) => event.kind === "completion" && event.from_turn === turnId).length === 1);
    await mgr.stop(r.handle);
  }

  // ---- M3 + AC12b: thread_id surfaced in return + frames; reap -> resume(thread_id) revives ----
  {
    const { mgr, emitFor, frames } = makeMgr();
    const r = await mgr.spawn({ prompt: "resumable", label: "job-r" });
    check("M3 spawn return carries thread_id", typeof r.thread_id === "string" && r.thread_id.length > 0);
    const handle = mgr.handles.get(r.handle);
    const threadId = r.thread_id;
    await completeTurn(emitFor(handle), handle, "persist-me");
    const doneFrame = frames.find((f) => /done|completed/i.test(f.msg));
    check("M3 completion frame carries the thread_id", doneFrame && doneFrame.msg.includes(threadId));
    // Reap without a side-channel snapshot, then resume the authoritative codex thread context.
    mgr._watchdogTick(Date.now() + 5000);
    await settle(5); // the reap-stop is async (closeThread detaches the connection session)
    check("AC12b handle reaped -> gone from ll_list", !mgr.list().some((row) => row.handle === r.handle));
    const rr = await mgr.resume({ thread_id: threadId });
    check("AC12b ll_resume(thread_id) revives a NEW handle", typeof rr.handle === "string" && mgr.handles.has(rr.handle) && rr.thread_id === threadId);
    await mgr.stop(rr.handle);
  }

  // ---- common producer: both spawned and later RAW turns emit one rich completion, no nudge ----
  {
    const { mgr, emitFor, frames } = makeMgr();
    const r = await mgr.spawn({ prompt: "distill" });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    await completeTurn(emit, handle, "D");
    check("common producer: spawned turn emits one rich completion and no nudge", frames.filter((f) => /done/i.test(f.msg)).length === 1 && !frames.some((f) => /reason=turn-completed/.test(f.msg)));
    // now a RAW send turn on the same handle
    await mgr.send(r.handle, "raw follow-up");
    await completeTurn(emit, handle, "R");
    check("common producer: RAW turn emits a second rich completion and no nudge", frames.filter((f) => /done/i.test(f.msg)).length === 2 && !frames.some((f) => /reason=turn-completed/.test(f.msg)));
    await mgr.stop(r.handle);
  }

  if (failures) { console.log(`\nFAIL: ${failures} check(s)`); process.exit(1); }
  console.log("\nPASS");
}

run();
