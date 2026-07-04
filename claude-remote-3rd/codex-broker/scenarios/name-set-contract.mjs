/**
 * name-set-contract — no-billing scenario for #3 thread/name/set (alias round-trip).
 *
 * Verifies the broker names the app-server thread with the bound parent's alias
 * so `codex resume` / other clients see who owns it, WITHOUT real codex:
 *   - subagent fires exactly ONE thread/name/set (name === parentAlias) after
 *     the first inbound bind, and NOT again on a second inbound.
 *   - peer fires thread/name/set (name === msg.from) right after openThread.
 *   - a thread/name/set that REJECTS does not break handleInbound: the turn
 *     still starts and the message is still accepted (best-effort).
 *
 * Oracle: the wire method string "thread/name/set" is a real protocol contract
 * (asserted verbatim); the NAME arg is asserted for value; we do NOT byte-pin any
 * display text. Uses the FakeCodexClient from _lib.
 *
 * Run: bun scenarios/name-set-contract.mjs
 */
import { CodexConnection } from "../src/codex/connection.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { SubagentRelationship } from "../src/relationship/subagent.mjs";
import { PeerRelationship } from "../src/relationship/peer.mjs";
import { METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** count how many thread/name/set requests a fake client saw. */
function nameSets(client) {
  return client.sent.filter((s) => s.method === METHOD.THREAD_NAME_SET);
}

/** A minimal bus that records what the relationship sends; enough for handleInbound. */
function recordingBus() {
  const sent = [];
  return {
    sent,
    async send(m) { sent.push(m); return { ref: `r${sent.length}`, id: `r${sent.length}` }; },
    async poll() { return { messages: [], ack: async () => {} }; },
  };
}

async function subagentCase() {
  // thread/start hands out an id; thread/name/set returns {}.
  const client = new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_sa", sessionId: "s", path: "/r.jsonl" } }),
      [METHOD.THREAD_NAME_SET]: () => ({}),
      [METHOD.TURN_START]: () => ({ turn: { id: "turn_1" } }),
    },
  });
  const conn = new CodexConnection(client, { logger: silent });
  const session = await conn.openThread();
  const rel = new SubagentRelationship({ session, bus: recordingBus(), logger: silent });

  // first inbound binds parent "alice" -> exactly one name/set with name "alice"
  await rel.handleInbound([{ id: "m1", from: "alice", fromId: "sid-alice", body: "hello", replyTo: null, wake: true, expectsReply: false }]);
  // setName is fire-and-forget (void); let the microtask flush.
  await new Promise((r) => setTimeout(r, 5));
  const first = nameSets(client);
  check("subagent: one thread/name/set after first inbound", first.length === 1);
  check("subagent: name === bound parent alias (not broker alias)", first[0]?.params?.name === "alice");
  check("subagent: name/set carries the thread id", first[0]?.params?.threadId === "thr_sa");

  // second inbound from the same parent -> NO further name/set (one-shot)
  await rel.handleInbound([{ id: "m2", from: "alice", fromId: "sid-alice", body: "again", replyTo: null, wake: true, expectsReply: false }]);
  await new Promise((r) => setTimeout(r, 5));
  check("subagent: no second name/set on repeat inbound", nameSets(client).length === 1);
}

async function peerCase() {
  const client = new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_peer", sessionId: "s", path: "/r.jsonl" } }),
      [METHOD.THREAD_NAME_SET]: () => ({}),
      [METHOD.TURN_START]: () => ({ turn: { id: "turn_1" } }),
    },
  });
  const conn = new CodexConnection(client, { logger: silent });
  const rel = new PeerRelationship({ connection: conn, bus: recordingBus(), logger: silent, maxThreads: 4 });

  await rel.handleInbound([{ id: "m1", from: "bob", fromId: "sid-bob", body: "hi", replyTo: null, wake: true, expectsReply: false }]);
  await new Promise((r) => setTimeout(r, 5));
  const sets = nameSets(client);
  check("peer: thread/name/set fired after openThread", sets.length === 1);
  check("peer: name === msg.from alias", sets[0]?.params?.name === "bob");
}

async function bestEffortCase() {
  // thread/name/set REJECTS — must not break the inbound (turn still starts, msg accepted).
  const client = new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_be", sessionId: "s", path: "/r.jsonl" } }),
      [METHOD.THREAD_NAME_SET]: () => { throw new Error("name/set boom"); },
      [METHOD.TURN_START]: () => ({ turn: { id: "turn_1" } }),
    },
  });
  const conn = new CodexConnection(client, { logger: silent });
  const session = await conn.openThread();
  const rel = new SubagentRelationship({ session, bus: recordingBus(), logger: silent });

  const accepted = await rel.handleInbound([{ id: "m1", from: "carol", fromId: "sid-carol", body: "do a thing", replyTo: null, wake: true, expectsReply: false }]);
  await new Promise((r) => setTimeout(r, 5));
  check("best-effort: message accepted despite name/set failure", accepted.includes("m1"));
  check("best-effort: turn/start still fired", lastSent(client, METHOD.TURN_START) != null);
}

async function peerResumeCase() {
  // A boot-resumed / reconnect-resumed peer (adopted via the `resumed` ctor arg)
  // must ALSO be named — else resumed peers are anonymous on the app-server (M2).
  const client = new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_peer2", sessionId: "s", path: "/r.jsonl" } }),
      [METHOD.THREAD_NAME_SET]: () => ({}),
    },
  });
  const conn = new CodexConnection(client, { logger: silent });
  // simulate a resumed session (as reconcileOnBoot would hand to PeerRelationship)
  const session = new CodexSession(client, { logger: silent });
  session.threadId = "thr_resumed";
  new PeerRelationship({
    connection: conn, bus: recordingBus(), logger: silent, maxThreads: 4,
    resumed: [{ peerId: "sid-dave", alias: "dave", session }],
  });
  await new Promise((r) => setTimeout(r, 5));
  const sets = nameSets(client);
  check("peer-resume: resumed peer thread re-named", sets.length === 1 && sets[0]?.params?.name === "dave");
}

async function run() {
  await subagentCase();
  await peerCase();
  await peerResumeCase();
  await bestEffortCase();
  console.log(failures === 0 ? "\nNAME-SET-CONTRACT: PASS" : `\nFAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
