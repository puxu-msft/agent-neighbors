/**
 * steer-contract — no-billing scenario asserting the turn-injection wire.
 *
 * Verifies against a fake client (no real codex, $0):
 *   - idle inject -> turn/start with the text input
 *   - running inject -> turn/steer carrying expectedTurnId = active turn
 *   - turn/completed clears the active turn (next inject starts fresh)
 *   - a server-request gate surfaces a neutral requires-action event and its
 *     app-server method name does NOT leak into the event
 *   - resolveGate answers the held request; timeout applies the safe default
 *
 * Run: bun scenarios/steer-contract.mjs
 */
import { CodexSession } from "../src/codex/session.mjs";
import { EVENT, ACTION } from "../src/codex/events.mjs";
import { METHOD, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent, attachSession } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function run() {
  const client = new FakeCodexClient({
    responses: {
      // real app-server wire shapes (verified via billed probe): thread/start
      // -> { thread:{ id } }, turn/start -> { turn:{ id } }, turn/steer -> { turn:{ id } }
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_1" } }),
      [METHOD.TURN_START]: () => ({ turn: { id: "turn_1", status: "inProgress" } }),
      [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } })
    }
  });
  const events = [];
  const session = new CodexSession(client);
  attachSession(client, session); // wire fake client -> session (pool does this in prod)
  session.onEvent((e) => events.push(e));

  await session.start();
  check("thread/start sets threadId", session.threadId === "thr_1");

  // idle -> turn/start
  await session.inject("first message");
  const startSent = lastSent(client, METHOD.TURN_START);
  check("idle inject issues turn/start", !!startSent);
  check("turn/start carries text input", startSent?.params?.input?.[0]?.text === "first message");
  check("active turn tracked after start", session.activeTurnId === "turn_1");

  // running -> turn/steer with expectedTurnId
  await session.inject("mid-turn steer");
  const steerSent = lastSent(client, METHOD.TURN_STEER);
  check("running inject issues turn/steer", !!steerSent);
  check("steer carries expectedTurnId = active turn", steerSent?.params?.expectedTurnId === "turn_1");
  check("steer carries the new text", steerSent?.params?.input?.[0]?.text === "mid-turn steer");

  // turn/completed clears active turn (real shape: { threadId, turn:{ id, status } })
  client.emitNotification("turn/completed", { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } });
  check("turn/completed clears active turn", session.activeTurnId === null);

  // next inject starts a fresh turn (not steer)
  const steerCountBefore = client.sent.filter((s) => s.method === METHOD.TURN_STEER).length;
  await session.inject("after completion");
  const steerCountAfter = client.sent.filter((s) => s.method === METHOD.TURN_STEER).length;
  check("post-completion inject starts a new turn (no extra steer)", steerCountAfter === steerCountBefore);

  // server-request gate -> neutral requires-action, no method leak
  const before = events.length;
  const answerPromise = client.emitServerRequest(42, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/x.ts" });
  const gateEvent = events[before];
  check("server-request surfaces requires-action", gateEvent?.kind === EVENT.REQUIRES_ACTION);
  check("gate actionType is neutral 'approval'", gateEvent?.actionType === ACTION.APPROVAL);
  check("app-server method name does NOT leak in event", gateEvent && !("method" in gateEvent));
  check("gate carries the JSON-RPC id", gateEvent?.gateId === 42);

  // resolve the gate -> the emitServerRequest promise settles with our result
  session.resolveGate(42, { decision: "accept" });
  const answered = await answerPromise;
  check("resolveGate answers with our decision", answered?.decision === "accept");

  // timeout safe-default path. The gate timer is unref'd (correct for prod so a
  // pending gate never blocks process exit), so hold the event loop open with a
  // ref'd keep-alive while we await, else the runtime exits before it fires.
  const fast = new CodexSession(new FakeCodexClient(), { gateTimeoutMs: 20 });
  const timeoutAnswer = fast.onServerRequest({ id: 7, method: SERVER_REQUEST.FILE_CHANGE_APPROVAL, params: {} });
  const keepAlive = setInterval(() => {}, 5);
  const settled = await timeoutAnswer;
  clearInterval(keepAlive);
  check("gate timeout applies safe default (decline)", settled?.decision === "decline");

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (fake client, not a real-codex test)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
