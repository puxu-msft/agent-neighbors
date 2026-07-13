import assert from "node:assert/strict";
import { codexTools } from "../src/mcp/tools.mjs";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { METHOD, NOTIFY } from "../src/codex/protocol.mjs";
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
    calls.push(["legacy-spawn-bypass", args]);
    throw new Error("high-level spawn must compose low-level manager seams");
  },
  armSpawnBackstop(handle, turnId, timeoutMs) {
    calls.push(["armSpawnBackstop", handle, turnId, timeoutMs]);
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

// spawn is observably ll_open -> ll_recv_mode(push) -> optional ll_send, then the
// background-only death backstop is armed orthogonally after the low-level send.
assert.equal(tool("spawn").params.prompt.required, false);
await tool("spawn").handler({ label: "spawned", push_body: false });
assert.deepEqual(calls.splice(0), [
  ["start", { label: "spawned", reapMode: "after-completion" }],
  ["recvMode", "spawned", { mode: "push", categories: CONTROL_CATEGORIES, push_body: false }]
]);
await tool("spawn").handler({ prompt: "first", label: "prompted", push_body: false, timeout_ms: 1234 });
assert.deepEqual(calls.splice(0), [
  ["start", { label: "prompted", reapMode: "after-completion" }],
  ["recvMode", "prompted", { mode: "push", categories: CONTROL_CATEGORIES, push_body: false }],
  ["send", "prompted", "first"],
  ["armSpawnBackstop", "prompted", "turn_send", 1234]
]);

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

// Real-manager proof: both prompt branches compose the same bare-open pull into push policy;
// the prompt branch then uses manager.send (not session.inject) and retains spawn backstop state.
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

await realSpawn.handler({ prompt: "real first", label: "real-prompt", push_body: false, timeout_ms: 60_000 });
const promptedHandle = realManager.handles.get("real-prompt");
assert.equal(realManager.status("real-prompt").mode, "push");
assert.equal(promptedHandle.pushBody, false, "prompted spawn must honor push_body=false");
assert.equal(promptedHandle.backgroundTurn, true, "prompted spawn retains its background watchdog exemption");
assert.equal(promptedHandle._bgCleanups.length, 1, "prompted spawn arms exactly one death backstop cleanup");
assert.equal(clients[0].sent.filter((entry) => entry.method === METHOD.TURN_START).length, 1, "prompted spawn sends exactly one first turn");
await realManager.stop("real-prompt");

// Miss-edge regression: a real manager can receive the entire first-turn lifecycle after the
// turn/start response resolves but before manager.send() resumes its async continuation. The
// completion is already delivered through the common handle path, so late backstop assembly is
// successful no-op rather than translating a completed spawn into `[spawn failed]`.
{
  let fastClient;
  const fastFrames = [];
  const fastConnectFn = async () => {
    fastClient = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: "thr_fast" } }),
        [METHOD.TURN_START]: () => ({
          turn: {
            get id() {
              // The response is already being consumed by CodexSession.inject. Queue the rest of
              // the same stdout batch now: it runs after inject records the id, but before the
              // awaiting handle/manager/tool continuations resume.
              queueMicrotask(() => {
                fastClient.emitNotification(NOTIFY.TURN_STARTED, { threadId: "thr_fast", turnId: "turn_fast" });
                fastClient.emitNotification(NOTIFY.ITEM_COMPLETED, { threadId: "thr_fast", item: { type: "agentMessage", text: "fast non-empty result" } });
                fastClient.emitNotification(NOTIFY.TURN_COMPLETED, { threadId: "thr_fast", turnId: "turn_fast", turn: { status: "completed" } });
              });
              return "turn_fast";
            }
          }
        })
      }
    });
    return fastClient;
  };
  const fastManager = new McpCodexManager({ cwd: "/repo", connectFn: fastConnectFn, pushNudges: false });
  fastManager.notify = (message, meta) => fastFrames.push({ message, meta });
  const fastSpawn = codexTools(fastManager).find((candidate) => candidate.name === "spawn");
  const receipt = body(await fastSpawn.handler({ prompt: "finish before arm", label: "fast-spawn" }));
  const fastHandle = fastManager.handles.get("fast-spawn");
  assert.doesNotMatch(receipt, /\[spawn failed\]/, "already-terminal first turn remains a successful spawn");
  assert.equal(fastFrames.filter((frame) => /<codex handle="fast-spawn">\n<completion\b/.test(frame.message)).length, 1, "fast completion emits exactly one rich frame");
  assert.equal(fastHandle.buffer.filter((event) => event.kind === "completion").length, 1, "ring contains exactly one completion");
  assert.equal(fastHandle.backgroundTurn, false, "completed turn does not retain background watchdog exemption");
  assert.equal(fastHandle._bgCleanups.length, 0, "already-terminal turn installs no listener or timer cleanup");

  // Late duplicate lifecycle and an explicit late backstop attempt remain side-effect free.
  fastClient.emitNotification(NOTIFY.TURN_COMPLETED, { threadId: "thr_fast", turnId: "turn_fast", turn: { status: "completed" } });
  await fastManager._spawnDeathBackstop("fast-spawn", "turn_fast", "thr_fast");
  assert.equal(fastFrames.filter((frame) => /<codex handle="fast-spawn">\n<completion\b/.test(frame.message)).length, 1, "late terminal sources do not emit a second frame");
  assert.equal(fastHandle.buffer.filter((event) => event.kind === "completion").length, 1, "late terminal sources do not append a second completion");
  assert.throws(() => fastManager.armSpawnBackstop("fast-spawn", "turn_never", 60_000), /inactive turn turn_never/, "a never-accepted target still fails");
  fastHandle.session.activeTurnId = "turn_other";
  assert.throws(() => fastManager.armSpawnBackstop("fast-spawn", "turn_fast", 60_000), /inactive turn turn_fast/, "an already-terminal target still fails while another turn is active");
  fastHandle.session.activeTurnId = null;
  await fastManager.stop("fast-spawn");
}

