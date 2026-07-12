import assert from "node:assert/strict";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { EVENT, CATEGORY, CLAUDE_SENTINEL } from "../src/codex/events.mjs";

function fakeSession() {
  return {
    threadId: "thread-1",
    activeTurnId: null,
    onEvent() { return () => {}; }
  };
}

// The accumulator is fed before the ingest gate, but only by CATEGORY.TEXT.
{
  const handle = new McpCodexHandle(fakeSession(), {
    handleId: "acc",
    ingestCategories: [CATEGORY.MESSAGE]
  });
  handle._onEvent({ kind: EVENT.TURN_STARTED, turnId: "turn-1" });
  handle._onEvent({ kind: EVENT.MESSAGE, text: `${CLAUDE_SENTINEL} directed message` });
  handle._onEvent({ kind: EVENT.MESSAGE, text: "work output" });
  handle._onEvent({ kind: EVENT.MESSAGE, text: "final text" });
  handle._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "turn-1", status: "completed" });

  assert.deepEqual(handle.liveAccumulator.messages, ["work output", "final text"], "directed message must not enter the text accumulator");
  assert.equal(handle.lastFinalizedSnapshot.text, "work output\nfinal text", "the distilled result is the text tail even when text is excluded at ingest");
}

// recv mode is runtime mutable; omitted fields preserve their current values.
{
  const handle = new McpCodexHandle(fakeSession(), { handleId: "mode" });
  assert.equal(handle.emitPush, false);
  handle.setRecvMode({ mode: "push", categories: [CATEGORY.TEXT], pushBody: false });
  assert.equal(handle.emitPush, true, "push mode enables runtime push");
  assert.equal(handle.categories.has(CATEGORY.TEXT), true, "categories setter adds text to the persistent exit filter");
  assert.equal(handle.categories.has(CATEGORY.MESSAGE) && handle.categories.has(CATEGORY.COMPLETION) && handle.categories.has(CATEGORY.GATE) && handle.categories.has(CATEGORY.ERROR) && handle.categories.has(CATEGORY.LIFECYCLE), true, "forced core and lifecycle remain in the persistent filter");
  assert.equal(handle.pushBody, false, "pushBody is runtime mutable");

  handle.setRecvMode({ mode: "pull" });
  assert.equal(handle.emitPush, false, "pull mode disables runtime push");
  assert.equal(handle.categories.has(CATEGORY.TEXT), true, "omitting categories preserves the persistent filter");
  assert.equal(handle.pushBody, false, "omitting pushBody preserves its value");
}

// Poll reads the persistent categories when no per-call override is supplied.
{
  const hidden = new McpCodexHandle(fakeSession(), { handleId: "hidden" });
  hidden._onEvent({ kind: EVENT.MESSAGE, text: "hidden text" });
  assert.equal(hidden.poll().some((event) => event.text === "hidden text"), false, "text is filtered by default");

  const visible = new McpCodexHandle(fakeSession(), { handleId: "visible" });
  visible.setRecvMode({ categories: [CATEGORY.TEXT] });
  visible._onEvent({ kind: EVENT.MESSAGE, text: "visible text" });
  assert.equal(visible.poll().some((event) => event.text === "visible text"), true, "set categories controls the poll exit filter");
}

console.log("accumulator-text-contract: OK");
