/**
 * peer-contract — no-billing scenario for the peer relationship mode.
 *
 * Verifies (fake transport + in-memory bus, $0):
 *   - two distinct parents each get their OWN thread (isolation)
 *   - each parent's instruction injects into ITS thread only
 *   - two concurrent gates (one per parent) don't cross-wire: parent A's reply
 *     resolves A's gate, parent B's resolves B's
 *   - over maxThreads, a new parent is rejected with a capacity receipt
 *
 * Run: bun scenarios/peer-contract.mjs
 */
import { CodexConnection } from "../src/codex/connection.mjs";
import { PeerRelationship } from "../src/relationship/peer.mjs";
import { InMemoryBus } from "../src/bus/port.mjs";
import { METHOD, SERVER_REQUEST } from "../src/codex/protocol.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

/** Fake client handing out incrementing threadIds + turn ids per thread. */
class PoolFakeClient {
  constructor() {
    this.sent = [];
    this.notificationHandler = null;
    this.serverRequestHandler = null;
    this.n = 0;
  }
  setNotificationHandler(fn) { this.notificationHandler = fn; }
  setServerRequestHandler(fn) { this.serverRequestHandler = fn; }
  async request(method, params) {
    this.sent.push({ method, params });
    if (method === METHOD.THREAD_START) return { thread: { id: `thr_${++this.n}` } };
    if (method === METHOD.TURN_START) return { turn: { id: `turn_${this.n}_${Math.random().toString(36).slice(2, 6)}`, status: "inProgress" } };
    if (method === METHOD.TURN_STEER) return { turn: { id: params.expectedTurnId } };
    return {};
  }
  emitServerRequest(msg) { return this.serverRequestHandler?.(msg); }
  async close() {}
}

async function run() {
  const client = new PoolFakeClient();
  const conn = new CodexConnection(client, {});
  const bus = new InMemoryBus();
  const A = "claude-A", B = "claude-B", C = "claude-C";
  bus.register("codex-1", { alias: "codex" });
  bus.register(A, { alias: "alpha" });
  bus.register(B, { alias: "bravo" });
  bus.register(C, { alias: "charlie" });

  const CODEX = "codex-1";
  const codexBus = {
    send: ({ to, body, wake, expects_reply, reply_to }) =>
      bus.send({ fromId: CODEX, from: "codex", to, body, wake, expects_reply, reply_to }),
    register: () => bus.register(CODEX, { alias: "codex" }),
    beat: () => {},
    listPeers: () => bus.listPeers(),
    close: () => {}
  };

  const rel = new PeerRelationship({ connection: conn, bus: codexBus, logger: null, maxThreads: 2 });

  // parent A + parent B each send -> two distinct threads
  bus.send({ fromId: A, from: "alpha", to: "codex", body: "task A" });
  bus.send({ fromId: B, from: "bravo", to: "codex", body: "task B" });
  let inbound = bus.poll(CODEX);
  await rel.handleInbound(inbound.messages).then((acc) => inbound.ack(acc));
  check("two parents -> two threads", rel.peerCount === 2);
  const threadA = rel.peers.get(A).session.threadId;
  const threadB = rel.peers.get(B).session.threadId;
  check("threads are distinct", threadA && threadB && threadA !== threadB);

  // each parent's turn/start targeted its own threadId
  const startA = client.sent.find((s) => s.method === METHOD.TURN_START && s.params.threadId === threadA);
  const startB = client.sent.find((s) => s.method === METHOD.TURN_START && s.params.threadId === threadB);
  check("A's instruction injected into A's thread", startA?.params.input?.[0]?.text === "task A");
  check("B's instruction injected into B's thread", startB?.params.input?.[0]?.text === "task B");

  // two concurrent gates — one per thread — must not cross-wire
  const gateA = client.emitServerRequest({ id: 10, method: SERVER_REQUEST.FILE_CHANGE_APPROVAL, params: { threadId: threadA } });
  const gateB = client.emitServerRequest({ id: 11, method: SERVER_REQUEST.FILE_CHANGE_APPROVAL, params: { threadId: threadB } });
  await new Promise((r) => setTimeout(r, 0)); // let _askPeer sends flush

  const boxA = bus.poll("claude-A");
  const askA = boxA.messages.find((m) => m.expectsReply && /needs approval/i.test(m.body));
  boxA.ack(boxA.messages.map((m) => m.id));
  const boxB = bus.poll("claude-B");
  const askB = boxB.messages.find((m) => m.expectsReply && /needs approval/i.test(m.body));
  boxB.ack(boxB.messages.map((m) => m.id));
  check("each parent got its own gate ask", !!askA && !!askB && askA.id !== askB.id);

  // A approves, B declines — resolutions must match their own gates
  bus.send({ fromId: A, from: "alpha", to: "codex", body: "yes", reply_to: askA.id });
  bus.send({ fromId: B, from: "bravo", to: "codex", body: "no", reply_to: askB.id });
  inbound = bus.poll(CODEX);
  const keepAlive = setInterval(() => {}, 10);
  await rel.handleInbound(inbound.messages).then((acc) => inbound.ack(acc));
  const [decA, decB] = await Promise.all([gateA, gateB]);
  clearInterval(keepAlive);
  check("parent A's 'yes' resolved A's gate to accept", decA?.decision === "accept");
  check("parent B's 'no' resolved B's gate to decline (no cross-wire)", decB?.decision === "decline");

  // parent C over the cap of 2 -> rejected
  bus.send({ fromId: C, from: "charlie", to: "codex", body: "task C" });
  inbound = bus.poll(CODEX);
  await rel.handleInbound(inbound.messages).then((acc) => inbound.ack(acc));
  check("over-cap parent not given a thread", rel.peerCount === 2);
  const boxC = bus.poll("claude-C");
  check("over-cap parent got a capacity receipt", boxC.messages.some((m) => /capacity/i.test(m.body)));

  console.log(failures === 0 ? "\nPEER-CONTRACT: PASS (fake transport + in-memory bus)" : `\nFAIL: ${failures}`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
