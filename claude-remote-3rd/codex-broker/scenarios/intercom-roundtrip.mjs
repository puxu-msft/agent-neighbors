/**
 * intercom-roundtrip — REAL IntercomBus wire test (Redis-gated).
 *
 * Exercises the actual production path the $0 facade tests skip: a real
 * IntercomBus over a real Redis store, verifying that a gate ask's ref (what
 * IntercomBus.send returns) is the SAME ref the recipient threads a reply
 * against — i.e. that the C1 gate-reply correlation holds on the real wire, not
 * just the in-memory facade.
 *
 * Gated: needs a reachable Redis. Set the connection via the intercom env
 * (CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis://...) and a namespace
 * (CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=<test-ns>), then run:
 *   bun scenarios/intercom-roundtrip.mjs
 * Skips at $0 (exit 0) when CODEX_BROKER_REDIS_TEST!=1.
 */
import process from "node:process";

if (process.env.CODEX_BROKER_REDIS_TEST !== "1") {
  console.log("intercom-roundtrip: SKIPPED. Set CODEX_BROKER_REDIS_TEST=1 + intercom Redis env to run.");
  process.exit(0);
}

const { IntercomBus } = await import("../src/bus/intercom.mjs");
const { sendMessage } = await import("../../../plugins/intercom/lib/send-core.mjs");
const { ensureSessionRegistered } = await import("../../../plugins/intercom/lib/identity.mjs");
const { collectPending } = await import("../../../plugins/intercom/lib/deliver.mjs");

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

  const codex = new IntercomBus({ alias: "codex-test" });
  await codex.register();

  // codex sends a gate ask to the parent; capture the ref
  const receipt = await codex.send({ to: parentSid, body: "[codex needs approval] approve X", expects_reply: true });
  check("IntercomBus.send returns a structured ref", typeof receipt.ref === "string" && receipt.ref.length > 0);

  // the parent polls its inbox and sees the ask with the SAME ref
  const { messages } = await collectPending(parentSid);
  const ask = messages.find((m) => /needs approval/.test(m.body ?? ""));
  check("parent receives the gate ask", !!ask);
  const seenRef = ask ? ask.id.slice(-6) : null; // shortRef = last 6 of ULID
  check("ref codex sent == ref parent threads against", seenRef === receipt.ref);

  // parent replies threading against that ref; codex polls and correlates
  await sendMessage({ from: parentAlias, fromSid: parentSid, to: "codex-test", body: "yes", reply_to: ask.id });
  const { messages: codexInbox, ack } = await codex.poll();
  const reply = codexInbox.find((m) => m.replyTo);
  check("codex sees the reply with a replyTo", !!reply);
  check("reply threads against the gate ask id", reply?.replyTo === ask.id);
  check("codex-side shortRef(reply.replyTo) matches the sent ref", reply && reply.replyTo.slice(-6) === receipt.ref);
  if (reply) await ack([reply.id]);

  console.log(failures === 0 ? "\nINTERCOM-ROUNDTRIP: PASS (real IntercomBus + real Redis)" : `\nFAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("roundtrip crashed:", err);
  process.exit(1);
});
