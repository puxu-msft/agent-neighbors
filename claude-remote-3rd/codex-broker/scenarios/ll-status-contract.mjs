import assert from "node:assert/strict";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { METHOD } from "../src/codex/protocol.mjs";
import { CATEGORY } from "../src/codex/events.mjs";
import { FakeCodexClient } from "./_lib.mjs";

const connectFn = async () => new FakeCodexClient({
  responses: {
    [METHOD.THREAD_START]: () => ({ thread: { id: "thr_status" } }),
    [METHOD.TURN_START]: () => ({ turn: { id: "turn_status" } }),
    [METHOD.TURN_INTERRUPT]: () => ({})
  }
});

const manager = new McpCodexManager({ cwd: "/repo", connectFn, pushNudges: false });
const opened = await manager.start({ label: "status-one", push: false });
manager.recvMode(opened.handle, { categories: [CATEGORY.TEXT] });
let status = manager.status(opened.handle);
assert.equal(status.handle, "status-one");
assert.equal(status.thread_id, "thr_status");
assert.equal(status.status, "idle");
assert.equal(status.mode, "pull");
assert.ok(status.categories.includes(CATEGORY.TEXT));
assert.equal(typeof status.last_activity_ms, "number");

await manager.send(opened.handle, "go");
manager.handles.get(opened.handle)._onEvent({ kind: "turn-started", turnId: "turn_status" });
status = manager.status(opened.handle);
assert.equal(status.status, "running");
assert.equal(typeof status.turn_age_ms, "number");
await manager.interrupt(opened.handle);
status = manager.status(opened.handle);
assert.equal(status.status, "idle", "successful interrupt leaves the handle idle");
assert.equal(status.turn_age_ms, null, "successful interrupt clears the completed turn age");
manager.recvMode(opened.handle, { mode: "push" });
assert.equal(manager.status(opened.handle).mode, "push");
assert.throws(() => manager.status("missing"), /unknown codex handle/);

await manager.stop(opened.handle);
console.log("ll-status-contract: OK");
