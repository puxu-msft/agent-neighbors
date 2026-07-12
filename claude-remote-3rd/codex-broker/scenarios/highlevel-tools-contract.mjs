import assert from "node:assert/strict";
import { codexTools } from "../src/mcp/tools.mjs";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { METHOD } from "../src/codex/protocol.mjs";
import { CATEGORY } from "../src/codex/events.mjs";
import { FakeCodexClient } from "./_lib.mjs";

const CONTROL_CATEGORIES = [CATEGORY.MESSAGE, CATEGORY.COMPLETION, CATEGORY.GATE, CATEGORY.ERROR, CATEGORY.LIFECYCLE];
const body = (result) => result.content[0].text;
const calls = [];
const manager = {
  async start(args) {
    calls.push(["start", args]);
    return { handle: args.label ?? "opened", thread_id: "thr_opened" };
  },
  async spawn(args) {
    calls.push(["spawn", args]);
    return { handle: "spawned", thread_id: "thr_spawned", status: args.prompt === undefined ? "idle" : "running" };
  },
  async send(handle, text) {
    calls.push(["send", handle, text]);
    return { status: "ok", turn_id: "turn_send" };
  },
  answer(handle, gateId, decision, input) {
    calls.push(["answer", handle, gateId, decision, input]);
    return { ok: true };
  },
  async interrupt(handle) {
    calls.push(["interrupt", handle]);
  },
  recvMode(handle, options) {
    calls.push(["recvMode", handle, options]);
    return { handle, thread_id: `thr_${handle}`, status: "idle", mode: options.mode, categories: options.categories ?? CONTROL_CATEGORIES, turn_age_ms: null, open_gates: 0, last_activity_ms: 0 };
  },
  poll(handle) {
    calls.push(["poll", handle]);
    return [{ kind: "message", text: "pulled" }];
  },
  status(handle) {
    calls.push(["status", handle]);
    return { handle, thread_id: `thr_${handle}`, status: "idle", mode: "push", categories: CONTROL_CATEGORIES, turn_age_ms: null, open_gates: 0, last_activity_ms: 0 };
  },
  async stop(handle) {
    calls.push(["stop", handle]);
    return { ok: true };
  },
  async resume(args) {
    calls.push(["resume", args]);
    return { handle: args.label ?? "resumed", thread_id: args.thread_id ?? "thr_resumed" };
  }
};

const tools = codexTools(manager);
const tool = (name) => tools.find((candidate) => candidate.name === name);

// spawn is ll_open + push recv mode, with an optional first prompt through the
// manager's existing open+send composition.
assert.equal(tool("spawn").params.prompt.required, false);
await tool("spawn").handler({ label: "spawned" });
assert.deepEqual(calls.splice(0), [
  ["start", { label: "spawned", reapMode: "after-completion" }],
  ["recvMode", "spawned", { mode: "push", categories: CONTROL_CATEGORIES, push_body: true }]
]);
await tool("spawn").handler({ prompt: "first", label: "prompted" });
assert.deepEqual(calls.splice(0), [["spawn", { prompt: "first", label: "prompted", categories: CONTROL_CATEGORIES, push_body: true }]]);

// send is exactly-one-of text / gate_id / interrupt:true. Empty text is a real send.
assert.match(body(await tool("send").handler({ handle: "h", text: "" })), /sent/);
assert.deepEqual(calls.splice(0), [["send", "h", ""]]);
assert.match(body(await tool("send").handler({ handle: "h", gate_id: "g1", decision: "approve", input: { q: ["yes"] } })), /answered/);
assert.deepEqual(calls.splice(0), [["answer", "h", "g1", "approve", { q: ["yes"] }]]);
assert.match(body(await tool("send").handler({ handle: "h", interrupt: true })), /interrupted/);
assert.deepEqual(calls.splice(0), [["interrupt", "h"]]);

for (const args of [
  { handle: "h" },
  { handle: "h", interrupt: false },
  { handle: "h", text: "x", gate_id: "g1", decision: "approve" },
  { handle: "h", text: "x", interrupt: true }
]) {
  assert.match(body(await tool("send").handler(args)), /send failed.*exactly one intent/i);
  assert.deepEqual(calls.splice(0), []);
}
for (const args of [
  { handle: "h", gate_id: "g1" },
  { handle: "h", gate_id: "g1", input: { q: ["yes"] } }
]) {
  assert.match(body(await tool("send").handler(args)), /send failed.*decision/i);
  assert.deepEqual(calls.splice(0), []);
}

// poll and recv switch the shared receive mode before returning pull events/status.
assert.match(tool("poll").description, /stops push.*every other role sharing/i);
assert.match(body(await tool("poll").handler({ handle: "h", categories: [CATEGORY.TEXT] })), /pulled/);
assert.deepEqual(calls.splice(0), [
  ["recvMode", "h", { mode: "pull", categories: [CATEGORY.TEXT] }],
  ["poll", "h"]
]);
await tool("recv").handler({ handle: "h", categories: [CATEGORY.REASONING], push_body: false });
assert.deepEqual(calls.splice(0), [
  ["recvMode", "h", { mode: "push", categories: [CATEGORY.REASONING], push_body: false }],
  ["status", "h"]
]);

// stop is ll_stop; high-level resume reattaches then enters push with control defaults.
await tool("stop").handler({ handle: "h" });
assert.deepEqual(calls.splice(0), [["stop", "h"]]);
await tool("resume").handler({ thread_id: "thr_old", label: "again" });
assert.deepEqual(calls.splice(0), [
  ["resume", { thread_id: "thr_old", label: "again" }],
  ["recvMode", "again", { mode: "push", categories: CONTROL_CATEGORIES, push_body: true }]
]);

// Real-manager proof: high-level spawn composes bare-open pull into push, with the control
// categories and body enabled, and does not start a turn when prompt is omitted.
const clients = [];
const connectFn = async () => {
  const client = new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_real_spawn" } }),
      [METHOD.TURN_START]: () => ({ turn: { id: "turn_real_spawn" } })
    }
  });
  clients.push(client);
  return client;
};
const realManager = new McpCodexManager({ cwd: "/repo", connectFn, pushNudges: false });
const realSpawn = codexTools(realManager).find((candidate) => candidate.name === "spawn");
await realSpawn.handler({ label: "real-spawn" });
const realStatus = realManager.status("real-spawn");
assert.equal(realStatus.mode, "push");
assert.equal(realManager.handles.get("real-spawn").pushBody, true);
assert.deepEqual(new Set(realStatus.categories), new Set(CONTROL_CATEGORIES));
assert.equal(clients[0].sent.some((entry) => entry.method === METHOD.TURN_START), false, "omitted prompt must not start a turn");
assert.equal(clients.length, 1);
await realManager.stop("real-spawn");

console.log("highlevel-tools-contract: OK");
