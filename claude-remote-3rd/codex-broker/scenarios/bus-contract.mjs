/**
 * bus-contract — no-billing scenario for the MessageBusPort.
 *
 * Verifies the in-memory adapter's register/beat/send/poll+ack/listPeers
 * semantics, and that the intercom adapter module loads + exposes the port
 * shape (we can't reach a namespaced Redis in the no-billing tier, so its wire
 * behaviour is exercised by the billed e2e in Phase 3).
 *
 * Run: bun scenarios/bus-contract.mjs
 */
import { InMemoryBus } from "../src/bus/port.mjs";
import { IntercomBus } from "../src/bus/intercom.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function run() {
  const bus = new InMemoryBus();
  bus.register("codex-1", { alias: "codex" });
  bus.register("claude-1", { alias: "amber-fox" });

  // send parent -> codex
  bus.send({ fromId: "claude-1", to: "codex", body: "hello codex", expects_reply: true });
  const first = bus.poll("codex-1");
  check("poll returns the sent message", first.messages.length === 1);
  check("message body preserved", first.messages[0].body === "hello codex");
  check("expects_reply flag mapped", first.messages[0].expectsReply === true);
  check("fromId preserved for reply routing", first.messages[0].fromId === "claude-1");

  // at-least-once: before ack, a re-poll still sees it (no silent drop)
  const rePoll = bus.poll("codex-1");
  check("unacked message is redelivered on re-poll", rePoll.messages.length === 1);

  // ack claims it
  first.ack([first.messages[0].id]);
  const afterAck = bus.poll("codex-1");
  check("acked message is gone", afterAck.messages.length === 0);

  // reply codex -> parent
  bus.send({ fromId: "codex-1", to: "amber-fox", body: "hi parent" });
  const parentBox = bus.poll("claude-1");
  check("reply routed back to parent", parentBox.messages[0]?.body === "hi parent");

  // listPeers excludes self by construction of the caller; InMemoryBus lists all
  check("listPeers reports both peers", bus.listPeers().length === 2);

  // intercom adapter: module shape (no Redis contact)
  const ic = new IntercomBus({ alias: "codex" });
  check("IntercomBus synthesizes a codex- sid", /^codex-[0-9A-Za-z]+$/.test(ic.sid));
  check("IntercomBus exposes port methods", ["register", "beat", "send", "poll", "listPeers", "close"].every((m) => typeof ic[m] === "function"));

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (in-memory + module-shape; intercom wire via billed e2e)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
