/**
 * mcp-handle-contract — no-billing scenario for the MCP face's per-handle
 * direct-drive translator (src/mcp/handle.mjs). Wires a real CodexSession (fake
 * transport) to a real McpCodexHandle and exercises the OPEN-DECISION-#1 (b)
 * shape end-to-end at $0:
 *   - idle send -> turn/start; running send -> turn/steer (capability S)
 *   - a non-steerable turn -> send returns { status:"deferred" } (not a hard error)
 *   - assistant output buffers; poll drains it once; the cursor advances
 *   - a requires-action gate mints a STABLE handle-scoped id (g<n>), never leaks
 *     the raw JSON-RPC id, and codex_answer resolves it structurally
 *   - a user-input gate carries a schema (question ids) so structured multi-
 *     question answers survive (the concrete win of (b) over (a))
 *   - a stale/unknown gate answer reports cleanly (not a silent no-op / hang)
 *   - the ring is bounded: overflow drops-oldest + a `dropped` notice
 *   - open gates are re-surfaced on every poll (eviction can't strand a gate)
 *   - stop() interrupts an active turn before detach; session close rejects gates
 *
 * Run: bun scenarios/mcp-handle-contract.mjs
 */
import { CodexSession } from "../src/codex/session.mjs";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { METHOD, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent, attachSession } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function makeHandle(responses, opts = {}) {
  const client = new FakeCodexClient({ responses });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();
  const handle = new McpCodexHandle(session, { handleId: "h1", ...opts });
  return { client, session, handle };
}

