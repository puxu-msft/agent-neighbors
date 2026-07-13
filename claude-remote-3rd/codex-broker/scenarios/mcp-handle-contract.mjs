/**
 * mcp-handle-contract — no-billing scenario for the MCP face's per-handle
 * direct-drive translator (src/mcp/handle.mjs). Wires a real CodexSession (fake
 * transport) to a real McpCodexHandle and exercises the OPEN-DECISION-#1 (b)
 * shape end-to-end at $0:
 *   - idle send -> turn/start; running send -> turn/steer (capability S)
 *   - a non-steerable turn -> send returns { status:"deferred" } (not a hard error)
 *   - assistant output buffers; poll drains it once; the cursor advances
 *   - a requires-action gate mints a STABLE handle-scoped id (g<n>), never leaks
 *     the raw JSON-RPC id, and ll_answer resolves it structurally
 *   - a user-input gate carries a schema (question ids) so structured multi-
 *     question answers survive (the concrete win of (b) over (a))
 *   - a stale/unknown gate answer reports cleanly (not a silent no-op / hang)
 *   - the ring is bounded: overflow drops-oldest + a `dropped` notice
 *   - open gates are re-surfaced on every poll (eviction can't strand a gate)
 *   - stop() interrupts an active turn before detach; session close rejects gates
 *
 * Run: bun scenarios/mcp-handle-contract.mjs
 */
import { CodexSession } from "../src/codex/session.mjs";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { METHOD, NOTIFY, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent, attachSession } from "./_lib.mjs";
import { CLAUDE_SENTINEL } from "../src/codex/events.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

/** let a fire-and-forget watchdog interrupt (Promise.race) settle before asserting. */
const settle = () => new Promise((r) => setTimeout(r, 0));

async function makeHandle(responses, opts = {}) {
  const client = new FakeCodexClient({ responses });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();
  const handle = new McpCodexHandle(session, { handleId: "h1", ...opts });
  return { client, session, handle };
}

