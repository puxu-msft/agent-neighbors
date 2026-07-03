/**
 * subagent-contract — no-billing scenario for the subagent relationship.
 *
 * Wires a real CodexSession (fake transport) to a real SubagentRelationship
 * over an InMemoryBus, and drives the full bidirectional loop with $0:
 *   - parent binds on first message; instruction injects into Codex
 *   - a second (running) instruction steers instead of starting a new turn
 *   - Codex assistant output is sent back to the bound parent
 *   - a requires-action gate is surfaced to the parent as expects_reply, and
 *     the parent's "yes" reply resolves it to accept
 *   - a non-parent sender is rejected (single-parent constraint)
 *
 * Run: bun scenarios/subagent-contract.mjs
 */
import { CodexSession } from "../src/codex/session.mjs";
import { SubagentRelationship } from "../src/relationship/subagent.mjs";
import { InMemoryBus } from "../src/bus/port.mjs";
import { METHOD, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent, attachSession } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function run() {
  const client = new FakeCodexClient({
    responses: {
      // real app-server wire shapes (see steer-contract)
      [METHOD.THREAD_START]: () => ({ thread: { id: "thr_1" } }),
      [METHOD.TURN_START]: () => ({ turn: { id: "turn_1", status: "inProgress" } }),
      [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } })
    }
  });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();

  const bus = new InMemoryBus();
  const CODEX = "codex-1";
  bus.register(CODEX, { alias: "codex" });
  bus.register("claude-1", { alias: "amber-fox" });
  bus.register("claude-2", { alias: "blue-jay" });

  // wire a bus adapter facade for the relationship: send() from codex + poll()
  const codexBus = {
    send: ({ to, body, wake, expects_reply, reply_to }) =>
      bus.send({ fromId: CODEX, from: "codex", to, body, wake, expects_reply, reply_to }),
    poll: () => bus.poll(CODEX),
    register: () => bus.register(CODEX, { alias: "codex" }),
    beat: () => {},
    listPeers: () => bus.listPeers(),
    close: () => {}
  };

  const rel = new SubagentRelationship({ session, bus: codexBus, logger: null });

  // parent sends first instruction
  bus.send({ fromId: "claude-1", from: "amber-fox", to: "codex", body: "do the thing" });
  let inbound = bus.poll(CODEX);
  let accepted = await rel.handleInbound(inbound.messages);
  inbound.ack(accepted);
  check("parent bound on first message", rel.boundParent === "amber-fox");
  check("first instruction issues turn/start", !!lastSent(client, METHOD.TURN_START));

  // second instruction while running -> steer
  bus.send({ fromId: "claude-1", from: "amber-fox", to: "codex", body: "also consider X" });
  inbound = bus.poll(CODEX);
  accepted = await rel.handleInbound(inbound.messages);
  inbound.ack(accepted);
  check("second (running) instruction steers", !!lastSent(client, METHOD.TURN_STEER));

  // Codex emits an assistant message -> forwarded to parent
  client.emitNotification("item/completed", { item: { type: "agentMessage", text: "done thinking" } });
  let parentBox = bus.poll("claude-1");
  check("assistant output forwarded to parent", parentBox.messages.some((m) => m.body === "done thinking"));
  parentBox.ack(parentBox.messages.map((m) => m.id));

  // Codex raises a file-change approval gate -> parent gets an expects_reply ask.
  // _askParent is async (it awaits bus.send to learn the real reply ref), so let
  // the microtasks drain before polling the parent's box.
  const gatePromise = client.emitServerRequest(99, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/x.ts" });
  await new Promise((r) => setTimeout(r, 0));
  parentBox = bus.poll("claude-1");
  const ask = parentBox.messages.find((m) => m.expectsReply && /needs approval/i.test(m.body));
  check("gate surfaced to parent as expects_reply", !!ask);
  parentBox.ack(parentBox.messages.map((m) => m.id));

  // parent replies "yes", threading against the ask's own id (intercom
  // convention: reply_to = the ref of the message being replied to). The
  // relationship correlates on the ref bus.send returned for that ask.
  bus.send({ fromId: "claude-1", from: "amber-fox", to: "codex", body: "yes go ahead", reply_to: ask.id });
  inbound = bus.poll(CODEX);
  accepted = await rel.handleInbound(inbound.messages);
  inbound.ack(accepted);
  const keepAlive = setInterval(() => {}, 5);
  const decision = await gatePromise;
  clearInterval(keepAlive);
  check("parent 'yes' resolves gate to accept", decision?.decision === "accept");

  // a `#`-prefixed reply ref (the form the parent is shown, `[#<ref> …]`) must
  // also correlate — the relationship normalizes leading `#` + long ids.
  const gate2 = client.emitServerRequest(100, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/y.ts" });
  await new Promise((r) => setTimeout(r, 0));
  parentBox = bus.poll("claude-1");
  const ask2 = parentBox.messages.find((m) => m.expectsReply && /needs approval/i.test(m.body));
  parentBox.ack(parentBox.messages.map((m) => m.id));
  bus.send({ fromId: "claude-1", from: "amber-fox", to: "codex", body: "no", reply_to: `#${ask2.id}` });
  inbound = bus.poll(CODEX);
  accepted = await rel.handleInbound(inbound.messages);
  inbound.ack(accepted);
  const keepAlive2 = setInterval(() => {}, 5);
  const decision2 = await gate2;
  clearInterval(keepAlive2);
  check("#-prefixed reply ref correlates (normalization)", decision2?.decision === "decline");

  // a non-parent sender is rejected
  bus.send({ fromId: "claude-2", from: "blue-jay", to: "codex", body: "hijack attempt" });
  inbound = bus.poll(CODEX);
  const steerBefore = client.sent.filter((s) => s.method === METHOD.TURN_STEER).length;
  accepted = await rel.handleInbound(inbound.messages);
  inbound.ack(accepted);
  const steerAfter = client.sent.filter((s) => s.method === METHOD.TURN_STEER).length;
  check("non-parent message not injected", steerAfter === steerBefore);
  const rejectBox = bus.poll("claude-2");
  check("non-parent sender gets a rejection receipt", rejectBox.messages.some((m) => /bound to/i.test(m.body)));

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (fake transport + in-memory bus)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
