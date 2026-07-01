import { test, expect } from "bun:test";
import { claudeToMa, maToClaudeStdin } from "../cloud-driver/translate";
import assistantLine from "./fixtures/captured-assistant.json";
import resultLine from "./fixtures/captured-result.json";
import toolUseCap from "./fixtures/captured-tool-use.json";
import thinkingCap from "./fixtures/captured-thinking.json";
import toolResultCap from "./fixtures/captured-tool-result.json";

test("assistant text block -> agent.message with oracle content block array", () => {
  const out = claudeToMa(assistantLine as any);
  expect(out).toEqual([{ type: "agent.message", content: [{ type: "text", text: "ok" }] }]);
});

test("result success -> status_idle with synthesized stop_reason OBJECT (not claude's string)", () => {
  const out = claudeToMa(resultLine as any);
  expect(out).toEqual([
    { type: "session.status_idle", stop_reason: { type: "end_turn" } },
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

test("assistant tool_use block -> agent.tool_use with oracle field names {id,name,input}", () => {
  // Oracle (events.d.ts BetaManagedAgentsAgentToolUseEvent) pins {id, name, input}, NOT {tool_use_id, tool_name}.
  // Here `id` carries the claude block id (toolu_…); the cloud-driver Session remaps it to the stamped event id.
  const line = { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } }] } };
  expect(claudeToMa(line as any)).toEqual([
    { type: "agent.tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
  ]);
});

test("user tool_result with bare-string content -> agent.tool_result content normalized to a block array", () => {
  const line = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "File created", is_error: false }] } };
  expect(claudeToMa(line as any)).toEqual([
    { type: "agent.tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: "File created" }], is_error: false },
  ]);
});

// P2-11 verification: pin the tool_use / tool_result / thinking rows against REAL content-block
// shapes captured from claude<->model Anthropic Messages traffic via the local proxy (not the
// self-referential fake-claude-tool stub). NOTE: that is the Messages-API wire; translate consumes
// the claude CLI stream-json wire, which wraps a verbatim Anthropic message — envelope confirmed for
// text by captured-assistant.json, the tool/thinking envelope is a strong (uncaptured) inference.
// See fixtures' _provenance + design §9 item 3.
test("REAL capture: assistant tool_use -> agent.tool_use {id,name,input}", () => {
  expect(claudeToMa(toolUseCap as any)).toEqual([
    { type: "agent.tool_use", id: "toolu_016gVxmqzi2LPKHehtwK6PKq", name: "Bash", input: { command: "ls -la" } },
  ]);
});

test("REAL capture: assistant thinking -> agent.thinking (ignores the real `signature` field)", () => {
  expect(claudeToMa(thinkingCap as any)).toEqual([
    { type: "agent.thinking", thinking: "Let me check the entrypoints for dataDir wiring." },
  ]);
});

test("REAL capture: user tool_result variants (bare-string / block-array / is_error) all normalize", () => {
  // Real claude emits all three: string content, already-a-block-array content, and is_error (true/null/false).
  expect(claudeToMa(toolResultCap as any)).toEqual([
    { type: "agent.tool_result", tool_use_id: "toolu_016gVxmqzi2LPKHehtwK6PKq", content: [{ type: "text", text: "total 0\ndrwxr-xr-x  2 xp xp" }], is_error: false },
    { type: "agent.tool_result", tool_use_id: "toolu_01Vx7StkMcMkqLbz3BWxNnAG", content: [{ type: "text", text: "block-array content" }], is_error: false },
    { type: "agent.tool_result", tool_use_id: "toolu_01TZLwHprUEWafkpFpWPnkgW", content: [{ type: "text", text: "command failed" }], is_error: true },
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
