/**
 * Category-driven push contract. Directed MESSAGE is mandatory; optional TEXT is
 * controlled by the handle's runtime categories state. push_filter no longer exists.
 */
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { McpCodexHandle, CLAUDE_SENTINEL } from "../src/mcp/handle.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { CATEGORY } from "../src/codex/events.mjs";
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";

let failures = 0;
function check(label, condition) { const ok = !!condition; console.log(`${ok ? "✓" : "✗"} ${label}`); if (!ok) failures++; }
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const CH = "notifications/claude/channel";
const STEER_OK = {
  [METHOD.THREAD_START]: () => ({ thread: { id: "thr_1" } }),
  [METHOD.TURN_START]: () => ({ turn: { id: "t1" } }),
  [METHOD.TURN_STEER]: (params) => ({ turn: { id: params.expectedTurnId } }),
  [METHOD.TURN_INTERRUPT]: () => ({})
};

async function makeOracle() {
  const frames = [];
  const transport = { async start() {}, async send(message) { frames.push(message); }, async close() {}, onmessage: null, onclose: null, onerror: null };
  const manager = new McpCodexManager({});
  const { server } = buildServer(manager);
  await server.connect(transport);
  manager.notify = makeNotify(server);
  return { manager, frames };
}

async function handleWith(manager, categories) {
  const client = new FakeCodexClient({ responses: STEER_OK });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();
  const handle = new McpCodexHandle(session, { handleId: "h1", emitPush: true, pushFn: (payload) => manager._pushNudge(payload), bodyFn: (payload) => manager._pushBody(payload) });
  if (categories) handle.setRecvMode({ categories });
  return client;
}

async function emitTwoMessages(client) {
  client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "t1" } });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: "plain narration" } });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} hey supervisor` } });
  await settle();
}

const bodyCount = (frames) => frames.filter((frame) => frame.method === CH && /<codex handle="h1">/.test(frame.params?.content ?? "")).length;

{
  const { manager, frames } = await makeOracle();
  const client = await handleWith(manager);
  await emitTwoMessages(client);
  check("default categories push only the directed MESSAGE", bodyCount(frames) === 1);
  check("directed MESSAGE carries the supervisor line", frames.some((frame) => /hey supervisor/.test(frame.params?.content ?? "")));
  check("default categories do not push plain TEXT", !frames.some((frame) => /plain narration/.test(frame.params?.content ?? "")));
}

{
  const { manager, frames } = await makeOracle();
  const client = await handleWith(manager, [CATEGORY.TEXT]);
  await emitTwoMessages(client);
  check("categories including TEXT push both text and directed message", bodyCount(frames) === 2);
}

{
  const count = 7;
  const { manager, frames } = await makeOracle();
  const client = await handleWith(manager, [CATEGORY.TEXT]);
  client.emitNotification(NOTIFY.TURN_STARTED, { turn: { id: "t1" } });
  for (let i = 0; i < count; i++) client.emitNotification(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: `msg ${i}` } });
  await settle();
  check(`TEXT fan-out N=${count}: push count == N`, bodyCount(frames) === count);
}

console.log(failures === 0 ? "\nPASS" : `\nFAIL: ${failures}`);
if (failures > 0) process.exit(1);
