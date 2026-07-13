// accumulator-generalized-contract.mjs — 累积器泛化 + distillTurn 移除后的行为
import assert from "node:assert";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { EVENT } from "../src/codex/events.mjs";

// 造一个最小 fake session(只需 activeTurnId + onEvent 转发)
function fakeSession() {
  const listeners = new Set();
  return {
    threadId: "th1", activeTurnId: null,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit(e) { for (const fn of listeners) fn(e); },
    inject: async () => "turn1",
    pinGate() {}
  };
}

// (A) raw turn(无 arm)完成后 snapshot.text 非空
{
  const s = fakeSession();
  const h = new McpCodexHandle(s, { handleId: "c1" });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  s.activeTurnId = "t1";
  h._onEvent({ kind: EVENT.MESSAGE, text: "hello from raw" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t1" });
  const snap = h.snapshotOrPartial();
  assert.equal(snap.text, "hello from raw", "raw turn 累积器必须被喂(复位迁 TURN_STARTED、无折叠门)");
}

// (B) TURN_STARTED 复位:上一轮内容不泄漏到下一轮
{
  const s = fakeSession();
  const h = new McpCodexHandle(s, { handleId: "c2" });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  h._onEvent({ kind: EVENT.MESSAGE, text: "turn1 msg" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t1" });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t2" });
  h._onEvent({ kind: EVENT.MESSAGE, text: "turn2 msg" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t2" });
  assert.equal(h.snapshotOrPartial().text, "turn2 msg", "累积器每轮在 TURN_STARTED 复位");
}

// (C) 所有 accepted TURN_COMPLETED 都经 rich completion seam，不再发通用 turn-completed nudge
{
  const s = fakeSession();
  const completions = [];
  const nudges = [];
  const h = new McpCodexHandle(s, {
    handleId: "c3",
    emitPush: true,
    pushFn: (payload) => nudges.push(payload),
    completionFn: (payload) => { completions.push(payload); return true; }
  });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t1" });
  assert.equal(completions.length, 1, "通用 TURN_COMPLETED 路径推 rich completion");
  assert.equal(nudges.filter((n) => n.reason === "turn-completed").length, 0, "不再双推通用 completion nudge");
}
console.log("accumulator-generalized-contract: OK");
