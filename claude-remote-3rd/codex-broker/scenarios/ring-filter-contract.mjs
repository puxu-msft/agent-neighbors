/**
 * ring-filter-contract — $0 dual-layer ring filter contract (Phase 3).
 *
 * Two independent category axes on a handle:
 *   INGEST (ingestCategories, null=全收) — gates whether a rich item is WRITTEN to the ring.
 *   CONSUME (poll(categories)) — gates whether a ring event is READ OUT this poll.
 * Forced-core categories (message/error/gate) pass BOTH layers unconditionally; synthetic
 * ops events (category==null: stale/near-cap/dropped) pass BOTH too (never swallowed).
 *
 * Also guards the ORDER invariant (review MAJOR-3): the entry gate's early-return must NOT
 * skip lifecycle tracking (turnStartedAt) that the watchdog needs — filtering ingest by
 * category never breaks turn timing.
 *
 * Run: node scenarios/ring-filter-contract.mjs
 */
import assert from "node:assert";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { EVENT, CATEGORY, CLAUDE_SENTINEL } from "../src/codex/events.mjs";

function fakeSession() {
  return { threadId: "th1", activeTurnId: null, onEvent: () => () => {}, pinGate() {} };
}
function reasoningItem(text) {
  return { kind: EVENT.ITEM, itemType: "reasoning", category: CATEGORY.REASONING, payload: { summary: [], content: [text] } };
}

// (A) 入口默认全收:reasoning 进 ring,出口默认 [] 不读出
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c1" });
  h._onEvent(reasoningItem("thinking..."));
  h._onEvent({ kind: EVENT.MESSAGE, text: `${CLAUDE_SENTINEL} answer` });
  const def = h.poll(); // 默认 categories=[]
  assert.ok(def.some((e) => e.kind === EVENT.MESSAGE), "message(定向,带 sentinel) 强制读出");
  assert.ok(!def.some((e) => e.category === CATEGORY.REASONING), "reasoning 默认不读出");
}
// (B) 出口开 reasoning 能读到(证明它在 ring 里)
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c2" });
  h._onEvent(reasoningItem("thinking..."));
  const out = h.poll(["reasoning"]);
  assert.ok(out.some((e) => e.category === CATEGORY.REASONING), "开 reasoning 出口即可读");
}
// (C) 入口关 reasoning:永不入 ring,出口开也读不到
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c3", ingestCategories: [CATEGORY.MESSAGE] }); // 只收强制核心
  h._onEvent(reasoningItem("thinking..."));
  const out = h.poll(["reasoning"]);
  assert.ok(!out.some((e) => e.category === CATEGORY.REASONING), "入口未纳入则永不可读");
}
// (D) 顺序不变量:入口关 lifecycle 时 turnStartedAt 仍更新
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c4", ingestCategories: [CATEGORY.MESSAGE] });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  assert.notEqual(h.turnStartedAt, null, "入口 filter 不得影响 turnStartedAt(watchdog 计时)");
}
// (E) error 强制:入口只收 message 也能读到 error
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c5", ingestCategories: [CATEGORY.MESSAGE] });
  h._onEvent({ kind: EVENT.ERROR, message: "boom" });
  assert.ok(h.poll([]).some((e) => e.kind === EVENT.ERROR), "error 强制核心恒通过");
}
console.log("ring-filter-contract: OK");