const STEER_OK = {
  [METHOD.THREAD_START]: () => ({ thread: { id: "thr_1" } }),
  [METHOD.TURN_START]: () => ({ turn: { id: "turn_1", status: "inProgress" } }),
  [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
  [METHOD.TURN_INTERRUPT]: () => ({})
};

async function run() {
  // ---- A/B: idle->turn/start, running->turn/steer ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    const a = await handle.send("do the thing");
    check("idle send issues turn/start", !!lastSent(client, METHOD.TURN_START));
    check("idle send returns status ok + turn_id", a.status === "ok" && a.turn_id === "turn_1");
    const b = await handle.send("also consider X");
    check("running send steers (turn/steer)", !!lastSent(client, METHOD.TURN_STEER));
    check("running send returns ok", b.status === "ok");
  }

  // ---- C: non-steerable turn -> deferred (not a throw) ----
  {
    const responses = {
      ...STEER_OK,
      [METHOD.TURN_STEER]: () => {
        const e = new Error("cannot steer a compact turn");
        throw e;
      }
    };
    const { handle } = await makeHandle(responses);
    await handle.send("start"); // idle -> turn/start (running now)
    const c = await handle.send("steer me"); // running -> steer -> non-steerable
    check("non-steerable send returns status deferred (not a hard error)", c.status === "deferred");
  }

  // ---- D: assistant output buffers; poll drains once; cursor advances ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    client.emitNotification("item/completed", { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} hello world` } });
    const first = handle.poll();
    check("poll drains the assistant message", first.some((e) => e.kind === "message" && e.text === `${CLAUDE_SENTINEL} hello world`));
    const second = handle.poll();
    check("second poll is empty (cursor advanced)", second.length === 0);
  }

  // ---- E: gate mints stable id, no raw id leak, structured approve ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    const gatePromise = client.emitServerRequest(99, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/x.ts" });
    const events = handle.poll();
    const gate = events.find((e) => e.kind === "requires-action");
    check("gate surfaces via poll with a stable g<n> id", !!gate && /^g\d+$/.test(gate.gate_id));
    check("gate does NOT leak the raw JSON-RPC id (99)", !!gate && gate.gate_id !== 99 && gate.gate_id !== "99");
    const ans = handle.answer(gate.gate_id, "approve");
    check("answer(approve) reports ok", ans.ok === true);
    const decision = await gatePromise;
    check("gate resolves to accept", decision?.decision === "accept");
  }

  // ---- F: user-input gate carries schema; structured multi-answer survives ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    const gatePromise = client.emitServerRequest(100, SERVER_REQUEST.TOOL_REQUEST_USER_INPUT, {
      questions: [{ id: "q7", prompt: "favorite color?" }]
    });
    const events = handle.poll();
    const gate = events.find((e) => e.kind === "requires-action");
    check("user-input gate carries a schema with question ids", gate?.schema?.questions?.[0]?.id === "q7");
    const ans = handle.answer(gate.gate_id, "submit", { q7: ["blue"] });
    check("structured answer reports ok", ans.ok === true);
    const decision = await gatePromise;
    check("structured user-input answer survives (answers.q7.answers=['blue'])",
      decision?.answers?.q7?.answers?.[0] === "blue");
  }

  // ---- G: stale/unknown gate answer reports cleanly ----
  {
    const { session, client, handle } = await makeHandle(STEER_OK);
    check("answering an unknown gate reports unknown-gate", handle.answer("g999", "approve").ok === false);
    // raise a gate, then close the session (self-rejects) -> answer must report expired, not hang
    client.emitServerRequest(101, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/y.ts" });
    const gate = handle.poll().find((e) => e.kind === "requires-action");
    session.close(); // rejects held gates in the core
    const ans = handle.answer(gate.gate_id, "approve");
    check("answering a gate closed by session no longer exposes a phantom stable id", ans.ok === false && ans.reason === "unknown-gate");
  }

  // ---- H: ring is bounded; overflow drops-oldest + a `dropped` notice ----
  {
    const { client, handle } = await makeHandle(STEER_OK, { maxBuffered: 3 });
    for (let i = 1; i <= 5; i++) {
      client.emitNotification("item/completed", { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} m${i}` } });
    }
    const events = handle.poll();
    const dropped = events.find((e) => e.kind === "dropped");
    check("overflow emits a dropped notice with the count", dropped?.count === 2);
    const texts = events.filter((e) => e.kind === "message").map((e) => e.text.replace(`${CLAUDE_SENTINEL} `, ""));
    check("only the newest maxBuffered messages survive (m3,m4,m5)", texts.join(",") === "m3,m4,m5");
    check("cursor advanced past all pushed events (second poll empty)", handle.poll().length === 0);
  }

  // ---- P4: near-cap warning fires BEFORE overflow ----
  {
    const { client, handle } = await makeHandle(STEER_OK, { maxBuffered: 10 });
    for (let i = 1; i <= 9; i++) {
      client.emitNotification("item/completed", { item: { type: "agentMessage", text: `n${i}` } });
    }
    const events = handle.poll();
    const nearCap = events.find((e) => e.kind === "near-cap");
    check("near-cap notice fires when backlog nears the cap", !!nearCap && nearCap.backlog === 9 && nearCap.cap === 10);
    check("no drop yet at near-cap (heads-up is pre-overflow)", !events.some((e) => e.kind === "dropped"));
  }

  // ---- I: open gates re-surface on every poll until answered ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    client.emitServerRequest(102, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/z.ts" });
    const p1 = handle.poll();
    const g1 = p1.find((e) => e.kind === "requires-action");
    check("gate appears on first poll", !!g1);
    const p2 = handle.poll();
    check("still-open gate re-surfaces on a later poll (eviction can't strand it)",
      p2.some((e) => e.kind === "requires-action" && e.gate_id === g1.gate_id && e.open === true));
    handle.answer(g1.gate_id, "decline");
    const p3 = handle.poll();
    check("answered gate no longer re-surfaces", !p3.some((e) => e.kind === "requires-action"));
  }

  // ---- J: stop() interrupts an active turn before detach ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    await handle.send("run"); // running
    await handle.stop();
    check("stop() interrupts the active turn (turn/interrupt sent)", !!lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // ---- K: session close rejects a held gate to a safe default ----
  {
    const { session, client, handle } = await makeHandle(STEER_OK);
    const gatePromise = client.emitServerRequest(103, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/w.ts" });
    session.close();
    const decision = await gatePromise;
    check("held gate rejected to safe default (decline) on close", decision?.decision === "decline");
  }

  // ---- W: watchdog (review P3/P6) — inject a mutable clock, drive watchdogTick ----
  const WD = { stalePollMs: 1000, turnStalledMs: 2000 }; // small thresholds for the test
  const startRunning = async (clock) => {
    const { client, session, handle } = await makeHandle(STEER_OK, { now: () => clock.t });
    await handle.send("go"); // idle -> turn/start; activeTurnId set; _touch @ clock.t
    return { client, session, handle };
  };

  // W1 (gate-yield §2.4): open gate + unattended -> PIN + SURVIVE. The old tier-1 gate-kill
  // (reject held gate + interrupt) is DELETED — Claude/user answers the gate; the plugin never
  // auto-declines. The gate promise stays PENDING (not awaited here — awaiting it would hang).
  {
    const clock = { t: 1_000_000 };
    const { client, handle } = await startRunning(clock);
    void client.emitServerRequest(200, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/a.ts" });
    check("W1 gate arrival pins the handle + surfaces openGate", handle.gatedPinned === true && handle.openGate != null);
    clock.t += 5000; // idle 5s > stale
    handle.watchdogTick(clock.t, WD);
    clock.t += 5000; // and again, well past stale — still must not kill
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W1 gate-yield: watchdog does NOT interrupt a pinned gate", !lastSent(client, METHOD.TURN_INTERRUPT));
    check("W1 gate-yield: the gate is NOT auto-declined (still held + openGate set)", handle.gates.size === 1 && handle.openGate != null);
  }

  // W2: running, unattended, LONG turn -> interrupt + stale:runaway
  {
    const clock = { t: 1_000_000 };
    const { client, handle } = await startRunning(clock);
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } }); // turnStartedAt @ clock.t
    clock.t += 5000; // idle 5s > stale; turnAge 5s > stalled
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W2 runaway interrupts the turn", !!lastSent(client, METHOD.TURN_INTERRUPT));
    check("W2 runaway pushes stale(reason=runaway)", handle.buffer.some((e) => e.kind === "stale" && e.reason === "runaway"));
  }

  // W3: running, unattended, SHORT turn -> stale:unpolled notice only, NO interrupt
  {
    const clock = { t: 1_000_000 };
    const { client, handle } = await startRunning(clock);
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } });
    clock.t += 1500; // idle 1.5s > stale; turnAge 1.5s < stalled
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W3 unpolled-short does NOT interrupt", !lastSent(client, METHOD.TURN_INTERRUPT));
    check("W3 unpolled-short pushes stale(reason=unpolled)", handle.buffer.some((e) => e.kind === "stale" && e.reason === "unpolled"));
  }

  // W4 (NEW-ISSUE D regression): a send() refreshes liveness -> an active steer-only driver is NOT reaped
  {
    const clock = { t: 1_000_000 };
    const { client, handle } = await startRunning(clock);
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } });
    clock.t += 3000; // would be unattended + long...
    await handle.send("keep steering"); // ...but a send refreshes activity @ clock.t (liveness != poll)
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W4 send refreshes liveness -> no interrupt (steer-only active driver survives)", !lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // W5 (C1 regression): send-only (isRunning true but turnStartedAt=null) -> no turn-stalled mis-fire
  {
    const clock = { t: 1_000_000 };
    const { handle } = await startRunning(clock); // send only, NO turn/started notification
    clock.t += 5000;
    handle.watchdogTick(clock.t, { stalePollMs: 100_000, turnStalledMs: 2000 }); // attended (stale huge)
    await settle();
    check("W5 send-only (turnStartedAt=null) does NOT mis-fire turn-stalled", !handle.buffer.some((e) => e.kind === "turn-stalled"));
  }

  // W6: attended + LONG turn -> turn-stalled notice only, NO interrupt
  {
    const clock = { t: 1_000_000 };
    const { client, handle } = await startRunning(clock);
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } });
    clock.t += 3000; // turnAge 3s > stalled; attended (stale huge below)
    handle.watchdogTick(clock.t, { stalePollMs: 100_000, turnStalledMs: 2000 });
    await settle();
    check("W6 attended long turn pushes turn-stalled", handle.buffer.some((e) => e.kind === "turn-stalled"));
    check("W6 attended long turn does NOT interrupt", !lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // W7 (NEW-ISSUE A): escalation tier-3 -> tier-2 still surfaces reason=runaway despite the prior notice
  {
    const clock = { t: 1_000_000 };
    const { client, handle } = await startRunning(clock);
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } });
    clock.t += 1500; // tier-3: unattended + short -> stale:unpolled, sets _staleNotifiedFlag
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W7 first tick pushed stale(unpolled)", handle.buffer.some((e) => e.kind === "stale" && e.reason === "unpolled"));
    clock.t += 1000; // now turnAge 2500 > stalled AND still unattended -> tier-2 runaway
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W7 escalation still surfaces stale(reason=runaway) despite prior notice (A)", handle.buffer.some((e) => e.kind === "stale" && e.reason === "runaway"));
    check("W7 escalation interrupts", !!lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // W8 (C3): a FAILED interrupt must not set the debounce -> the next tick retries (never disarmed)
  {
    const clock = { t: 1_000_000 };
    const responses = { ...STEER_OK, [METHOD.TURN_INTERRUPT]: () => { throw new Error("boom"); } };
    const client = new FakeCodexClient({ responses });
    const session = new CodexSession(client, {});
    attachSession(client, session);
    await session.start();
    const handle = new McpCodexHandle(session, { handleId: "h8", now: () => clock.t });
    await handle.send("go");
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } });
    clock.t += 5000;
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W8 failed interrupt leaves debounce unset (not disarmed)", handle._staleInterruptedFlag === false);
    const before = client.sent.filter((s) => s.method === METHOD.TURN_INTERRUPT).length;
    handle.watchdogTick(clock.t, WD);
    await settle();
    const after = client.sent.filter((s) => s.method === METHOD.TURN_INTERRUPT).length;
    check("W8 next tick retries the interrupt (a single failure never disarms the watchdog)", after > before);
  }

  // W9 (SEAM-5 §2.5): keepAlive ALONE no longer exempts tier-2. A keep_alive handle running a
  // long UNATTENDED RAW turn IS interrupted now (keepAlive governs idle-reap only, not runaway).
  {
    const clock = { t: 1_000_000 };
    const client = new FakeCodexClient({ responses: STEER_OK });
    const session = new CodexSession(client, {});
    attachSession(client, session);
    await session.start();
    const handle = new McpCodexHandle(session, { handleId: "ka", now: () => clock.t, keepAlive: true });
    await handle.send("go"); // RAW turn (not distilled)
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } });
    clock.t += 5000; // unattended + long -> tier-2
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W9 SEAM-5: keepAlive does NOT exempt a long unattended RAW turn (interrupted)", !!lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // W9b (SEAM-5): the tier-2 exemption is now bound to an IN-FLIGHT BACKGROUND turn (backgroundTurn),
  // not keepAlive — a background turn is NOT interrupted while unattended + long.
  {
    const clock = { t: 1_000_000 };
    const client = new FakeCodexClient({ responses: STEER_OK });
    const session = new CodexSession(client, {});
    attachSession(client, session);
    await session.start();
    const handle = new McpCodexHandle(session, { handleId: "dt", now: () => clock.t });
    handle.backgroundTurn = true; // in-flight background (spawned) turn
    await handle.send("go");
    client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_1" } });
    clock.t += 5000; // unattended + long...
    handle.watchdogTick(clock.t, WD);
    await settle();
    check("W9b SEAM-5: an in-flight background turn IS tier-2 exempt (not interrupted)", !lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // W10 (S0-6): an idle, untouched handle emits a stale:idle notice (notice-only).
  {
    const clock = { t: 1_000_000 };
    const { handle } = await makeHandle(STEER_OK, { now: () => clock.t }); // no turn -> idle
    clock.t += 2000;
    handle.watchdogTick(clock.t, { ...WD, idleStaleMs: 1000 });
    await settle();
    check("W10 idle+untouched handle emits a stale:idle notice", handle.buffer.some((e) => e.kind === "stale" && e.reason === "idle"));
  }

  // WI (S0-7): session.waitForIdle — the session's blocking turn-completion primitive (ll_await uses a private accepted-event listener instead).
  {
    const { session } = await makeHandle(STEER_OK); // idle
    let immediate = false;
    await session.waitForIdle().then(() => { immediate = true; });
    check("WI waitForIdle resolves immediately when already idle", immediate);
  }
  {
    const { client, session } = await makeHandle(STEER_OK);
    const turnId = await session.inject("go"); // starts a turn
    let done = false;
    const p = session.waitForIdle(turnId).then(() => { done = true; });
    await settle();
    check("WI waitForIdle stays pending while the turn runs", done === false);
    client.emitNotification(NOTIFY.TURN_COMPLETED, { turn: { id: turnId } });
    await p;
    check("WI waitForIdle resolves on TURN_COMPLETED", done === true);
  }
  {
    const { session } = await makeHandle(STEER_OK);
    await session.inject("go");
    let rejected = false;
    await session.waitForIdle(null, { timeoutMs: 5 }).catch(() => { rejected = true; });
    check("WI waitForIdle rejects on timeout (app-server-death backstop)", rejected);
  }
  {
    const { session } = await makeHandle(STEER_OK);
    await session.inject("go");
    let rejected = false;
    const p = session.waitForIdle().catch(() => { rejected = true; });
    session.close();
    await p;
    check("WI waitForIdle rejects when the session closes mid-wait", rejected);
  }

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (fake transport, direct-drive handle)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