const STEER_OK = {
  [METHOD.THREAD_START]: () => ({ thread: { id: "thr_1" } }),
  [METHOD.TURN_START]: () => ({ turn: { id: "turn_1", status: "inProgress" } }),
  [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
  [METHOD.TURN_INTERRUPT]: () => ({})
};

async function run() {
  // ---- A/B: idle->turn/start, running->turn/steer ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    const a = await handle.send("do the thing");
    check("idle send issues turn/start", !!lastSent(client, METHOD.TURN_START));
    check("idle send returns status ok + turn_id", a.status === "ok" && a.turn_id === "turn_1");
    const b = await handle.send("also consider X");
    check("running send steers (turn/steer)", !!lastSent(client, METHOD.TURN_STEER));
    check("running send returns ok", b.status === "ok");
  }

  // ---- C: non-steerable turn -> deferred (not a throw) ----
  {
    const responses = {
      ...STEER_OK,
      [METHOD.TURN_STEER]: () => {
        const e = new Error("cannot steer a compact turn");
        throw e;
      }
    };
    const { handle } = await makeHandle(responses);
    await handle.send("start"); // idle -> turn/start (running now)
    const c = await handle.send("steer me"); // running -> steer -> non-steerable
    check("non-steerable send returns status deferred (not a hard error)", c.status === "deferred");
  }

  // ---- D: assistant output buffers; poll drains once; cursor advances ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    client.emitNotification("item/completed", { item: { type: "agentMessage", text: "hello world" } });
    const first = handle.poll();
    check("poll drains the assistant message", first.some((e) => e.kind === "message" && e.text === "hello world"));
    const second = handle.poll();
    check("second poll is empty (cursor advanced)", second.length === 0);
  }

  // ---- E: gate mints stable id, no raw id leak, structured approve ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    const gatePromise = client.emitServerRequest(99, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/x.ts" });
    const events = handle.poll();
    const gate = events.find((e) => e.kind === "requires-action");
    check("gate surfaces via poll with a stable g<n> id", !!gate && /^g\d+$/.test(gate.gate_id));
    check("gate does NOT leak the raw JSON-RPC id (99)", !!gate && gate.gate_id !== 99 && gate.gate_id !== "99");
    const ans = handle.answer(gate.gate_id, "approve");
    check("answer(approve) reports ok", ans.ok === true);
    const decision = await gatePromise;
    check("gate resolves to accept", decision?.decision === "accept");
  }

  // ---- F: user-input gate carries schema; structured multi-answer survives ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    const gatePromise = client.emitServerRequest(100, SERVER_REQUEST.TOOL_REQUEST_USER_INPUT, {
      questions: [{ id: "q7", prompt: "favorite color?" }]
    });
    const events = handle.poll();
    const gate = events.find((e) => e.kind === "requires-action");
    check("user-input gate carries a schema with question ids", gate?.schema?.questions?.[0]?.id === "q7");
    const ans = handle.answer(gate.gate_id, "submit", { q7: ["blue"] });
    check("structured answer reports ok", ans.ok === true);
    const decision = await gatePromise;
    check("structured user-input answer survives (answers.q7.answers=['blue'])",
      decision?.answers?.q7?.answers?.[0] === "blue");
  }

  // ---- G: stale/unknown gate answer reports cleanly ----
  {
    const { session, client, handle } = await makeHandle(STEER_OK);
    check("answering an unknown gate reports unknown-gate", handle.answer("g999", "approve").ok === false);
    // raise a gate, then close the session (self-rejects) -> answer must report expired, not hang
    client.emitServerRequest(101, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/y.ts" });
    const gate = handle.poll().find((e) => e.kind === "requires-action");
    session.close(); // rejects held gates in the core
    const ans = handle.answer(gate.gate_id, "approve");
    check("answering an already-resolved gate reports expired (not a silent no-op)", ans.ok === false && ans.reason === "expired");
  }

  // ---- H: ring is bounded; overflow drops-oldest + a `dropped` notice ----
  {
    const { client, handle } = await makeHandle(STEER_OK, { maxBuffered: 3 });
    for (let i = 1; i <= 5; i++) {
      client.emitNotification("item/completed", { item: { type: "agentMessage", text: `m${i}` } });
    }
    const events = handle.poll();
    const dropped = events.find((e) => e.kind === "dropped");
    check("overflow emits a dropped notice with the count", dropped?.count === 2);
    const texts = events.filter((e) => e.kind === "message").map((e) => e.text);
    check("only the newest maxBuffered messages survive (m3,m4,m5)", texts.join(",") === "m3,m4,m5");
    check("cursor advanced past all pushed events (second poll empty)", handle.poll().length === 0);
  }

  // ---- P4: near-cap warning fires BEFORE overflow ----
  {
    const { client, handle } = await makeHandle(STEER_OK, { maxBuffered: 10 });
    for (let i = 1; i <= 9; i++) {
      client.emitNotification("item/completed", { item: { type: "agentMessage", text: `n${i}` } });
    }
    const events = handle.poll();
    const nearCap = events.find((e) => e.kind === "near-cap");
    check("near-cap notice fires when backlog nears the cap", !!nearCap && nearCap.backlog === 9 && nearCap.cap === 10);
    check("no drop yet at near-cap (heads-up is pre-overflow)", !events.some((e) => e.kind === "dropped"));
  }

  // ---- I: open gates re-surface on every poll until answered ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    client.emitServerRequest(102, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/z.ts" });
    const p1 = handle.poll();
    const g1 = p1.find((e) => e.kind === "requires-action");
    check("gate appears on first poll", !!g1);
    const p2 = handle.poll();
    check("still-open gate re-surfaces on a later poll (eviction can't strand it)",
      p2.some((e) => e.kind === "requires-action" && e.gate_id === g1.gate_id && e.open === true));
    handle.answer(g1.gate_id, "decline");
    const p3 = handle.poll();
    check("answered gate no longer re-surfaces", !p3.some((e) => e.kind === "requires-action"));
  }

  // ---- J: stop() interrupts an active turn before detach ----
  {
    const { client, handle } = await makeHandle(STEER_OK);
    await handle.send("run"); // running
    await handle.stop();
    check("stop() interrupts the active turn (turn/interrupt sent)", !!lastSent(client, METHOD.TURN_INTERRUPT));
  }

  // ---- K: session close rejects a held gate to a safe default ----
  {
    const { session, client, handle } = await makeHandle(STEER_OK);
    const gatePromise = client.emitServerRequest(103, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/w.ts" });
    session.close();
    const decision = await gatePromise;
    check("held gate rejected to safe default (decline) on close", decision?.decision === "decline");
  }

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (fake transport, direct-drive handle)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
