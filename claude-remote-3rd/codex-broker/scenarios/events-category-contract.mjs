// events-category-contract.mjs — normalizeNotification 富类别归一化 + category 维度契约
import assert from "node:assert";
import { normalizeNotification, categoryFor, CATEGORY, EVENT, CLAUDE_SENTINEL } from "../src/codex/events.mjs";

// reasoning: summary/content 数组(ThreadItem.ts:无 reasoning_text)
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "reasoning", summary: ["s1"], content: ["c1", "c2"] } }
  });
  assert.equal(e.kind, EVENT.ITEM);
  assert.equal(e.category, CATEGORY.REASONING);
  assert.deepEqual(e.payload.summary, ["s1"]);
  assert.deepEqual(e.payload.content, ["c1", "c2"]);
}
// command: command 串 + status/exitCode
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "commandExecution", command: "ls -la", cwd: "/tmp", status: "completed", exitCode: 0 } }
  });
  assert.equal(e.category, CATEGORY.COMMAND);
  assert.equal(e.payload.command, "ls -la");
  assert.equal(e.payload.exitCode, 0);
}
// file-change: 路径在 changes[].path(无顶层 path)
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "fileChange", changes: [{ path: "a.txt", kind: "modify", diff: "..." }] } }
  });
  assert.equal(e.category, CATEGORY.FILE_CHANGE);
  assert.deepEqual(e.payload.changes.map((c) => c.path), ["a.txt"]);
}
// mcp-tool
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "mcpToolCall", server: "s", tool: "t", arguments: {}, result: "ok" } }
  });
  assert.equal(e.category, CATEGORY.MCP_TOOL);
  assert.equal(e.payload.tool, "t");
}
// plan
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "plan", id: "p1", text: "do x" } }
  });
  assert.equal(e.category, CATEGORY.PLAN);
  assert.equal(e.payload.text, "do x");
}
// agentMessage 带 sentinel → 定向 message(强制核心),categoryFor → message
{
  const e = normalizeNotification({ method: "item/completed", params: { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} hi` } } });
  assert.equal(e.kind, EVENT.MESSAGE);
  assert.equal(categoryFor(e), CATEGORY.MESSAGE);
}
// agentMessage 不带 sentinel → 非定向 text(Phase 1 分流)
{
  const e = normalizeNotification({ method: "item/completed", params: { item: { type: "agentMessage", text: "hi" } } });
  assert.equal(e.kind, EVENT.MESSAGE);
  assert.equal(categoryFor(e), CATEGORY.TEXT);
}
// delta 丢弃:归一化产 MESSAGE_DELTA(非 ITEM),category 为 null(不入 ring 由 handle 判)
{
  const e = normalizeNotification({ method: "item/agentMessage/delta", params: { delta: "x" } });
  assert.equal(e.kind, EVENT.MESSAGE_DELTA);
}
// lifecycle: turn-completed → categoryFor lifecycle
{
  const e = normalizeNotification({ method: "turn/completed", params: { turn: { id: "t1", status: "completed" } } });
  assert.equal(categoryFor(e), CATEGORY.LIFECYCLE);
}
console.log("events-category-contract: OK");