// Interrupt-before-arm regression: use the real manager/tool composition, but schedule a successful
// manager interrupt in the exact seam after send accepted the turn and before spawn arms its backstop.
// Interrupt is terminal at the session layer but intentionally produces no completion frame.
{
  const interruptClient = new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_interrupt_before_arm" } }),
      [METHOD.TURN_START]: () => ({ turn: { id: "turn_interrupt_before_arm" } })
    }
  });
  const interruptManager = new McpCodexManager({ cwd: "/repo", connectFn: async () => interruptClient, pushNudges: false });
  const ordinarySend = interruptManager.send.bind(interruptManager);
  interruptManager.send = async (handleId, text) => {
    const sent = await ordinarySend(handleId, text);
    await new Promise((resolve, reject) => {
      queueMicrotask(() => interruptManager.interrupt(handleId).then(resolve, reject));
    });
    return sent;
  };
  const interruptSpawn = codexTools(interruptManager).find((candidate) => candidate.name === "spawn");
  const receipt = body(await interruptSpawn.handler({ prompt: "interrupt before arm", label: "interrupted-spawn" }));
  const interruptedHandle = interruptManager.handles.get("interrupted-spawn");
  assert.match(receipt, /\[spawn failed\].*inactive turn turn_interrupt_before_arm/i, "an interrupted turn without completion must fail spawn assembly");
  assert.equal(interruptedHandle.session.isTurnTerminal("turn_interrupt_before_arm"), true, "successful interrupt still records a terminal session turn");
  assert.equal(interruptedHandle.buffer.filter((event) => event.kind === "completion").length, 0, "interrupt intentionally produces no completion");
  assert.equal(interruptedHandle._bgCleanups.length, 0, "failed assembly installs no listener or timer cleanup");
  await interruptManager.stop("interrupted-spawn");
}

// Completion-then-exit-before-arm regression: the common handle path emits the sole completion and
// the app-server dies in the same microtask batch. A completed spawn remains successful because the
// already-produced result is available through rich push/ring even though no live connection remains.
{
  let exitClient;
  const exitFrames = [];
  const exitManager = new McpCodexManager({
    cwd: "/repo",
    pushNudges: false,
    connectFn: async () => {
      exitClient = new FakeCodexClient({
        responses: {
          [METHOD.THREAD_START]: () => ({ thread: { id: "thr_complete_then_exit" } }),
          [METHOD.TURN_START]: () => ({
            turn: {
              get id() {
                queueMicrotask(() => {
                  exitClient.emitNotification(NOTIFY.TURN_STARTED, { threadId: "thr_complete_then_exit", turnId: "turn_complete_then_exit" });
                  exitClient.emitNotification(NOTIFY.ITEM_COMPLETED, { threadId: "thr_complete_then_exit", item: { type: "agentMessage", text: "completed before connection exit" } });
                  exitClient.emitNotification(NOTIFY.TURN_COMPLETED, { threadId: "thr_complete_then_exit", turnId: "turn_complete_then_exit", turn: { status: "completed" } });
                  exitClient.simulateExit();
                });
                return "turn_complete_then_exit";
              }
            }
          })
        }
      });
      return exitClient;
    }
  });
  exitManager.notify = (message, meta) => exitFrames.push({ message, meta });
  const exitSpawn = codexTools(exitManager).find((candidate) => candidate.name === "spawn");
  const receipt = body(await exitSpawn.handler({ prompt: "complete then exit", label: "complete-then-exit" }));
  const exitHandle = exitManager.handles.get("complete-then-exit");
  assert.equal(exitManager.connectionDead, true, "the app-server exit is observed before backstop assembly returns");
  assert.doesNotMatch(receipt, /\[spawn failed\]/, "post-completion connection death must not reverse a successful spawn");
  assert.equal(exitFrames.filter((frame) => /<codex handle="complete-then-exit">\n<completion\b/.test(frame.message)).length, 1, "completion is richly pushed exactly once before exit");
  assert.equal(exitHandle.buffer.filter((event) => event.kind === "completion").length, 1, "completion remains in the ring after exit");
  assert.equal(exitHandle._bgCleanups.length, 0, "already-completed turn installs no backstop cleanup after exit");
  await exitManager.stop("complete-then-exit");
}

console.log("highlevel-tools-contract: OK");
