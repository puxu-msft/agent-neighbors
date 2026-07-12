import assert from "node:assert/strict";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { METHOD, NOTIFY } from "../src/codex/protocol.mjs";
import { CATEGORY } from "../src/codex/events.mjs";
import { FakeCodexClient } from "./_lib.mjs";

function fakeConnector() {
  const clients = [];
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: "thr_mode" } }),
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

const { connectFn, clients } = fakeConnector();
const manager = new McpCodexManager({ cwd: "/repo", connectFn, pushNudges: false });
const opened = await manager.start({ push: true, push_body: false, push_categories: [CATEGORY.REASONING] });
const handle = manager.handles.get(opened.handle);
assert.equal(manager.status(opened.handle).mode, "pull", "low-level manager.start ignores legacy receive params and always initializes pull");
assert.equal(handle.pushBody, true, "legacy push_body cannot mutate low-level initialization");
assert.ok(!manager.status(opened.handle).categories.includes(CATEGORY.REASONING), "legacy push_categories cannot mutate low-level initialization");

const pull = manager.recvMode(opened.handle, { mode: "pull", categories: [CATEGORY.REASONING], push_body: false });
assert.equal(pull.mode, "pull");
assert.equal(handle.emitPush, false);
assert.equal(handle.pushBody, false);
assert.ok(pull.categories.includes(CATEGORY.REASONING));

clients[0].emitNotification(NOTIFY.ITEM_COMPLETED, {
  threadId: handle.threadId,
  item: { type: "reasoning", summary: [], content: ["why"] }
});
assert.ok(manager.poll(opened.handle).some((event) => event.category === CATEGORY.REASONING), "ll_poll-style manager poll reads the persisted handle categories");

const push = manager.recvMode(opened.handle, { mode: "push", categories: [CATEGORY.TEXT], push_body: true });
assert.equal(push.mode, "push");
assert.equal(handle.emitPush, true);
assert.equal(handle.pushBody, true);
assert.ok(push.categories.includes(CATEGORY.TEXT));
assert.ok(!push.categories.includes(CATEGORY.REASONING), "a later categories assignment replaces optional categories rather than accumulating them");

assert.throws(() => manager.recvMode("missing", { mode: "pull" }), /unknown codex handle/);
await manager.stop(opened.handle);
console.log("recv-mode-contract: OK");
