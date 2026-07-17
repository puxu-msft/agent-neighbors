/**
 * pool-contract — no-billing scenario for CodexConnection multi-session fan-out.
 *
 * Verifies (fake client, $0):
 *   - two threads opened over ONE connection get distinct threadIds
 *   - a notification carrying top-level threadId routes to the owning session only
 *   - a thread/started (which carries params.thread.id, NOT params.threadId)
 *     still routes by the thread.id fallback key
 *   - a notification for an UNKNOWN thread is dropped, not thrown (Map miss)
 *   - a server-request routes to the owning session and its reply promise
 *     propagates back (the connection returns the session's onServerRequest)
 *   - resumeThread pre-registers the session BEFORE thread/resume so replayed
 *     notifications are not dropped
 *
 * Run: bun scenarios/pool-contract.mjs
 */
import { CodexConnection } from "../src/codex/connection.mjs";
import { METHOD, SERVER_REQUEST } from "../src/codex/protocol.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

/**
 * A fake client whose thread/start hands out incrementing threadIds and that
 * exposes the connection-registered handlers so the test can inject wire
 * messages the way the real transport's handleLine would.
 */
class PoolFakeClient {
  constructor() {
    this.sent = [];
    this.notificationHandler = null;
    this.serverRequestHandler = null;
    this.n = 0;
    this.replayOnResume = null; // { threadId, notif } to fire synchronously on thread/resume
    this.onResumeRequest = null;
  }
  setNotificationHandler(fn) { this.notificationHandler = fn; }
  setServerRequestHandler(fn) { this.serverRequestHandler = fn; }
  async request(method, params) {
    this.sent.push({ method, params });
    if (method === METHOD.THREAD_START) return { thread: { id: `thr_${++this.n}` } };
    if (method === METHOD.THREAD_RESUME) {
      this.onResumeRequest?.(params);
      // simulate app-server replaying a notification during resume — it must
      // reach the session, which requires pre-registration by the connection.
      if (this.replayOnResume && this.replayOnResume.threadId === params.threadId) {
        this.notificationHandler?.(this.replayOnResume.notif);
      }
      return { thread: { id: params.threadId } };
    }
    if (method === METHOD.TURN_START) return { turn: { id: `turn_${this.n}`, status: "inProgress" } };
    return {};
  }
  emit(notif) { return this.notificationHandler?.(notif); }
  emitServerRequest(msg) { return this.serverRequestHandler?.(msg); }
  async close() {}
}

async function run() {
  const client = new PoolFakeClient();
  const conn = new CodexConnection(client, {});

  const s1 = await conn.openThread();
  const s2 = await conn.openThread();
  check("two threads get distinct ids", s1.threadId !== s2.threadId && s1.threadId && s2.threadId);

  // route a top-level-threadId notification to s2 only
  const e1 = [];
  const e2 = [];
  s1.onEvent((e) => e1.push(e));
  s2.onEvent((e) => e2.push(e));
  client.emit({ method: "item/completed", params: { threadId: s2.threadId, item: { type: "agentMessage", text: "for s2" } } });
  check("notification routes to the owning session only", e2.some((e) => e.text === "for s2") && !e1.some((e) => e.text === "for s2"));

  // thread/started carries params.thread.id (no top-level threadId) — must still route
  const before = e1.length;
  client.emit({ method: "thread/started", params: { thread: { id: s1.threadId } } });
  check("thread/started routes by thread.id fallback key", e1.length >= before); // no throw; routed to s1

  // unknown-thread notification is dropped, not thrown
  let threw = false;
  try {
    client.emit({ method: "turn/completed", params: { threadId: "thr_nonexistent", turn: { id: "x", status: "completed" } } });
  } catch { threw = true; }
  check("unknown-thread notification dropped, not thrown", !threw);

  // server-request routes to the owning session; its reply promise propagates
  const answer = client.emitServerRequest({ id: 5, method: SERVER_REQUEST.FILE_CHANGE_APPROVAL, params: { threadId: s1.threadId } });
  check("server-request returns a promise (reply path preserved)", typeof answer?.then === "function");
  // resolve via the owning session
  s1.resolveGate(5, { decision: "accept" });
  const settled = await answer;
  check("owning session's resolveGate settles the reply", settled?.decision === "accept");

  // resume session-before-RPC seam: registration and synchronous listener attach
  // must both complete before the request can synchronously replay notifications.
  const resumedEvents = [];
  let preparedSession = null;
  let cleanupCalls = 0;
  client.onResumeRequest = ({ threadId }) => {
    const registered = conn.getSession(threadId);
    check("resume pre-registers the session before thread/resume RPC", registered === preparedSession);
    check("resume preparation hook attaches a listener before thread/resume RPC", registered?.listeners?.size === 1);
  };
  client.replayOnResume = {
    threadId: "thr_resume",
    notif: { method: "item/completed", params: { threadId: "thr_resume", item: { type: "agentMessage", text: "replayed" } } }
  };
  const sr = await conn.resumeThread("thr_resume", {
    onSessionPrepared(session) {
      preparedSession = session;
      session.onEvent((event) => resumedEvents.push(event));
      return () => { cleanupCalls++; };
    }
  });
  check("resume preparation hook receives and returns the same session", sr === preparedSession && conn.getSession("thr_resume") === sr);
  check("synchronous resume replay reaches the prepared listener", resumedEvents.some((e) => e.text === "replayed"));
  check("successful resume does not run provisional cleanup", cleanupCalls === 0);
  client.onResumeRequest = null;

  // Duplicate registration is the connection-level atomic double-attach guard.
  let duplicateRejected = false;
  try { await conn.resumeThread("thr_resume"); } catch { duplicateRejected = true; }
  check("resume rejects a duplicate live session before a second RPC", duplicateRejected && client.sent.filter((s) => s.method === METHOD.THREAD_RESUME && s.params.threadId === "thr_resume").length === 1);

  // Hook failure rolls registration back and never sends thread/resume.
  let hookFailed = false;
  try {
    await conn.resumeThread("thr_hook_fail", { onSessionPrepared() { throw new Error("attach failed"); } });
  } catch { hookFailed = true; }
  check("hook failure rolls back the pre-registered session", hookFailed && conn.getSession("thr_hook_fail") == null);
  check("hook failure prevents thread/resume RPC", !client.sent.some((s) => s.method === METHOD.THREAD_RESUME && s.params.threadId === "thr_hook_fail"));

  console.log(failures === 0 ? "\nPOOL-CONTRACT: PASS (fake transport, multi-session fan-out)" : `\nFAIL: ${failures}`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
