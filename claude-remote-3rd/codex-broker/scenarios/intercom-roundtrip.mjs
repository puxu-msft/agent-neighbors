/**
 * intercom-roundtrip — REAL IntercomBus wire test (Redis-gated).
 *
 * Exercises the actual production correlation predicate the $0 facade tests
 * skip: a real IntercomBus over a real Redis store, driving a real
 * SubagentRelationship, verifying that when the parent replies the way a real
 * intercom peer does — threading against the **bare shortRef** it is shown —
 * `handleInbound`'s `gateByReplyRef.has(...)` actually matches and the gate
 * resolves. (This is the C1 break: a shortRef store key ⨯ the real reply ref.)
 *
 * Gated: needs a reachable Redis. Set the intercom env then run:
 *   CODEX_BROKER_REDIS_TEST=1 \
 *   CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis://127.0.0.1:PORT \
 *   CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=<test-ns> \
 *   bun scenarios/intercom-roundtrip.mjs
 * Skips at $0 (exit 0) when CODEX_BROKER_REDIS_TEST!=1.
 */
import process from "node:process";

if (process.env.CODEX_BROKER_REDIS_TEST !== "1") {
  console.log("intercom-roundtrip: SKIPPED. Set CODEX_BROKER_REDIS_TEST=1 + intercom Redis env to run.");
  process.exit(0);
}

const { IntercomBus } = await import("../src/bus/intercom.mjs");
const { SubagentRelationship } = await import("../src/relationship/subagent.mjs");
const { CodexSession } = await import("../src/codex/session.mjs");
const { SERVER_REQUEST } = await import("../src/codex/protocol.mjs");
const { FakeCodexClient, attachSession } = await import("./_lib.mjs");
const { sendMessage } = await import("../../../plugins/intercom/lib/send-core.mjs");
const { ensureSessionRegistered } = await import("../../../plugins/intercom/lib/identity.mjs");
const { collectPending } = await import("../../../plugins/intercom/lib/deliver.mjs");
const { shortRef } = await import("../../../plugins/intercom/lib/store.mjs");

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

async function run() {
  // a synthetic parent peer + the codex peer, both in the same namespace
  const parentSid = "codex-test-parent";
  const parentRec = await ensureSessionRegistered(parentSid);
  const parentAlias = parentRec?.alias ?? parentSid;

  const bus = new IntercomBus({ alias: "codex-test" });
  await bus.register();

  // wire a real relationship over the real bus with a fake codex session
  const client = new FakeCodexClient({
    responses: {
      "thread/start": () => ({ thread: { id: "thr" } }),
      "turn/start": () => ({ turn: { id: "t1", status: "inProgress" } }),
      "turn/steer": (p) => ({ turn: { id: p.expectedTurnId } })
    }
  });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();
  const rel = new SubagentRelationship({ session, bus, logger: null });

  // parent sends the first instruction (binds parent), codex-broker ingests it
  await sendMessage({ from: parentAlias, fromSid: parentSid, to: "codex-test", body: "start work" });
  let { messages, ack } = await bus.poll();
  let accepted = await rel.handleInbound(messages);
  await ack(accepted);
  check("parent bound over real bus", rel.boundParent != null);

  // Codex raises a real approval gate -> relationship sends the parent an ask
  client.emitServerRequest(50, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/x.ts" });
  await new Promise((r) => setTimeout(r, 50)); // let the async _askParent send

  // parent polls its inbox and sees the ask; capture the ref the way a real
  // parent does — the bare shortRef it is shown (deliver renders `#<shortRef>`)
  const pending = await collectPending(parentSid);
  const ask = pending.messages.find((m) => /needs approval/.test(m.body ?? ""));
  check("parent received the gate ask over real bus", !!ask);
  await pending.commit();
  const seenRef = ask ? shortRef(ask.id) : null;

  // parent replies threading against that BARE shortRef (real intercom form),
  // NOT the full ulid — this is exactly what broke C1.
  await sendMessage({ from: parentAlias, fromSid: parentSid, to: "codex-test", body: "yes go ahead", reply_to: seenRef });

  // codex-broker ingests the reply through the REAL predicate; gate must resolve
  ({ messages, ack } = await bus.poll());
  accepted = await rel.handleInbound(messages);
  await ack(accepted);

  // if the gate resolved to accept, the fake client saw NO steer for the reply
  // body (it was consumed as a gate answer, not injected as a new instruction)
  const steerWithYes = client.sent.some((s) => s.method === "turn/steer" && JSON.stringify(s.params).includes("yes go ahead"));
  check("bare-shortRef reply matched the gate predicate (not injected as steer)", !steerWithYes);
  check("gate is no longer open after the reply", rel.openGates.size === 0);

  // also test the `#`-prefixed form a parent might copy from the display
  client.emitServerRequest(51, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/y.ts" });
  await new Promise((r) => setTimeout(r, 50));
  const pending2 = await collectPending(parentSid);
  const ask2 = pending2.messages.find((m) => /needs approval/.test(m.body ?? ""));
  await pending2.commit();
  await sendMessage({ from: parentAlias, fromSid: parentSid, to: "codex-test", body: "no", reply_to: `#${shortRef(ask2.id)}` });
  ({ messages, ack } = await bus.poll());
  await rel.handleInbound(messages).then(ack);
  check("#-prefixed reply ref also matched (normalization)", rel.openGates.size === 0);

  console.log(failures === 0 ? "\nINTERCOM-ROUNDTRIP: PASS (real IntercomBus + real Redis + real predicate)" : `\nFAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("roundtrip crashed:", err);
  process.exit(1);
});
