import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "../../rc-bridge/engine/index.mjs";
import { createBridgeDriver } from "../bridge-driver";

test("bridge-driver enqueues a work item on the rc-bridge engine for the session", () => {
  const engine = createEngine(mkdtempSync(join(tmpdir(), "bd-")));
  const driver = createBridgeDriver({ engine });
  driver.start({ sessionId: "sess_1" });
  expect(engine.claimWork(1000, 0)?.sessionId).toBe("sess_1"); // work was enqueued
});

test("handleWorkerEvent maps assistant/tool/result like cloud and dedups a duplicate result", () => {
  const engine = createEngine(mkdtempSync(join(tmpdir(), "bd-")));
  const seen: string[] = [];
  const driver = createBridgeDriver({ engine, onEvent: (e) => seen.push(e.type) });
  driver.handleWorkerEvent({ events: [
    { payload: { type: "assistant", message: { content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "t1", name: "ls", input: {} }] } } },
    { payload: { type: "result", subtype: "success" } },
    { payload: { type: "result", subtype: "success" } }, // duplicate — must not double-terminate
  ] });
  expect(seen).toContain("agent.message");
  expect(seen).toContain("agent.tool_use");
  expect(seen.filter((t) => t === "session.status_idle").length).toBe(1);
});

test("an error result surfaces session.error + one terminated, deduped across a batch", () => {
  const engine = createEngine(mkdtempSync(join(tmpdir(), "bd-")));
  const seen: string[] = [];
  const driver = createBridgeDriver({ engine, onEvent: (e) => seen.push(e.type) });
  driver.handleWorkerEvent({ events: [
    { payload: { type: "result", subtype: "error", is_error: true, result: "boom" } },
    { payload: { type: "result", subtype: "error", is_error: true, result: "boom" } },
  ] });
  expect(seen).toContain("session.error"); // error always passes through
  expect(seen.filter((t) => t === "session.status_terminated").length).toBe(1);
});
