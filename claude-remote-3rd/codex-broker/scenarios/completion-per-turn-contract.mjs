import assert from "node:assert";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { CATEGORY, CLAUDE_SENTINEL } from "../src/codex/events.mjs";
import { METHOD, NOTIFY } from "../src/codex/protocol.mjs";
import { FakeCodexClient } from "./_lib.mjs";

function manualConnector() {
  const clients = [];
  let threadSeq = 0;
  let turnSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++threadSeq}` } }),
        [METHOD.TURN_START]: () => ({ turn: { id: `turn_${++turnSeq}`, status: "inProgress" } }),
        [METHOD.TURN_STEER]: (params) => ({ turn: { id: params.expectedTurnId } }),
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

function makeManager() {
  const { connectFn, clients } = manualConnector();
  const frames = [];
  const manager = new McpCodexManager({ cwd: "/repo", connectFn });
  manager.notify = (message, meta) => frames.push({ message, meta });
  const emitFor = (handle) => {
    const client = clients.find((candidate) => candidate.sent.some((request) => request.params?.threadId === handle.threadId)) ?? clients.at(-1);
    return (method, params) => client.emitNotification(method, { threadId: handle.threadId, ...params });
  };
  return { manager, frames, emitFor };
}

function emitTurn(emit, turnId, texts, { directed = [] } = {}) {
  emit(NOTIFY.TURN_STARTED, { turnId });
  for (const text of texts) emit(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text } });
  for (const text of directed) emit(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} ${text}` } });
  emit(NOTIFY.TURN_COMPLETED, { turnId, turn: { status: "completed" } });
}

// Raw ll_send turns generate a completion in the common handle path, even in pull mode.
{
  const { manager, emitFor } = makeManager();
  const { handle: handleId } = await manager.start({ push: false });
  const handle = manager.handles.get(handleId);
  await manager.send(handleId, "raw work");
  const turnId = handle.session.activeTurnId;
  emitTurn(emitFor(handle), turnId, ["working", "final answer"]);
  const completionSeq = handle.latestCompletionSeq;
  assert.equal(handle.collected, false, "pure-pull completion remains uncollected before poll");
  assert.equal(handle.pushedFullSeqs.has(completionSeq), false, "pure-pull completion is never acknowledged as a full push");
  const firstPollCompletions = manager.poll(handleId, []).filter((event) => event.kind === "completion");
  assert.equal(firstPollCompletions.length, 1, "first pure-pull poll delivers exactly one completion");
  const [completion] = firstPollCompletions;
  assert.equal(completion.seq, completionSeq, "pure-pull completion keeps its ring seq");
  assert.equal(completion.category, CATEGORY.COMPLETION);
  assert.equal(completion.text, "working\nfinal answer", "completion carries the text accumulator tail");
  assert.equal(completion.from_turn, turnId);
  assert.equal("message_refs" in completion, false, "non-empty text completion omits message_refs");
  assert.equal(handle.collected, true, "polling the latest completion marks that completion collected");
  assert.equal(manager.poll(handleId, []).some((event) => event.kind === "completion"), false, "second pure-pull poll does not repeat the completion");
  assert.equal(handle.pushedFullSeqs.has(completionSeq), false, "pure-pull completion seq never enters full-push de-duplication");
  await manager.stop(handleId);
}

// Spawn uses the same producer, pushes one rich completion, and poll de-duplicates that seq.
{
  const { manager, frames, emitFor } = makeManager();
  const result = await manager.spawn({ prompt: "background work" });
  const handle = manager.handles.get(result.handle);
  const turnId = handle.session.activeTurnId;
  const emit = emitFor(handle);
  emit(NOTIFY.TURN_STARTED, { turnId });
  emit(NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text: "spawn result" } });
  emit(NOTIFY.TOKEN_USAGE_UPDATED, { turnId, tokenUsage: { total: { totalTokens: 42 }, modelContextWindow: 1000 } });
  emit(NOTIFY.ERROR, { message: "non-fatal completion error" });
  emit(NOTIFY.TURN_COMPLETED, { turnId, turn: { status: "completed" } });
  const completions = frames.filter((frame) => /<completion\b(?![^>]*delivery="nudge")/.test(frame.message));
  assert.equal(completions.length, 1, "a completed spawn turn pushes exactly one completion frame");
  assert.match(completions[0].message, /spawn result/);
  assert.match(completions[0].message, /status="completed-with-errors"/);
  assert.match(completions[0].message, /tokens_total="42"/);
  assert.match(completions[0].message, /errors="1"/, "completionFn preserves the rich status/tokens/errors frame");
  const pushedCompletionSeq = handle.latestCompletionSeq;
  assert.equal(handle.collected, true, "a full completion push marks the handle collected");
  assert.equal(handle.pushedFullSeqs.has(pushedCompletionSeq), true, "a successful rich completion push acknowledges its ring seq");
  manager.recvMode(result.handle, { mode: "pull" });
  assert.equal(manager.poll(result.handle, []).some((event) => event.kind === "completion" && event.seq === pushedCompletionSeq), false, "poll still suppresses the rich-pushed completion after switching the handle to pull");
  await manager.stop(result.handle);
}

