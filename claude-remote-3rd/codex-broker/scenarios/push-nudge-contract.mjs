/**
 * push-nudge-contract — $0 independent-oracle scenario for server-initiated push
 * NUDGES (P-D). This contract covers the NUDGE path (gate / turn-completed wake-nudge):
 * when an opt-in handle hits a gate (requires-action) or completes a turn, the server
 * fires ONE `notifications/claude/channel` frame telling the driver to `codex_poll`; the
 * structured payload still lands via poll (regular buffer/gate path), untouched.
 * Body-push (a push carrying the codex body, default on) is covered separately in
 * push-body-contract / push-filter-contract.
 *
 * Independent oracle (M5 — do NOT hand-roll a fake notify and assert self-consistent
 * green): construct a REAL McpServer via the vendored buildServer (which now declares
 * the `experimental.claude/channel` capability) + a fake transport that CAPTURES every
 * JSON-RPC frame `server.server.notification()` writes. The push travels the REAL SDK
 * send path (assertNotificationCapability -> transport.send), and the real post-connect
 * `makeNotify(server)` seam the runtime uses — no mock notification stands in for it.
 *
 * Contract asserted:
 *   1. WIRE + CAPABILITY: a gate + a turn-completed each emit exactly one nudge frame
 *      with method `notifications/claude/channel`, content carrying handle + reason
 *      (and NO codex body), meta { from:codex, id:handle }; the server declares the
 *      experimental capability (so the real client negotiates the push channel).
 *   2. OPT-IN: emitPush=false (the codex_delegate default) -> ZERO frames.
 *   3. BEST-EFFORT: a notify that throws (transport.send throws) never breaks the
 *      buffer/poll/gate — the gate is still surfaced on poll and answerable.
 *   4. DEBOUNCE by gate identity (NOT by handle): the SAME gate replayed -> one frame;
 *      two DISTINCT gates in one turn -> two frames (never swallow the 2nd gate).
 *
 * Run: bun scenarios/push-nudge-contract.mjs
 */
