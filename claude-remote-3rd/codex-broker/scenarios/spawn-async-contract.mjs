/**
 * spawn-async-contract — $0 contract for spawn going PURE ASYNC (Task 5). spawn now
 * ALWAYS returns {handle, thread_id, status:"running"} immediately (never blocks on waitForIdle,
 * never returns text/gated). Completion is delivered via a pushed completion frame or ring poll;
 * ll_await only reports accepted state changes.
 *
 * Non-blocking is proven behaviorally: spawn returns WHILE the turn is still in flight (before any
 * completion notification is emitted) and the handle stays in the map (not stopped).
 *
 * Covers: AC1, AC4, AC4b, AC4d, AC16. — spec §2.6 inv1.
 *
 * Run: bun scenarios/spawn-async-contract.mjs
 */
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent } from "./_lib.mjs";
import { CATEGORY, CLAUDE_SENTINEL } from "../src/codex/events.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}
const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// A connector whose turns do NOT auto-complete — the test drives notifications by hand, so it
// can observe the async return BEFORE completion. Records requests for the no-waitForIdle proof.
function manualConnector() {
  const clients = [];
  let ts = 0;
  let turnSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++ts}` } }),
        [METHOD.TURN_START]: () => ({ turn: { id: `turn_${++turnSeq}`, status: "inProgress" } }),
        [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

function makeMgr() {
  const { connectFn, clients } = manualConnector();
  const frames = [];
  const mgr = new McpCodexManager({ cwd: "/repo", connectFn });
  mgr.notify = (msg, meta) => frames.push({ msg, meta }); // capture push frames
  const emitFor = (handle) => {
    const tid = handle.threadId;
    const client = clients.find((c) => c.sent.some((s) => s.params?.threadId === tid)) ?? clients[clients.length - 1];
    return (m, p) => client.emitNotification(m, { threadId: tid, ...p });
  };
  return { mgr, clients, frames, emitFor };
}

const agentMessage = (text) => [NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text } }];
const turnStarted = (turnId) => [NOTIFY.TURN_STARTED, { turnId }];
const turnCompleted = (turnId) => [NOTIFY.TURN_COMPLETED, { turnId, turn: { status: "completed" } }];

async function run() {
  // ---- AC1: spawn returns {handle, thread_id, running} immediately; frame on completion ----
  {
    const { mgr, frames, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "do a thing" });
    check("AC1 spawn returns status running", r.status === "running");
    check("AC1 spawn returns a handle + thread_id", typeof r.handle === "string" && typeof r.thread_id === "string");
    check("AC1 spawn does NOT return text (async, not blocking)", r.text === undefined);
    const handle = mgr.handles.get(r.handle);
    check("AC1 handle STAYS in the map (not stopped like the old one-shot)", !!handle);
    // The turn is still in flight — spawn returned WITHOUT waiting for completion.
    check("AC1 turn is still in flight at return (non-blocking proof)", handle.backgroundTurn === true);
    // now complete it -> completion frame pushed once
    const emit = emitFor(handle);
    const turnId = handle.session.activeTurnId;
    emit(...turnStarted(turnId));
    emit(...agentMessage("the-result"));
    emit(...turnCompleted(turnId));
    await settle(0);
    const done = frames.filter((f) => /done|completed/i.test(f.msg));
    check("AC1 exactly one completion frame pushed on turn completion", done.length === 1);
    check("AC1 completion frame carries the distilled result", /the-result/.test(done[0]?.msg ?? ""));
    check("AC1 pushed completion is also written to the ring before consumer de-duplication", handle.buffer.some((event) => event.kind === "completion" && event.text === "the-result"));
    await mgr.stop(r.handle);
  }

  // ---- AC4: spawn({handle}) on an idle handle -> distilled continuation; not stopped ----
  {
    const { mgr, emitFor } = makeMgr();
    const r1 = await mgr.spawn({ prompt: "first" });
    const handle = mgr.handles.get(r1.handle);
    const emit = emitFor(handle);
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage("first-done"));
    emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    check("AC4 handle is idle after first turn", handle.session.activeTurnId == null && handle.backgroundTurn === false);
    // continuation on the SAME idle handle
    const r2 = await mgr.spawn({ handle: r1.handle, prompt: "second" });
    check("AC4 spawn({handle}) reuses the same handle (no new one)", r2.handle === r1.handle && r2.status === "running");
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage("second-done"));
    emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    const completion = handle.buffer.find((event) => event.kind === "completion" && event.from_turn === handle.lastFinalizedSnapshot.from_turn);
    check("AC4 ring contains the NEW distilled completion", completion?.text === "second-done");
    check("AC4 handle NOT stopped (still in map)", mgr.handles.has(r1.handle));
    await mgr.stop(r1.handle);
  }

  // ---- AC4b: interleave distilled/raw/distilled on ONE handle -----------------------
  {
    const { mgr, emitFor } = makeMgr();
    const r1 = await mgr.spawn({ prompt: "distill-1" });
    const handle = mgr.handles.get(r1.handle);
    const emit = emitFor(handle);
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage("D1")); emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    check("AC4b distilled turn 1 -> ring contains completion D1", handle.buffer.some((event) => event.kind === "completion" && event.text === "D1"));
    // raw ll_send turn: poll reads it; the accumulator is now generalized (Phase 2) so
    // this raw turn's completion DOES finalize the snapshot too (no more two-slot isolation).
    await mgr.send(r1.handle, "raw step");
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage("RAW")); emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    const polled = mgr.poll(r1.handle, [CATEGORY.TEXT]);
    check("AC4b raw work output visible via explicit text poll", polled.some((e) => e.category === CATEGORY.TEXT && e.text === "RAW"));
    check("AC4b ring contains the RAW turn's work-output completion too", handle.buffer.some((event) => event.kind === "completion" && event.text === "RAW"));
    // second distilled continuation
    const r2 = await mgr.spawn({ handle: r1.handle, prompt: "distill-2" });
    check("AC4b second spawn({handle}) reuses handle", r2.handle === r1.handle);
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage("D2")); emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    check("AC4b ring contains the NEW distilled completion D2", handle.buffer.some((event) => event.kind === "completion" && event.text === "D2"));
    await mgr.stop(r1.handle);
  }

  // ---- AC4d: spawn({handle}) on a BUSY handle -> immediate error; send steers instead ----
  {
    const { mgr } = makeMgr();
    const r1 = await mgr.spawn({ prompt: "busy work" }); // turn still in flight (no completion)
    let err = "";
    try { await mgr.spawn({ handle: r1.handle, prompt: "again" }); } catch (e) { err = String(e?.message ?? e); }
    check("AC4d spawn({handle}) on a busy handle throws immediately (no block/queue)", /busy|in flight|running/i.test(err));
    check("AC4d busy guidance names executable ll_await/poll flow without a bare await tool", /ll_await/.test(err) && /poll/.test(err) && !/(^|[^_`])await(?:[^\w`]|$)/.test(err));
    // ll_send on the busy handle steers (does not error)
    const s = await mgr.send(r1.handle, "steer it");
    check("AC4d ll_send on a busy handle steers (turn/steer) rather than erroring", s.status === "ok" || s.status === "deferred");
    await mgr.stop(r1.handle);
  }

  // ---- AC16: directed MESSAGE always pushes; optional TEXT follows categories ----
  {
    const { mgr, frames, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "directed" });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage(`${CLAUDE_SENTINEL} step one`));
    emit(...agentMessage(`${CLAUDE_SENTINEL} step two`));
    await settle(0);
    const bodyFrames = frames.filter((f) => /step one|step two/.test(f.msg));
    check("AC16 directed MESSAGE always pushes", bodyFrames.length === 2);
    emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    await mgr.stop(r.handle);
  }
  {
    const { mgr, frames, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "narrate", categories: [CATEGORY.TEXT] });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage("visible text"));
    await settle(0);
    check("AC16 categories including text push non-directed work output", frames.some((f) => /visible text/.test(f.msg)));
    emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    await mgr.stop(r.handle);
  }
  {
    const { mgr, frames, emitFor } = makeMgr();
    const r = await mgr.spawn({ prompt: "quiet" });
    const handle = mgr.handles.get(r.handle);
    const emit = emitFor(handle);
    emit(...turnStarted(handle.session.activeTurnId));
    emit(...agentMessage("silent text"));
    await settle(0);
    check("AC16 default categories do NOT push non-directed text", !frames.some((f) => /silent text/.test(f.msg)));
    emit(...turnCompleted(handle.session.activeTurnId));
    await settle(0);
    check("AC16 default still pushes the completion frame", frames.some((f) => /done|completed/i.test(f.msg)));
    await mgr.stop(r.handle);
  }

  if (failures) { console.log(`\nFAIL: ${failures} check(s)`); process.exit(1); }
  console.log("\nPASS");
}

run();