// A failed rich completion handoff never acknowledges/de-duplicates the ring seq.
// Both an explicit false result and a thrown error are best-effort failures; the first poll recovers the completion.
for (const [label, completionFn] of [
  ["false", () => false],
  ["throw", () => { throw new Error("channel handoff failed"); }]
]) {
  const { manager, emitFor } = makeManager();
  const { handle: handleId } = await manager.start();
  const handle = manager.handles.get(handleId);
  handle.completionFn = completionFn;
  manager.recvMode(handleId, { mode: "push", push_body: true });
  await manager.send(handleId, `failed push ${label}`);
  const turnId = handle.session.activeTurnId;
  emitTurn(emitFor(handle), turnId, [`recover ${label}`]);
  const completionSeq = handle.latestCompletionSeq;

  assert.equal(handle.pushedFullSeqs.has(completionSeq), false, `${label} completion push failure does not acknowledge the ring seq`);
  assert.equal(handle.collected, false, `${label} completion push failure leaves the completion uncollected`);
  const first = manager.poll(handleId, []).filter((event) => event.kind === "completion" && event.seq === completionSeq);
  assert.equal(first.length, 1, `${label} completion push failure falls back to one poll delivery`);
  assert.equal(first[0].text, `recover ${label}`);
  assert.equal(manager.poll(handleId, []).some((event) => event.kind === "completion" && event.seq === completionSeq), false, `${label} fallback completion is not repeated by a second poll`);
  await manager.stop(handleId);
}

// push_body=false sends only a wake nudge. The full completion remains uncollected in the ring
// until ll_poll consumes it; no rich completion body may be acknowledged or de-duplicated early.
{
  const { manager, frames, emitFor } = makeManager();
  const { handle: handleId } = await manager.start();
  const handle = manager.handles.get(handleId);
  manager.recvMode(handleId, { mode: "push", push_body: false });
  await manager.send(handleId, "quiet pushed work");
  const turnId = handle.session.activeTurnId;
  emitTurn(emitFor(handle), turnId, ["full result must stay pullable"]);

  assert.equal(frames.filter((frame) => /<completion\b(?![^>]*delivery="nudge")/.test(frame.message)).length, 0, "push_body=false must not push a rich completion body");
  assert.equal(frames.filter((frame) => /<completion\b[^>]*delivery="nudge"/.test(frame.message)).length, 1, "push_body=false emits one completion wake nudge");
  assert.equal(frames.some((frame) => /full result must stay pullable/.test(frame.message)), false, "wake nudge contains no completion body");
  assert.equal(handle.collected, false, "a wake nudge is not full completion delivery");
  assert.equal(handle.pushedFullSeqs.has(handle.latestCompletionSeq), false, "a nudged completion is not marked as fully pushed");

  const completion = manager.poll(handleId, []).find((event) => event.kind === "completion");
  assert.equal(completion?.text, "full result must stay pullable", "ll_poll still delivers the full completion after a nudge");
  assert.equal(handle.collected, true, "polling, not nudging, collects the completion");
  await manager.stop(handleId);
}

// A truly empty turn omits message_refs: absence means no parallel directed-message delivery.
{
  const { manager, emitFor } = makeManager();
  const { handle: handleId } = await manager.start({ push: false });
  const handle = manager.handles.get(handleId);
  await manager.send(handleId, "no output");
  const turnId = handle.session.activeTurnId;
  emitTurn(emitFor(handle), turnId, []);
  const completion = manager.poll(handleId, []).find((event) => event.kind === "completion");
  assert.equal(completion.text, "");
  assert.equal("message_refs" in completion, false, "truly empty completion omits message_refs");
  await manager.stop(handleId);
}

// An empty text conclusion explicitly references directed message seqs from the same turn.
{
  const { manager, emitFor } = makeManager();
  const { handle: handleId } = await manager.start({ push: false });
  const handle = manager.handles.get(handleId);
  await manager.send(handleId, "directed only");
  const turnId = handle.session.activeTurnId;
  emitTurn(emitFor(handle), turnId, [], { directed: ["deliver this", "and this"] });
  const events = manager.poll(handleId, []);
  const messages = events.filter((event) => event.category === CATEGORY.MESSAGE);
  const completion = events.find((event) => event.kind === "completion");
  assert.equal(completion.text, "");
  assert.equal(messages.length, 2);
  assert.deepEqual(completion.message_refs, messages.map((event) => event.seq), "empty completion references this turn's directed message seqs");
  await manager.stop(handleId);
}

// Raw turns in push mode also use one rich completion frame rather than a nudge + private frame.
{
  const { manager, frames, emitFor } = makeManager();
  const { handle: handleId } = await manager.start();
  const handle = manager.handles.get(handleId);
  manager.recvMode(handleId, { mode: "push" });
  await manager.send(handleId, "raw pushed work");
  const turnId = handle.session.activeTurnId;
  emitTurn(emitFor(handle), turnId, ["raw pushed result"]);
  assert.equal(frames.filter((frame) => /<completion\b(?![^>]*delivery="nudge")/.test(frame.message)).length, 1);
  assert.equal(frames.some((frame) => /<completion\b[^>]*delivery="nudge"/.test(frame.message)), false, "completion is not double-pushed as a generic nudge");
  await manager.stop(handleId);
}

console.log("completion-per-turn-contract: OK");
