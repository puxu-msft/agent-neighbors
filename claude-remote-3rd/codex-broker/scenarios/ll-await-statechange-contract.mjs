import assert from "node:assert/strict";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { METHOD, NOTIFY, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient } from "./_lib.mjs";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeConnector() {
  const clients = [];
  let turnSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${clients.length + 1}` } }),
        [METHOD.TURN_START]: () => ({ turn: { id: `turn_${++turnSeq}` } }),
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

const ctx = fakeConnector();
const manager = new McpCodexManager({ cwd: "/repo", connectFn: ctx.connectFn, pushNudges: false });
const opened = await manager.start({ push: false });
const handle = manager.handles.get(opened.handle);
const client = ctx.clients[0];
const emit = (method, params) => client.emitNotification(method, { threadId: handle.threadId, ...params });

// Idle waits for the next accepted start rather than returning an old snapshot immediately.
handle.session.markTurnTerminal("late-old");
const startWait = manager.await(opened.handle, 1000);
let startSettled = false;
startWait.then(() => { startSettled = true; });
await settle();
emit(NOTIFY.TURN_STARTED, { turnId: "late-old" });
await settle();
assert.equal(startSettled, false, "a terminal/stale old turn start is rejected by session and cannot wake ll_await");

const send = manager.send(opened.handle, "go");
await send;
emit(NOTIFY.TURN_STARTED, { turnId: handle.session.activeTurnId });
const started = await startWait;
assert.equal(started.status, "running");
assert.equal(started.turn_id, handle.session.activeTurnId);
assert.equal(started.text, undefined, "state-change await never returns a distilled conclusion");

// A stale old completion cannot wake the current expected-turn wait; accepted current completion can.
const expectedTurn = handle.session.activeTurnId;
const completeWait = manager.await(opened.handle, 1000);
let completeSettled = false;
completeWait.then(() => { completeSettled = true; });
await settle();
emit(NOTIFY.TURN_COMPLETED, { turnId: "late-old", turn: { id: "late-old", status: "completed" } });
await settle();
assert.equal(completeSettled, false);
emit(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: "distilled secret" } });
emit(NOTIFY.TURN_COMPLETED, { turnId: expectedTurn, turn: { id: expectedTurn, status: "completed" } });
const completed = await completeWait;
assert.equal(completed.status, "idle");
assert.equal(completed.turn_id, expectedTurn);
assert.equal(completed.text, undefined);
assert.equal(completed.errors, undefined);

// Gate is an accepted session event and returns the newly gated status.
await manager.send(opened.handle, "gate me");
const gateTurn = handle.session.activeTurnId;
emit(NOTIFY.TURN_STARTED, { turnId: gateTurn });
const gateWait = manager.await(opened.handle, 1000);
await settle();
void client.emitServerRequest(77, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId: handle.threadId, path: "x.ts" });
const gated = await gateWait;
assert.equal(gated.status, "gated");
assert.equal(gated.turn_id, gateTurn);
assert.match(gated.gate_id, /^g\d+$/);
manager.answer(opened.handle, gated.gate_id, "decline");

// Successful interrupt is an accepted session terminal transition and immediately wakes the
// waiter captured on that turn. It must not degrade into a timeout that merely observes idle later.
await manager.send(opened.handle, "interrupt me");
const interruptedTurn = handle.session.activeTurnId;
emit(NOTIFY.TURN_STARTED, { turnId: interruptedTurn });
const interruptWait = manager.await(opened.handle, 1000);
await settle();
await manager.interrupt(opened.handle);
const interrupted = await interruptWait;
assert.equal(interrupted.change, "turn-interrupted");
assert.equal(interrupted.status, "idle");
assert.equal(interrupted.turn_id, interruptedTurn);

// Stop resolves a pending state wait from the captured handle even after manager removes the map
// entry. The await contract returns stopped state instead of throwing unknown-handle.
await manager.send(opened.handle, "stop me");
const stoppedTurn = handle.session.activeTurnId;
emit(NOTIFY.TURN_STARTED, { turnId: stoppedTurn });
const stopWait = manager.await(opened.handle, 1000);
await settle();
await manager.stop(opened.handle);
const stopped = await stopWait;
assert.equal(stopped.change, "stopped");
assert.equal(stopped.status, "stopped");
assert.equal(stopped.turn_id, stoppedTurn);

// Connection death wakes a pending wait and returns state only.
const deadOpened = await manager.start({ push: false });
const deadWait = manager.await(deadOpened.handle, 1000);
ctx.clients[0].simulateExit();
const dead = await deadWait;
assert.equal(dead.status, "connection-dead");
assert.equal(dead.text, undefined);

manager.connectionDead = false;
await manager.stop(deadOpened.handle);
console.log("ll-await-statechange-contract: OK");
