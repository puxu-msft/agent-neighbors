/**
 * spawn-accumulator-contract — $0 handle-level contract for the generalized
 * live/finalized accumulator (post-Phase-2: no more two-slot armDistillTurn gating — ANY
 * turn, raw or background, feeds liveAccumulator/lastFinalizedSnapshot unconditionally).
 * Drives a real CodexSession over a FakeCodexClient and feeds REAL codex notifications,
 * so the neutral-event normalization path (events.mjs) is the oracle — not the
 * accumulator's own shapes.
 *
 * Covers: AC4c (turn-scoped reset/finalize, generalized), AC17 (ring fed for every turn), part of AC6.
 *
 * Run: bun scenarios/spawn-accumulator-contract.mjs
 */
import { CodexSession } from "../src/codex/session.mjs";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { NOTIFY } from "../src/codex/protocol.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";
import { CLAUDE_SENTINEL } from "../src/codex/events.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function makeHandle() {
  const client = new FakeCodexClient({ responses: {} });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();
  const handle = new McpCodexHandle(session, { handleId: "h1" });
  return { client, session, handle };
}

const agentMessage = (text) => [NOTIFY.ITEM_COMPLETED, { item: { type: "agentMessage", text } }];
const tokenUsage = (total, ctx) => [NOTIFY.TOKEN_USAGE_UPDATED, { tokenUsage: { total: { totalTokens: total }, modelContextWindow: ctx } }];
const turnStarted = (turnId) => [NOTIFY.TURN_STARTED, { turnId }];
const turnCompleted = (turnId, status = "completed") => [NOTIFY.TURN_COMPLETED, { turnId, turn: { status } }];
const errorNote = (message) => [NOTIFY.ERROR, { error: { message } }];

async function run() {
  const { client, handle } = await makeHandle();
  const emit = (pair) => client.emitNotification(pair[0], pair[1]);

  // ---- turn t1: feed two messages + tokens, complete (accumulator resets on TURN_STARTED,
  // no more armDistillTurn — the reset is unconditional/every-turn post-Phase-2) ----
  emit(turnStarted("t1"));
  check("TURN_STARTED resets the live accumulator (from_turn set, messages empty)", handle.liveAccumulator.from_turn === "t1" && handle.liveAccumulator.messages.length === 0);
  emit(agentMessage(`${CLAUDE_SENTINEL} hello`));
  emit(agentMessage(`${CLAUDE_SENTINEL} world`));
  emit(tokenUsage(120, 200000));
  emit(turnCompleted("t1"));

  check("TURN_COMPLETED finalizes the snapshot", handle.lastFinalizedSnapshot != null);
  check("snapshot joins the distilled messages", handle.lastFinalizedSnapshot?.text === `${CLAUDE_SENTINEL} hello\n${CLAUDE_SENTINEL} world`);
  check("snapshot carries from_turn", handle.lastFinalizedSnapshot?.from_turn === "t1");
  check("snapshot carries tokens", handle.lastFinalizedSnapshot?.tokens?.total === 120);
  check("activeTurnId cleared after completion", handle.session.activeTurnId == null);

  // ---- AC17: ring buffer ALSO fed for the distilled turn (poll peeks raw output) ----
  const events = handle.poll();
  const messages = events.filter((e) => e.kind === "message").map((e) => e.text);
  check("ring fed for the distilled turn — poll yields both messages", messages.includes(`${CLAUDE_SENTINEL} hello`) && messages.includes(`${CLAUDE_SENTINEL} world`));

  // ---- AC4c: turn t2; before it completes, S_A (prior snapshot) is NOT destroyed ----
  emit(turnStarted("t2"));
  emit(agentMessage("partial-b"));
  check("t2's TURN_STARTED resets the LIVE accumulator", handle.liveAccumulator.messages.length === 1 && handle.liveAccumulator.messages[0] === "partial-b");
  check("t2 in flight does NOT destroy the prior finalized snapshot (S_A)", handle.lastFinalizedSnapshot?.text === `${CLAUDE_SENTINEL} hello\n${CLAUDE_SENTINEL} world` && handle.lastFinalizedSnapshot?.from_turn === "t1");
  check("activeTurnId is t2 while B in flight", handle.session.activeTurnId === "t2");

  // complete B -> snapshot replaced with S_B
  emit(agentMessage("done-b"));
  emit(turnCompleted("t2"));
  check("B completion replaces the snapshot with S_B", handle.lastFinalizedSnapshot?.text === "partial-b\ndone-b" && handle.lastFinalizedSnapshot?.from_turn === "t2");

  // ---- contract reversal (spec §7.3): the two-slot RAW/distilled isolation is GONE —
  // ANY turn (raw included) finalizes the snapshot post-Phase-2 (accumulator generalized). ----
  emit(turnStarted("t3-raw"));
  emit(agentMessage(`${CLAUDE_SENTINEL} raw-chatter`));
  emit(turnCompleted("t3-raw"));
  check("a raw turn now DOES finalize the distilled snapshot (generalized accumulator)", handle.lastFinalizedSnapshot?.text === `${CLAUDE_SENTINEL} raw-chatter` && handle.lastFinalizedSnapshot?.from_turn === "t3-raw");
  const rawEvents = handle.poll();
  check("the raw turn's message is ALSO in the ring (poll sees it)", rawEvents.some((e) => e.kind === "message" && e.text === `${CLAUDE_SENTINEL} raw-chatter`));

  // ---- errors accumulate into the snapshot (never swallowed) ----
  emit(turnStarted("t4"));
  emit(agentMessage("ok"));
  emit(errorNote("hiccup"));
  emit(turnCompleted("t4", "completed"));
  check("snapshot captures errors array (never swallowed)", Array.isArray(handle.lastFinalizedSnapshot?.errors) && handle.lastFinalizedSnapshot.errors.some((m) => /hiccup/.test(String(m))));

  void client;
  if (failures) { console.log(`\nFAIL: ${failures} check(s)`); process.exit(1); }
  console.log("\nPASS");
}

run();
