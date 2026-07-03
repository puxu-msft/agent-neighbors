/**
 * resume-contract — no-billing scenario for boot-resume reconciliation.
 *
 * Verifies (fake client + temp sqlite, $0):
 *   - reconcile resumes each persisted thread by threadId (issues thread/resume,
 *     pre-registers the session so replay isn't dropped) and rebuilds it
 *   - a resume that REJECTS (rollout gone) drops the row honestly (deleteThread)
 *   - a resume that HANGS is bounded by the per-resume timeout and also dropped,
 *     without blocking the remaining rows
 *   - sequential processing: all non-failing rows resume even when one fails
 *
 * Run: bun scenarios/resume-contract.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexConnection } from "../src/codex/connection.mjs";
import { reconcileOnBoot } from "../src/state/reconcile.mjs";
import { createStore } from "../src/state/store.mjs";
import { METHOD } from "../src/codex/protocol.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

/** Fake client: thread/resume succeeds, rejects, or hangs per threadId. */
class ResumeFakeClient {
  constructor({ reject = new Set(), hang = new Set() } = {}) {
    this.sent = [];
    this.reject = reject;
    this.hang = hang;
    this.notificationHandler = null;
    this.serverRequestHandler = null;
  }
  setNotificationHandler(fn) { this.notificationHandler = fn; }
  setServerRequestHandler(fn) { this.serverRequestHandler = fn; }
  async request(method, params) {
    this.sent.push({ method, params });
    if (method === METHOD.THREAD_RESUME) {
      if (this.reject.has(params.threadId)) throw new Error(`rollout gone: ${params.threadId}`);
      if (this.hang.has(params.threadId)) return new Promise(() => {}); // never settles
      return { thread: { id: params.threadId } };
    }
    return {};
  }
  async close() {}
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "codex-broker-resume-"));
  try {
    // seed a store with three persisted threads
    const seed = createStore(dir);
    seed.putThread({ peerId: "p_ok", threadId: "thr_ok", sessionId: "s1", path: null, alias: "a1", status: "active" });
    seed.putThread({ peerId: "p_gone", threadId: "thr_gone", sessionId: "s2", path: null, alias: "a2", status: "active" });
    seed.putThread({ peerId: "p_ok2", threadId: "thr_ok2", sessionId: "s3", path: null, alias: "a3", status: "active" });
    seed.close();

    // fresh boot: p_gone rejects; the other two must still resume (sequential)
    const store = createStore(dir);
    const client = new ResumeFakeClient({ reject: new Set(["thr_gone"]) });
    const conn = new CodexConnection(client, {});
    const { resumed, dropped } = await reconcileOnBoot({ store, connection: conn, bus: null, logger: null });

    check("two good threads resumed", resumed.length === 2 && resumed.every((r) => r.session));
    check("issued thread/resume for the good ones", ["thr_ok", "thr_ok2"].every((t) => client.sent.some((s) => s.method === METHOD.THREAD_RESUME && s.params.threadId === t)));
    check("failed resume dropped from store", store.getThread("p_gone") === undefined && dropped.includes("p_gone"));
    check("good rows survive in store", store.getThread("p_ok") && store.getThread("p_ok2"));
    check("resumed sessions registered in connection", conn.getSession("thr_ok") && conn.getSession("thr_ok2"));
    check("failed thread not registered in connection", conn.getSession("thr_gone") === undefined);
    store.close();

    // hung resume is bounded by the timeout and dropped. The timeout timer is
    // unref'd (correct for prod), so hold the loop open while we await it.
    const store2 = createStore(dir);
    store2.putThread({ peerId: "p_hang", threadId: "thr_hang", sessionId: "s4", path: null, alias: "a4", status: "active" });
    const client2 = new ResumeFakeClient({ hang: new Set(["thr_hang"]) });
    const conn2 = new CodexConnection(client2, { resumeTimeoutMs: 50 });
    const keepAlive = setInterval(() => {}, 10);
    const r2 = await reconcileOnBoot({ store: store2, connection: conn2, bus: null, logger: null });
    clearInterval(keepAlive);
    check("hung resume timed out and dropped", r2.dropped.includes("p_hang") && store2.getThread("p_hang") === undefined);
    check("hung thread rolled back from connection", conn2.getSession("thr_hang") === undefined);
    store2.close();

    console.log(failures === 0 ? "\nRESUME-CONTRACT: PASS (fake transport + temp sqlite)" : `\nFAIL: ${failures}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
