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
