/**
 * compact-contract — no-billing scenario for #1 context compaction (observe +
 * steerability guard). No real codex; drives a CodexSession over FakeCodexClient.
 *
 * Verifies:
 *   1. thread/tokenUsage/updated -> EVENT.TOKEN_USAGE (total + contextWindow),
 *      no app-server method name leaks upward.
 *   2. a contextCompaction item -> EVENT.COMPACTED (the real signal; the
 *      deprecated thread/compacted notification is NOT relied on).
 *   3. inject() while a NON-STEERABLE turn runs returns INJECT_DEFERRED (does
 *      not throw); the relationship does NOT ack, so the message stays on the bus.
 *   4. a GENERIC steer rejection still THROWS (regression guard — real failures
 *      must not be swallowed as "deferred").
 *   5. compact() while running defers (compactPending) and only issues
 *      thread/compact/start after TURN_COMPLETED; idle it issues immediately.
 *   6. opt-in threshold: autoCompact+ratio triggers exactly one compact at 0.9;
 *      default (off) triggers none.
 *
 * Oracle: wire method strings (thread/compact/start, turn/steer) and the probe-
 * verified error shape (error.data.data.codexErrorInfo + message "cannot steer a
 * compact turn") are real contracts, asserted by structure/value; no display text
 * is byte-pinned.
 *
 * Run: bun scenarios/compact-contract.mjs
 */
import { CodexSession, INJECT_DEFERRED, isNonSteerableError } from "../src/codex/session.mjs";
import { SubagentRelationship } from "../src/relationship/subagent.mjs";
import { EVENT } from "../src/codex/events.mjs";
import { METHOD, NOTIFY } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent, attachSession } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** Build the probe-verified non-steerable error the app-server returns on a
 * turn/steer against a compact turn: transport wraps message.error as err.data,
 * and the JSON-RPC error nests { data: { codexErrorInfo } }. */
function nonSteerableError() {
  const err = new Error("cannot steer a compact turn");
  err.rpcCode = -32600;
  err.data = { code: -32600, message: "cannot steer a compact turn", data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } } };
  return err;
}

function compacts(client) {
  return client.sent.filter((s) => s.method === METHOD.THREAD_COMPACT);
}

async function newSession(responses, opts = {}) {
  const client = new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_c", sessionId: "s", path: "/r.jsonl" } }),
      ...responses,
    },
  });
  const session = new CodexSession(client, { logger: silent, ...opts });
  attachSession(client, session);
  await session.start();
  return { client, session };
}

async function eventsCase() {
  const { client, session } = await newSession({});
  const seen = [];
  session.onEvent((e) => seen.push(e));

  client.emitNotification(NOTIFY.TOKEN_USAGE_UPDATED, {
    threadId: "thr_c", turnId: "t1",
    tokenUsage: { total: { totalTokens: 12000 }, last: { totalTokens: 300 }, modelContextWindow: 200000 },
  });
  const tu = seen.find((e) => e.kind === EVENT.TOKEN_USAGE);
  check("tokenUsage -> EVENT.TOKEN_USAGE", !!tu);
  check("TOKEN_USAGE carries total + contextWindow", tu?.total === 12000 && tu?.contextWindow === 200000);
  check("TOKEN_USAGE leaks no app-server method name", !("method" in (tu ?? {})));
  check("session.tokenUsage tracked", session.tokenUsage?.total === 12000);

  client.emitNotification(NOTIFY.ITEM_COMPLETED, { threadId: "thr_c", item: { type: "contextCompaction" } });
  check("contextCompaction item -> EVENT.COMPACTED", seen.some((e) => e.kind === EVENT.COMPACTED));
}

async function deferGuardCase() {
  // A running turn whose steer is rejected as non-steerable.
  const { client, session } = await newSession({
    [METHOD.TURN_START]: () => ({ turn: { id: "turn_1" } }),
    [METHOD.TURN_STEER]: () => { throw nonSteerableError(); },
  });
  // first inject (idle) -> turn/start, sets activeTurnId
  await session.inject("first");
  check("isRunning after turn/start", session.isRunning);
  // second inject (running) -> steer rejected non-steerable -> INJECT_DEFERRED
  const r = await session.inject("second");
  check("inject during non-steerable turn returns INJECT_DEFERRED (no throw)", r === INJECT_DEFERRED);

  // isNonSteerableError unit-checks (probe-verified shapes)
  check("isNonSteerableError reads structured codexErrorInfo", isNonSteerableError(nonSteerableError()));
  check("isNonSteerableError matches bare message fallback", isNonSteerableError(new Error("cannot steer a compact turn")));
  check("isNonSteerableError false for generic error", !isNonSteerableError(new Error("expectedTurnId mismatch")));
}

