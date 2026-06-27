import { test, expect } from "bun:test";
import { formatSse, heartbeat } from "../core/sse";

test("formatSse emits event + data lines with the dotted full type and blank-line terminator", () => {
  const frame = formatSse("session.status_idle", { type: "session.status_idle", id: "sevt_1" });
  expect(frame).toBe('event: session.status_idle\ndata: {"type":"session.status_idle","id":"sevt_1"}\n\n');
});

test("heartbeat is an SSE comment line", () => {
  expect(heartbeat()).toBe(": heartbeat\n\n");
});
