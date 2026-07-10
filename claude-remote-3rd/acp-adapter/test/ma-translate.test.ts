import { test, expect } from "bun:test";
import {
  maEventToSdk,
  synthResult,
  synthCancelledResult,
  synthErrorResult,
} from "../src/driver/ma-translate.ts";

test("agent.message -> assistant message with a text block", () => {
  expect(
    maEventToSdk({ type: "agent.message", data: { content: [{ type: "text", text: "hi" }] } }),
  ).toEqual({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
  });
});

test("agent.tool_use -> assistant message with a tool_use block (id/name/input)", () => {
  expect(
    maEventToSdk({
      type: "agent.tool_use",
      data: { id: "sevt_9", name: "Write", input: { p: 1 } },
    }),
  ).toEqual({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "sevt_9", name: "Write", input: { p: 1 } }],
    },
  });
});

test("agent.tool_result -> user message with a tool_result block referencing the event id", () => {
  expect(
    maEventToSdk({
      type: "agent.tool_result",
      data: { tool_use_id: "sevt_9", content: [{ type: "text", text: "ok" }], is_error: false },
    }),
  ).toEqual({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "sevt_9",
          content: [{ type: "text", text: "ok" }],
          is_error: false,
        },
      ],
    },
  });
});

test("lifecycle + requires_action events have no SdkMessage projection", () => {
  expect(maEventToSdk({ type: "session.status_running", data: {} })).toBeNull();
  expect(
    maEventToSdk({
      type: "session.status_idle",
      data: { stop_reason: { type: "requires_action", event_ids: ["x"] } },
    }),
  ).toBeNull();
});

test("synthResult maps MA stop_reason to an ACP-valid result stop_reason", () => {
  expect((synthResult({ type: "end_turn" }) as any).stop_reason).toBe("end_turn");
  expect((synthResult({ type: "retries_exhausted" }) as any).stop_reason).toBe("max_turn_requests");
  expect((synthCancelledResult() as any).stop_reason).toBe("cancelled");
  expect((synthErrorResult("boom") as any).is_error).toBe(true);
});