import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { McpCodexManager, formatNudge } from "../src/mcp/manager.mjs";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { EVENT, ACTION } from "../src/codex/events.mjs";
import { METHOD, NOTIFY, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

/** let the fire-and-forget push (Promise.resolve(notification).catch) settle. */
const settle = () => new Promise((r) => setTimeout(r, 5));

const CH = "notifications/claude/channel";
const chFrames = (frames) => frames.filter((f) => f.method === CH);

const STEER_OK = {
  [METHOD.THREAD_START]: () => ({ thread: { id: "thr_1" } }),
  [METHOD.TURN_START]: () => ({ turn: { id: "turn_1", status: "inProgress" } }),
  [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
  [METHOD.TURN_INTERRUPT]: () => ({})
};

/**
 * The independent oracle: a REAL McpServer (with the real capability) + a REAL
 * manager whose post-connect notify seam is wired exactly as runStdio does, over a
 * fake transport that captures every written frame.
 */
async function makeOracle({ throwOnSend = false } = {}) {
  const frames = [];
  const transport = {
    async start() {},
    async send(msg) {
      if (throwOnSend) throw new Error("transport send boom (best-effort push must swallow this)");
      frames.push(msg);
    },
    async close() {},
    onmessage: null,
    onclose: null,
    onerror: null
  };
  const manager = new McpCodexManager({});
  const { server } = buildServer(manager);
  await server.connect(transport);
  manager.notify = makeNotify(server); // the REAL seam (server.mjs runStdio parity)
  return { manager, server, frames, transport };
}

/** A real CodexSession/handle over a fake client, with the manager's push seam. */
async function makeHandle(manager, { emitPush = false } = {}) {
  const client = new FakeCodexClient({ responses: STEER_OK });
  const session = new CodexSession(client, {});
  attachSession(client, session);
  await session.start();
  const handle = new McpCodexHandle(session, {
    handleId: "h1",
    emitPush,
    pushFn: (payload) => manager._pushNudge(payload)
  });
  return { client, session, handle };
}

async function run() {
  // ---- 1: WIRE + CAPABILITY — a gate and a turn-completed each push one frame ----
  {
    const { manager, server, frames } = await makeOracle();
    const { client, handle } = await makeHandle(manager, { emitPush: true });

    const caps = server.server.getCapabilities();
    check("server declares experimental claude/channel capability (real client negotiates push)",
      !!(caps && caps.experimental && caps.experimental["claude/channel"]));
    check("tool capability still auto-declared alongside (registerCapabilities merge, not replace)",
      !!(caps && caps.tools));

    // a gate: emit a server-request -> REQUIRES_ACTION -> nudge
    client.emitServerRequest(200, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/secret-plan.ts" });
    await settle();
    let f = chFrames(frames);
    check("a gate emits exactly one nudge frame", f.length === 1);
    check("nudge frame uses the real channel method (traveled assertNotificationCapability + transport.send)", f[0]?.method === CH);
    check("nudge content carries the handle id", /handle=h1/.test(f[0]?.params?.content ?? ""));
    check("nudge content carries reason=gate", /reason=gate/.test(f[0]?.params?.content ?? ""));
    check("nudge is a WAKE-nudge, NOT the codex body (no gate path/prompt leaked)",
      !/secret-plan/.test(f[0]?.params?.content ?? ""));
    check("nudge meta tags from=codex + id=handle", f[0]?.params?.meta?.from === "codex" && f[0]?.params?.meta?.id === "h1");

    // a turn-completed: emit the notification -> nudge
    client.emitNotification(NOTIFY.TURN_COMPLETED, { turn: { id: "turn_1" } });
    await settle();
    f = chFrames(frames);
    const tc = f.find((x) => /reason=turn-completed/.test(x.params?.content ?? ""));
    check("a turn-completed emits a nudge frame", !!tc);
    check("turn-completed nudge carries the handle id", /handle=h1/.test(tc?.params?.content ?? ""));

    // the payload STILL lands via poll (push does not replace poll delivery)
    const polled = handle.poll();
    check("the gate is STILL delivered structurally via poll (push is a wake, not a replacement)",
      polled.some((e) => e.kind === "requires-action"));
  }

  // ---- 2: OPT-IN — emitPush=false (the codex_delegate default) -> ZERO frames ----
  {
    const { manager, frames } = await makeOracle();
    const { client } = await makeHandle(manager, { emitPush: false });
    client.emitServerRequest(201, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/x.ts" });
    client.emitNotification(NOTIFY.TURN_COMPLETED, { turn: { id: "turn_1" } });
    await settle();
    check("emitPush=false pushes ZERO frames (delegate / non-opted handles never nudge)", chFrames(frames).length === 0);
  }

  // ---- 3: BEST-EFFORT — a throwing notify never breaks buffer/poll/gate ----
  {
    const { manager } = await makeOracle({ throwOnSend: true });
    const { client, handle } = await makeHandle(manager, { emitPush: true });
    let threw = false;
    try {
      client.emitServerRequest(202, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { path: "src/y.ts" });
      await settle();
    } catch {
      threw = true;
    }
    check("a throwing push never propagates out of the event dispatch (best-effort)", threw === false);
    const polled = handle.poll();
    const gate = polled.find((e) => e.kind === "requires-action");
    check("the gate is still buffered + surfaced on poll despite the push failure", !!gate);
    const ans = handle.answer(gate.gate_id, "approve");
    check("the gate is still ANSWERABLE despite the push failure (push never blocks the gate)", ans.ok === true);
  }

  // ---- 4: DEBOUNCE by gate identity, not by handle ----
  {
    const { manager, frames } = await makeOracle();
    const { handle } = await makeHandle(manager, { emitPush: true });
    // same underlying gate (same jsonrpc gateId) replayed through _onEvent -> ONE frame
    handle._onEvent({ kind: EVENT.REQUIRES_ACTION, gateId: "jr1", actionType: ACTION.APPROVAL, prompt: "approve?", raw: {} });
    handle._onEvent({ kind: EVENT.REQUIRES_ACTION, gateId: "jr1", actionType: ACTION.APPROVAL, prompt: "approve?", raw: {} });
    await settle();
    check("the SAME gate replayed pushes exactly ONE frame (debounced by gate identity)", chFrames(frames).length === 1);
    // a SECOND, DISTINCT gate in the same turn -> a second frame (never swallow the 2nd gate)
    handle._onEvent({ kind: EVENT.REQUIRES_ACTION, gateId: "jr2", actionType: ACTION.APPROVAL, prompt: "and this?", raw: {} });
    await settle();
    check("a distinct 2nd gate in the same turn pushes a 2nd frame (debounce is per-gate, NOT per-handle)", chFrames(frames).length === 2);
  }

  // ---- 5: formatNudge — a compact one-liner, never the codex body ----
  {
    const gate = formatNudge({ handle: "hX", thread_id: "t", reason: "gate", gate_id: "g3", action_type: "approval", prompt: "should never appear" });
    check("formatNudge(gate) names the handle + gate + action, tells the driver to poll",
      /hX/.test(gate) && /g3/.test(gate) && /approval/.test(gate) && /codex_poll/.test(gate));
    check("formatNudge(gate) does NOT embed the prompt/body (wake-nudge only)", !/should never appear/.test(gate));
    const tc = formatNudge({ handle: "hX", thread_id: "t", reason: "turn-completed" });
    check("formatNudge(turn-completed) names the handle + reason + poll hint", /hX/.test(tc) && /turn-completed/.test(tc) && /codex_poll/.test(tc));
  }

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (real McpServer + capturing transport; push=wake-nudge)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
