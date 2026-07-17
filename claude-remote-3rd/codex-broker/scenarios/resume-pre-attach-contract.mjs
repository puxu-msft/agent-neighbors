// resume-pre-attach-contract — $0 contract for the B1 session-before-RPC resume seam.
// Covers provisional visibility, replay routing, stable gates, rollback, reservations,
// identity, Phase 3 exactly-once preservation, and the orphan-gate timeout backstop.
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { METHOD, NOTIFY, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { CLAUDE_SENTINEL } from "../src/codex/events.mjs";

let failures = 0;
function check(label, condition) {
  const ok = !!condition;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}
const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class RegistrySpy {
  constructor(entries = {}) {
    this.sid = "sid-test";
    this.map = new Map(Object.entries(entries));
    this.upserts = [];
    this.prunes = [];
  }
  get(label) { return this.map.get(label) ?? null; }
  readSid() { return null; }
  scanAll() { return []; }
  upsert(label, entry) { this.upserts.push({ label, entry }); this.map.set(label, entry); }
  prune(label) { this.prunes.push(label); return this.map.delete(label); }
}

class ResumeClient {
  constructor(onResume) {
    this.onResume = onResume;
    this.sent = [];
    this.notificationHandler = null;
    this.serverRequestHandler = null;
    this.closed = false;
    this.exitPromise = new Promise((resolve) => { this.resolveExit = resolve; });
  }
  setNotificationHandler(fn) { this.notificationHandler = fn; }
  setServerRequestHandler(fn) { this.serverRequestHandler = fn; }
  async request(method, params) {
    this.sent.push({ method, params });
    if (method === METHOD.THREAD_RESUME) return await this.onResume?.(params, this) ?? { thread: { id: params.threadId } };
    return {};
  }
  emit(method, params) { return this.notificationHandler?.({ method, params }); }
  gate(id, method, params) { return this.serverRequestHandler?.({ id, method, params }); }
  async close() { this.closed = true; this.resolveExit?.(); }
}

function managerRig(onResume, opts = {}) {
  const client = new ResumeClient(onResume);
  const registry = opts.registry ?? new RegistrySpy();
  const manager = new McpCodexManager({
    cwd: "/repo",
    connectFn: async () => client,
    registry,
    gateTimeoutMs: opts.gateTimeoutMs,
    maxHandles: opts.maxHandles
  });
  return { manager, client, registry };
}

async function run() {
  // 1–5, 11: the provisional handle is subscribed but not public before RPC; all accepted
  // replay uses the ordinary handle path; publish reuses the exact same session/handle/listener.
  {
    let manager;
    let requestSession;
    let provisionalHandle;
    let gatePromise;
    const richPushes = [];
    const rig = managerRig(({ threadId }, client) => {
      requestSession = manager.connection.getSession(threadId);
      const reservation = manager.pendingResumesByThread.get(threadId);
      provisionalHandle = reservation?.handle ?? null;
      check("B1.1 session is registered when thread/resume enters the transport", requestSession != null);
      check("B1.1 provisional handle listener is attached before thread/resume", requestSession?.listeners?.size === 1 && provisionalHandle?.session === requestSession);
      check("B1.7 provisional handle is not visible in the public handles Map", !manager.handles.has("resumed"));

      client.emit(NOTIFY.TURN_STARTED, { threadId, turn: { id: "turn_replay" } });
      client.emit(NOTIFY.ITEM_COMPLETED, { threadId, item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} directed` } });
      client.emit(NOTIFY.ITEM_COMPLETED, { threadId, item: { type: "agentMessage", text: "working text" } });
      client.emit(NOTIFY.TOKEN_USAGE_UPDATED, { threadId, turnId: "turn_replay", tokenUsage: { total: { totalTokens: 12 }, modelContextWindow: 100 } });
      client.emit(NOTIFY.ERROR, { threadId, error: { message: "replayed error" } });
      // Rejected by the existing lifecycle owner rule and therefore absent from the handle.
      client.emit(NOTIFY.TURN_COMPLETED, { threadId, turn: { id: "stale_turn", status: "completed" } });
      gatePromise = client.gate(901, SERVER_REQUEST.TOOL_REQUEST_USER_INPUT, {
        threadId,
        questions: [{ id: "q1", prompt: "continue?" }]
      });
      client.emit(NOTIFY.TURN_COMPLETED, { threadId, turn: { id: "turn_replay", status: "completed" } });
      return { thread: { id: threadId } };
    });
    manager = rig.manager;
    manager.notify = (body) => richPushes.push(body);
    const result = await manager.resume({ thread_id: "thr_replay", label: "resumed" });
    const handle = manager.handles.get(result.handle);
    const session = manager.connection.getSession(result.thread_id);

    check("B1.11 resume result, provisional handle, and connection Map share one session", session === requestSession && handle === provisionalHandle && handle.session === session);
    check("B1.11 successful publish does not add a second session listener", session.listeners.size === 1);
    check("B1.2 replay gate is pinned and represented by exactly one stable gate", session.gates.get(901)?.timer === null && handle.gates.size === 1 && handle.gateSeq === 1);
    const status = manager.status("resumed");
    check("B1.2 status exposes the replayed gate after publish", status.status === "gated" && status.open_gates === 1);
    const events = manager.poll("resumed", ["text"]);
    const kinds = events.map((event) => event.kind);
    const replayProjection = events.filter((event) => ["turn-started", "message", "token-usage", "error", "completion"].includes(event.kind));
    check("B1.4 accepted non-gate replay keeps ordinary ingest order and monotonic seq", replayProjection.map((event) => event.kind).join(",") === "turn-started,message,message,token-usage,error,completion" && replayProjection.every((event, index, all) => index === 0 || event.seq > all[index - 1].seq));
    check("B1.4 text replay is accumulated into completion while stale lifecycle stays invisible", events.some((event) => event.kind === "completion" && event.text === "working text") && !events.some((event) => event.from_turn === "stale_turn" || event.turnId === "stale_turn"));
    const gateFrames = events.filter((event) => event.kind === "requires-action");
    check("B1.2/B1.3 replay gate is polled once with one stable id", gateFrames.length === 1 && gateFrames[0].gate_id === handle.openGate.gate_id && handle.gateSeq === 1);
    check("B1.5 accepted terminal replay produces one claim and one completion", handle._terminalClaims.size === 1 && events.filter((event) => event.kind === "completion").length === 1 && richPushes.length === 0);
    const answer = manager.answer("resumed", gateFrames[0].gate_id, "submit", { q1: ["yes"] });
    check("B1.2 replay gate remains structurally answerable", answer.ok === true && (await gatePromise)?.answers?.q1?.answers?.[0] === "yes");
    check("B1.3 answered replay gate does not re-surface", !manager.poll("resumed").some((event) => event.kind === "requires-action"));
    check("B1.7 reservation is released after successful publish", manager.pendingResumesByHandle.size === 0 && manager.pendingResumesByThread.size === 0);
  }

  // 6: rejection after a pre-RPC replay gate performs ordered cleanup and own-label prune.
  {
    let manager;
    let preparedSession;
    let gatePromise;
    const registry = new RegistrySpy({ stale: { thread_id: "thr_reject" } });
    const rig = managerRig(({ threadId }, client) => {
      preparedSession = manager.connection.getSession(threadId);
      gatePromise = client.gate(902, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId, path: "x.ts" });
      throw new Error("resume rejected");
    }, { registry });
    manager = rig.manager;
    let rejected = false;
    try { await manager.resume({ label: "stale" }); } catch { rejected = true; }
    check("B1.6 rejected RPC removes listener, session, handle, and reservations", rejected && preparedSession.listeners.size === 0 && manager.connection.getSession("thr_reject") == null && manager.handles.size === 0 && manager.pendingResumesByHandle.size === 0 && manager.pendingResumesByThread.size === 0);
    check("B1.6 rejected RPC safe-defaults the replay gate", (await gatePromise)?.decision === "decline" && preparedSession.gates.size === 0);
    check("B1.6 failed own-label resume prunes without a successful registry write", registry.prunes.join(",") === "stale" && registry.upserts.length === 0);
  }

  // 7: timeout uses the same rollback and leaves no listener/timer/reservation.
  {
    let manager;
    let preparedSession;
    let gatePromise;
    const rig = managerRig(({ threadId }, client) => {
      preparedSession = manager.connection.getSession(threadId);
      gatePromise = client.gate(903, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId, path: "timeout.ts" });
      return new Promise(() => {});
    });
    manager = rig.manager;
    const connection = await manager._ensureConnection();
    connection.resumeTimeoutMs = 20;
    const keepAlive = setInterval(() => {}, 5);
    let timedOut = false;
    try { await manager.resume({ thread_id: "thr_timeout", label: "timeout" }); } catch (error) { timedOut = /timed out/.test(String(error)); }
    clearInterval(keepAlive);
    check("B1.7 timeout removes listener, session, handle, and reservations", timedOut && preparedSession.listeners.size === 0 && connection.getSession("thr_timeout") == null && manager.handles.size === 0 && manager.pendingResumesByHandle.size === 0 && manager.pendingResumesByThread.size === 0);
    check("B1.7 timeout closes the session gate with safe default and no timer", (await gatePromise)?.decision === "decline" && preparedSession.gates.size === 0);
  }

  // 8: a synchronous provisional-construction failure rolls back before any RPC.
  {
    const { manager, client } = managerRig(() => ({ thread: { id: "unexpected" } }));
    let failed = false;
    try { await manager.resume({ thread_id: "thr_hook_fail", label: "hook-fail", ingest_categories: {} }); } catch { failed = true; }
    check("B1.8 attach-hook failure sends no thread/resume and leaves no phantom", failed && !client.sent.some((entry) => entry.method === METHOD.THREAD_RESUME) && manager.connection.getSession("thr_hook_fail") == null && manager.handles.size === 0 && manager.pendingResumesByHandle.size === 0 && manager.pendingResumesByThread.size === 0);
  }

  // 9: same-label concurrency is serialized before the second RPC.
  {
    const first = deferred();
    let requestCount = 0;
    const { manager, client } = managerRig(() => { requestCount++; return first.promise; });
    const winner = manager.resume({ thread_id: "thr_label_1", label: "same-label" });
    await delay();
    let loserRejected = false;
    try { await manager.resume({ thread_id: "thr_label_2", label: "same-label" }); } catch { loserRejected = true; }
    first.resolve({ thread: { id: "thr_label_1" } });
    await winner;
    check("B1.9 concurrent same-label resume reserves before RPC and cannot overwrite", loserRejected && requestCount === 1 && client.sent.filter((entry) => entry.method === METHOD.THREAD_RESUME).length === 1 && manager.handles.get("same-label")?.threadId === "thr_label_1");
  }

  // 10: same-thread/different-label manager reservation protects the winner; the connection's
  // atomic duplicate guard is independently exercised in pool-contract.
  {
    const first = deferred();
    const { manager, client } = managerRig(() => first.promise);
    const winner = manager.resume({ thread_id: "thr_shared", label: "winner" });
    await delay();
    const winningSession = manager.connection.getSession("thr_shared");
    let loserRejected = false;
    try { await manager.resume({ thread_id: "thr_shared", label: "loser" }); } catch { loserRejected = true; }
    first.resolve({ thread: { id: "thr_shared" } });
    await winner;
    check("B1.10 concurrent same-thread resume cannot close or replace the winner", loserRejected && client.sent.filter((entry) => entry.method === METHOD.THREAD_RESUME).length === 1 && manager.connection.getSession("thr_shared") === winningSession && winningSession.closed === false && manager.handles.has("winner") && !manager.handles.has("loser"));
  }

  // 12: preserve the 30-minute manager default plus the unmanaged-session backstop; a normal
  // manager replay gate is pinned, so even a deliberately tiny configured timeout cannot fire.
  {
    const defaultRig = managerRig(() => ({}));
    check("B1.12 manager keeps the 30-minute orphan/unmanaged gate backstop default", defaultRig.manager.gateTimeoutMs === 30 * 60_000);

    const unmanagedClient = new ResumeClient(() => ({}));
    const unmanaged = new CodexSession(unmanagedClient, { gateTimeoutMs: 15 });
    unmanaged.threadId = "thr_unmanaged";
    const unmanagedGate = unmanaged.onServerRequest({ id: 904, method: SERVER_REQUEST.FILE_CHANGE_APPROVAL, params: { threadId: unmanaged.threadId } });
    const keepAlive = setInterval(() => {}, 5); // session gate timers are intentionally unref'd in production
    const unmanagedDecision = await unmanagedGate;
    clearInterval(keepAlive);
    check("B1.12 an unmanaged session gate still safe-defaults", unmanagedDecision?.decision === "decline" && unmanaged.gates.size === 0);

    let manager;
    let pinnedPromise;
    const rig = managerRig(({ threadId }, client) => {
      pinnedPromise = client.gate(905, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId, path: "pinned.ts" });
      return {};
    }, { gateTimeoutMs: 15 });
    manager = rig.manager;
    await manager.resume({ thread_id: "thr_pinned", label: "pinned" });
    await delay(35);
    const handle = manager.handles.get("pinned");
    let settled = false;
    pinnedPromise.then(() => { settled = true; });
    await delay();
    check("B1.12 normal manager resume pins replay gate past configured timeout", settled === false && handle.gatedPinned === true && handle.session.gates.get(905)?.timer === null);
    const gateId = handle.openGate.gate_id;
    manager.answer("pinned", gateId, "decline");
    await pinnedPromise;
  }

  console.log(failures === 0 ? "\nRESUME-PRE-ATTACH-CONTRACT: PASS" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((error) => {
  console.error("scenario crashed:", error);
  process.exit(1);
});
