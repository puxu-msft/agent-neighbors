import assert from "node:assert/strict";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { McpCodexHandle, CLAUDE_SENTINEL } from "../src/mcp/handle.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { CATEGORY } from "../src/codex/events.mjs";
import { METHOD, NOTIFY } from "../src/codex/protocol.mjs";
import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";

const CH = "notifications/claude/channel";
const STEER_OK = {
  [METHOD.THREAD_START]: () => ({ thread: { id: "thr_push" } }),
  [METHOD.TURN_START]: () => ({ turn: { id: "turn_push", status: "inProgress" } }),
  [METHOD.TURN_INTERRUPT]: () => ({})
};

const CASES = [
  {
    category: CATEGORY.MESSAGE,
    notify: [NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} directed` } }],
    expected: /<message\b[^>]*id="\d+"[^>]*turn="turn_push"[^>]*thread="thr_push"[\s\S]*directed[\s\S]*<\/message>/
  },
  {
    category: CATEGORY.TEXT,
    notify: [NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: "plain work" } }],
    expected: /<text\b[^>]*id="\d+"[^>]*turn="turn_push"[^>]*thread="thr_push"[\s\S]*plain work[\s\S]*<\/text>/
  },
  {
    category: CATEGORY.COMPLETION,
    notify: [NOTIFY.TURN_COMPLETED, { turn: { id: "turn_push", status: "completed" } }],
    expected: /<completion\b[^>]*id="\d+"[^>]*turn="turn_push"[^>]*status="completed"[^>]*thread="thr_push"/
  },
  {
    category: CATEGORY.ERROR,
    notify: [NOTIFY.ERROR, { turnId: "turn_push", error: { message: "push failure" } }],
    expected: /<status\b[^>]*state="error"[^>]*turn="turn_push"[^>]*id="\d+"[\s\S]*push failure[\s\S]*<\/status>/
  },
  {
    category: CATEGORY.LIFECYCLE,
    notify: [NOTIFY.TOKEN_USAGE_UPDATED, { turnId: "turn_push", tokenUsage: { total: { totalTokens: 7 }, modelContextWindow: 99 } }],
    expected: /<status\b[^>]*state="token-usage"[^>]*turn="turn_push"[^>]*id="\d+"[\s\S]*tokens=7\/99[\s\S]*<\/status>/
  },
  {
    category: CATEGORY.REASONING,
    notify: [NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "reasoning", summary: ["because"], content: ["details"] } }],
    expected: /<status\b[^>]*state="item"[^>]*turn="turn_push"[^>]*id="\d+"[\s\S]*&quot;category&quot;:&quot;reasoning&quot;[\s\S]*because[\s\S]*<\/status>/
  },
  {
    category: CATEGORY.COMMAND,
    notify: [NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "commandExecution", command: "pwd", cwd: "/repo", status: "completed", exitCode: 0 } }],
    expected: /<status\b[^>]*state="item"[^>]*turn="turn_push"[^>]*id="\d+"[\s\S]*&quot;category&quot;:&quot;command&quot;[\s\S]*pwd[\s\S]*<\/status>/
  },
  {
    category: CATEGORY.FILE_CHANGE,
    notify: [NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "fileChange", changes: [{ path: "a.txt", kind: "modify", diff: "+x" }] } }],
    expected: /<status\b[^>]*state="item"[^>]*turn="turn_push"[^>]*id="\d+"[\s\S]*&quot;category&quot;:&quot;file-change&quot;[\s\S]*a\.txt[\s\S]*<\/status>/
  },
  {
    category: CATEGORY.MCP_TOOL,
    notify: [NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "mcpToolCall", server: "svc", tool: "lookup", arguments: { q: "x" }, result: "ok" } }],
    expected: /<status\b[^>]*state="item"[^>]*turn="turn_push"[^>]*id="\d+"[\s\S]*&quot;category&quot;:&quot;mcp-tool&quot;[\s\S]*lookup[\s\S]*<\/status>/
  },
  {
    category: CATEGORY.PLAN,
    notify: [NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "plan", id: "p1", text: "step one" } }],
    expected: /<status\b[^>]*state="item"[^>]*turn="turn_push"[^>]*id="\d+"[\s\S]*&quot;category&quot;:&quot;plan&quot;[\s\S]*step one[\s\S]*<\/status>/
  }
];

async function makeHarness(categories) {
  const frames = [];
  const transport = { async start() {}, async send(message) { frames.push(message); }, async close() {}, onmessage: null, onclose: null, onerror: null };
  const manager = new McpCodexManager({});
  const { server } = buildServer(manager);
  await server.connect(transport);
  manager.notify = makeNotify(server);

  const client = new FakeCodexClient({ responses: STEER_OK });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();
  const handle = new McpCodexHandle(session, {
    handleId: "h_push",
    emitPush: true,
    pushFn: (payload) => manager._pushNudge(payload),
    bodyFn: (payload) => manager._pushBody(payload),
    completionFn: (payload) => manager._pushHandleCompletion(payload),
    eventFn: (payload) => manager._pushHandleEvent(payload),
    categories
  });
  await handle.send("start push contract turn");
  client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "turn_push" } });
  frames.splice(0);
  handle.pushedFullSeqs.clear();
  return { client, frames, handle };
}

const channelBodies = (frames) => frames.filter((frame) => frame.method === CH).map((frame) => frame.params?.content ?? "");

for (const testCase of CASES) {
  const { client, frames, handle } = await makeHarness([testCase.category]);
  client.emitNotification(...testCase.notify);
  const bodies = channelBodies(frames);
  const matches = bodies.filter((body) => testCase.expected.test(body));
  assert.equal(matches.length, 1, `${testCase.category} emits exactly one correctly presented push frame`);
  const pushedId = Number(matches[0].match(/\bid="(\d+)"/)?.[1]);
  assert.ok(handle.pushedFullSeqs.has(pushedId), `${testCase.category} records its pushed ring seq for poll de-duplication`);
}

for (const testCase of CASES.filter(({ category }) => ![CATEGORY.MESSAGE, CATEGORY.COMPLETION, CATEGORY.ERROR, CATEGORY.LIFECYCLE].includes(category))) {
  const { client, frames, handle } = await makeHarness([]);
  client.emitNotification(...testCase.notify);
  assert.equal(channelBodies(frames).length, 0, `${testCase.category} stays ring-only when categories omit it`);
  assert.ok(handle.buffer.some((event) => event.category === testCase.category), `${testCase.category} remains in the ring when push-filtered`);
}

{
  const { client, frames, handle } = await makeHarness([CATEGORY.REASONING]);
  handle.setRecvMode({ pushBody: false });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "reasoning", summary: ["signal only"], content: [] } });
  const bodies = channelBodies(frames);
  assert.equal(bodies.length, 1, "push_body=false emits one wake nudge for a rich event");
  assert.doesNotMatch(bodies[0], /signal only/, "push_body=false does not leak rich event content");
  assert.equal(handle.pushedFullSeqs.size, 0, "a wake-only rich event remains available to poll");
}

{
  const { client, frames, handle } = await makeHarness([CATEGORY.REASONING]);
  handle.setRecvMode({ mode: "pull" });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "reasoning", summary: ["before"], content: [] } });
  assert.equal(channelBodies(frames).length, 0, "an event produced before switching to push is not pushed");
  handle.setRecvMode({ mode: "push" });
  assert.equal(channelBodies(frames).length, 0, "switching to push does not replay an old ring event");
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { turnId: "turn_push", item: { type: "reasoning", summary: ["after"], content: [] } });
  assert.equal(channelBodies(frames).length, 1, "only an event produced after switching to push is pushed");
}

console.log("push-event-contract: OK");
