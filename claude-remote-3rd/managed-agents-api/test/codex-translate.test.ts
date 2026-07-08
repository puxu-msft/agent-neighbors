import { test, expect } from "bun:test";
import { codexNeutralToMa, maInboundToCodex, textOfContent } from "../codex-driver/translate";
import { EVENT } from "../../codex-broker/src/codex/events.mjs";

test("codexNeutralToMa maps MESSAGE to agent.message", () => {
  expect(codexNeutralToMa({ kind: EVENT.MESSAGE, text: "hi" })).toEqual([
    { type: "agent.message", content: [{ type: "text", text: "hi" }] },
  ]);
  expect(codexNeutralToMa({ kind: EVENT.MESSAGE, text: "" })).toEqual([]); // empty dropped
});

test("codexNeutralToMa maps turn lifecycle to status events", () => {
  expect(codexNeutralToMa({ kind: EVENT.TURN_STARTED })).toEqual([{ type: "session.status_running" }]);
  expect(codexNeutralToMa({ kind: EVENT.TURN_COMPLETED, status: "completed" })).toEqual([
    { type: "session.status_idle", stop_reason: { type: "end_turn" } },
  ]);
});

test("codexNeutralToMa maps ERROR to session.error with retry_status keyed on codex willRetry (NOT terminal)", () => {
  // Codex ERROR is a per-turn error that does NOT terminate the thread (session.mjs onNotification does
  // not clear activeTurnId / close the thread), so `terminal` would falsely assert the session ended.
  // willRetry:true → codex is retrying → "retrying"; willRetry:false/absent → "exhausted".
  expect(codexNeutralToMa({ kind: EVENT.ERROR, message: "boom", raw: { willRetry: true } })).toEqual([
    { type: "session.error", error: { type: "unknown_error", message: "boom", retry_status: { type: "retrying" } } },
  ]);
  expect(codexNeutralToMa({ kind: EVENT.ERROR, message: "boom", raw: { willRetry: false } })).toEqual([
    { type: "session.error", error: { type: "unknown_error", message: "boom", retry_status: { type: "exhausted" } } },
  ]);
  // absent willRetry (older codex / no raw) → conservative "exhausted" (never the false "terminal").
  expect(codexNeutralToMa({ kind: EVENT.ERROR, message: "boom" })).toEqual([
    { type: "session.error", error: { type: "unknown_error", message: "boom", retry_status: { type: "exhausted" } } },
  ]);
});

test("codexNeutralToMa surfaces structured items as agent.tool_use, drops the rest", () => {
  expect(codexNeutralToMa({ kind: EVENT.ITEM, itemType: "commandExecution", item: { cmd: "ls" } })).toEqual([
    { type: "agent.tool_use", name: "commandExecution", input: { cmd: "ls" } },
  ]);
  expect(codexNeutralToMa({ kind: EVENT.ITEM, itemType: "agentMessage", item: {} })).toEqual([]); // non-tool item dropped
});

test("codexNeutralToMa drops deltas/raw/requires-action (driver handles gates)", () => {
  expect(codexNeutralToMa({ kind: EVENT.MESSAGE_DELTA, text: "x" })).toEqual([]);
  expect(codexNeutralToMa({ kind: EVENT.RAW, method: "m", params: {} })).toEqual([]);
  expect(codexNeutralToMa({ kind: EVENT.REQUIRES_ACTION, gateId: 1, actionType: "approval" })).toEqual([]);
});

test("maInboundToCodex maps user.message to inject with flattened text", () => {
  expect(maInboundToCodex({ type: "user.message", content: "go" })).toEqual({ kind: "inject", text: "go" });
  expect(maInboundToCodex({ type: "user.message", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toEqual({
    kind: "inject",
    text: "ab",
  });
});

test("maInboundToCodex maps interrupts and confirmations", () => {
  expect(maInboundToCodex({ type: "user.interrupt" })).toEqual({ kind: "interrupt" });
  expect(maInboundToCodex({ type: "interrupt" })).toEqual({ kind: "interrupt" });
  expect(maInboundToCodex({ type: "user.tool_confirmation", tool_use_id: "sevt_9", result: "allow" } as any)).toEqual({
    kind: "confirm",
    maEventId: "sevt_9",
    allow: true,
  });
  expect(maInboundToCodex({ type: "user.tool_confirmation", tool_use_id: "sevt_9", result: "deny" } as any)).toEqual({
    kind: "confirm",
    maEventId: "sevt_9",
    allow: false,
  });
});

test("maInboundToCodex returns none for unhandled types", () => {
  expect(maInboundToCodex({ type: "user.custom_tool_result", content: [] } as any)).toEqual({ kind: "none" });
});

test("textOfContent flattens string, block array, else empty", () => {
  expect(textOfContent("x")).toBe("x");
  expect(textOfContent([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("ab");
  expect(textOfContent(null)).toBe("");
});
