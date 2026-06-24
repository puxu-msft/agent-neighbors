import { test, expect } from "bun:test";
import { claudeToMa, maToClaudeStdin } from "../src/translate";
import assistantLine from "./fixtures/captured-assistant.json";
import resultLine from "./fixtures/captured-result.json";

test("assistant text block -> agent.message with text from message.content[].text", () => {
  const out = claudeToMa(assistantLine as any);
  expect(out).toEqual([{ type: "agent.message", text: "ok" }]);
});

test("result success -> status_idle with synthesized stop_reason OBJECT (not claude's string)", () => {
  const out = claudeToMa(resultLine as any);
  expect(out).toEqual([
    { type: "session.status_idle", stop_reason: { type: "end_turn", event_ids: [] } },
  ]);
  expect((out[0] as any).stop_reason).not.toBe("end_turn");
});

test("result error -> session.error then status_terminated", () => {
  const out = claudeToMa({ type: "result", is_error: true, result: "boom" } as any);
  expect(out.map((e) => e.type)).toEqual(["session.error", "session.status_terminated"]);
});

test("system lines are structural -> no MA events", () => {
  expect(claudeToMa({ type: "system", subtype: "init" } as any)).toEqual([]);
});

test("assistant tool_use block -> agent.tool_use (unverified shape, best-effort)", () => {
  const line = { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } }] } };
  expect(claudeToMa(line as any)).toEqual([
    { type: "agent.tool_use", tool_use_id: "tu_1", tool_name: "bash", input: { cmd: "ls" } },
  ]);
});

test("user.message string content -> claude user line with bare-string content", () => {
  const line = maToClaudeStdin({ type: "user.message", content: "hi" });
  expect(line).toBe(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n");
});

test("user.message block-array content -> flattened to text string", () => {
  const line = maToClaudeStdin({ type: "user.message", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] });
  expect(line).toBe(JSON.stringify({ type: "user", message: { role: "user", content: "ab" } }) + "\n");
});

test("interrupt is handled out-of-band -> null stdin", () => {
  expect(maToClaudeStdin({ type: "interrupt" })).toBeNull();
  expect(maToClaudeStdin({ type: "user.interrupt" })).toBeNull();
});
