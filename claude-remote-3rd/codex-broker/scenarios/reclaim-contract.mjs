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
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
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

  // ---- AC8 + M2: exactly ONE completion/timeout frame per turn (dedupe across sources) --------
  {
    const { mgr, emitFor, frames } = makeMgr();
    const r = await mgr.spawn({ prompt: "once" });
    const handle = mgr.handles.get(r.handle);
    await completeTurn(emitFor(handle), handle, "one-and-only");
    const turnId = handle.lastFinalizedSnapshot?.from_turn;
    const doneFrames = frames.filter((f) => /done|completed/i.test(f.msg));
    check("AC8 exactly one completion frame on normal completion", doneFrames.length === 1);
    // death backstop for the SAME (now-completed) turn -> no second frame (early-return + dedupe)
    await mgr._spawnDeathBackstop(r.handle, turnId, r.thread_id);
    check("AC8 no second frame after a normal completion (death backstop no-ops)", frames.filter((f) => /done|completed|timeout/i.test(f.msg)).length === 1);
    // M2 cross-layer de-duplication: the same completion's pushed ring seq is not polled again.
    check("M2 dedupe: poll suppresses the completion seq already delivered by rich push", !mgr.poll(r.handle, []).some((event) => event.kind === "completion"));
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