async function relationshipNoAckCase() {
  const { session } = await newSession({
    [METHOD.TURN_START]: () => ({ turn: { id: "turn_1" } }),
    [METHOD.TURN_STEER]: () => { throw nonSteerableError(); },
  });
  const bus = { async send() { return { ref: "r", id: "r" }; }, async poll() { return { messages: [], ack: async () => {} }; } };
  const rel = new SubagentRelationship({ session, bus, logger: silent });

  // first inbound binds + starts a turn
  let acc = await rel.handleInbound([{ id: "m1", from: "p", fromId: "sp", body: "go", replyTo: null, wake: true, expectsReply: false }]);
  check("first inbound accepted (turn/start)", acc.includes("m1"));
  // second inbound while running -> steer non-steerable -> NOT acked (stays on bus)
  acc = await rel.handleInbound([{ id: "m2", from: "p", fromId: "sp", body: "more", replyTo: null, wake: true, expectsReply: false }]);
  check("deferred inbound NOT acked (bus will redeliver)", !acc.includes("m2"));
}

async function genericSteerThrowsCase() {
  const { session } = await newSession({
    [METHOD.TURN_START]: () => ({ turn: { id: "turn_1" } }),
    [METHOD.TURN_STEER]: () => { throw new Error("some other steer failure"); },
  });
  await session.inject("first");
  let threw = false;
  try { await session.inject("second"); } catch { threw = true; }
  check("generic steer rejection still THROWS (not swallowed as deferred)", threw);
}

async function compactDeferCase() {
  const { client, session } = await newSession({
    [METHOD.TURN_START]: () => ({ turn: { id: "turn_1" } }),
    [METHOD.THREAD_COMPACT]: () => ({}),
  });
  // running -> compact() defers
  await session.inject("start a turn");
  const issuedNow = await session.compact();
  check("compact() while running defers (returns false)", issuedNow === false);
  check("compactPending set", session.compactPending === true);
  check("no thread/compact/start issued yet", compacts(client).length === 0);
  // turn completes -> pending compact fires
  client.emitNotification(NOTIFY.TURN_COMPLETED, { threadId: "thr_c", turn: { id: "turn_1", status: "completed" } });
  await new Promise((r) => setTimeout(r, 5));
  check("compact fired after TURN_COMPLETED", compacts(client).length === 1);
  check("compactPending cleared", session.compactPending === false);

  // idle -> compact() issues immediately
  const idleIssued = await session.compact();
  check("compact() while idle issues immediately", idleIssued === true && compacts(client).length === 2);
}

async function thresholdCase() {
  // autoCompact ON, ratio 0.8: a 0.9 usage while idle triggers exactly one compact.
  const on = await newSession({ [METHOD.THREAD_COMPACT]: () => ({}) }, { autoCompact: true, compactRatio: 0.8 });
  on.client.emitNotification(NOTIFY.TOKEN_USAGE_UPDATED, {
    threadId: "thr_c", turnId: "t1",
    tokenUsage: { total: { totalTokens: 90 }, last: {}, modelContextWindow: 100 },
  });
  await new Promise((r) => setTimeout(r, 5));
  check("autoCompact ON: threshold triggers one compact", compacts(on.client).length === 1);

  // default OFF: same usage triggers none.
  const off = await newSession({ [METHOD.THREAD_COMPACT]: () => ({}) });
  off.client.emitNotification(NOTIFY.TOKEN_USAGE_UPDATED, {
    threadId: "thr_c", turnId: "t1",
    tokenUsage: { total: { totalTokens: 90 }, last: {}, modelContextWindow: 100 },
  });
  await new Promise((r) => setTimeout(r, 5));
  check("autoCompact OFF (default): threshold triggers none", compacts(off.client).length === 0);
}

async function run() {
  await eventsCase();
  await deferGuardCase();
  await relationshipNoAckCase();
  await genericSteerThrowsCase();
  await compactDeferCase();
  await thresholdCase();
  console.log(failures === 0 ? "\nCOMPACT-CONTRACT: PASS" : `\nFAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
