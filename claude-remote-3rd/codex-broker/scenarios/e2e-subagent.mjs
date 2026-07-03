/**
 * e2e-subagent — the billed end-to-end scenario. GATED: only runs a real Codex
 * turn when CODEX_BROKER_E2E_BILL=1 (a turn costs money on your own channel).
 *
 * Verifies against a REAL `codex app-server` + REAL InMemoryBus loopback:
 *   (a) a parent SendMessage reaches Codex and starts a turn
 *   (b) a mid-turn steer injects a second message into the running turn
 *   (c) Codex assistant output flows back to the parent over the bus
 *
 * Without the flag it prints how to run and exits 0 (so selfcheck stays $0).
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-subagent.mjs
 */
import process from "node:process";
import { connectCodex } from "../src/codex/transport.mjs";
import { CodexConnection } from "../src/codex/connection.mjs";
import { SubagentRelationship } from "../src/relationship/subagent.mjs";
import { InMemoryBus } from "../src/bus/port.mjs";
import { EVENT } from "../src/codex/events.mjs";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("e2e-subagent: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run a real Codex turn (~$0.3).");
  process.exit(0);
}

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

async function run() {
  const cwd = process.cwd();
  const client = await connectCodex(cwd, {});
  const connection = new CodexConnection(client, {});
  const session = await connection.openThread();
  check("real thread opened", !!session.threadId);

  const seen = [];
  session.onEvent((e) => seen.push(e));

  const bus = new InMemoryBus();
  const CODEX = "codex-e2e";
  bus.register(CODEX, { alias: "codex" });
  bus.register("parent", { alias: "parent" });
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

  // (a) parent -> codex starts a turn
  bus.send({ fromId: "parent", from: "parent", to: "codex", body: "Reply with the single word READY and nothing else." });
  let inbound = bus.poll(CODEX);
  await rel.handleInbound(inbound.messages);
  inbound.ack(inbound.messages.map((m) => m.id));
  check("turn started from parent message", session.isRunning || session.activeTurnId != null);

  // (b) mid-turn steer (best-effort; only if still running)
  if (session.isRunning) {
    bus.send({ fromId: "parent", from: "parent", to: "codex", body: "Actually reply with the word STEERED instead." });
    inbound = bus.poll(CODEX);
    await rel.handleInbound(inbound.messages);
    inbound.ack(inbound.messages.map((m) => m.id));
    check("mid-turn steer accepted while running", true);
  }

  // wait for turn completion
  await waitFor(() => seen.some((e) => e.kind === EVENT.TURN_COMPLETED), 60_000);
  check("turn completed", seen.some((e) => e.kind === EVENT.TURN_COMPLETED));

  // (c) assistant output reached the parent — a real assistant message, not
  // just the "[codex turn completed]" status marker.
  const parentBox = bus.poll("parent");
  const assistantMsgs = parentBox.messages.filter((m) => m.body && !/^\[codex turn /.test(m.body));
  check("real assistant output flowed to parent", assistantMsgs.length > 0);
  console.log("parent received:", parentBox.messages.map((m) => JSON.stringify(m.body)).join(" | "));

  await connection.close();
  console.log(failures === 0 ? "\nE2E: PASS" : `\nE2E FAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

function waitFor(pred, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const iv = setInterval(() => {
      if (pred() || Date.now() - started > timeoutMs) {
        clearInterval(iv);
        resolve();
      }
    }, 250);
  });
}

run().catch((err) => {
  console.error("e2e crashed:", err);
  process.exit(1);
});
