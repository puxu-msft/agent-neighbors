// ==VENDORED from claude-remote-3rd/codex-broker/src/codex/connection.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * CodexConnection — pool layer over ONE codex app-server client.
 *
 * Owns the single transport client, registers the SOLE notification /
 * server-request handlers, and fans each inbound message to the right
 * CodexSession by threadId. This is the transport-axis object that turns a
 * one-thread broker into a many-thread pool without a second connection.
 *
 * Routing key: notifications and all 5 server-request types carry a top-level
 * `threadId` in params EXCEPT `thread/started`, which carries `params.thread.id`
 * — so we key on `params.threadId ?? params.thread?.id` and tolerate a Map miss
 * silently (a stray/redundant notification for an unknown thread is dropped, not
 * thrown). Server-requests MUST return the session's onServerRequest() promise
 * so the transport sends the reply when the gate resolves.
 *
 * The connection is "one connection" — a future multi-connection pool can hold
 * several of these; the interface (openThread/resumeThread/closeThread) is the
 * seam.
 */
import {
  METHOD,
  threadResumeParams
} from "./protocol.mjs";
import { CodexSession } from "./session.mjs";

const DEFAULT_RESUME_TIMEOUT_MS = 30_000;

function routingKey(message) {
  const p = message?.params ?? {};
  return p.threadId ?? p.thread?.id ?? null;
}

export class CodexConnection {
  /**
   * @param {object} client  a connected transport (see transport.mjs connectCodex)
   * @param {object} [opts]   { logger, gateTimeoutMs, resumeTimeoutMs }
   */
  constructor(client, opts = {}) {
    this.client = client;
    this.opts = opts;
    this.logger = opts.logger ?? null;
    this.resumeTimeoutMs = opts.resumeTimeoutMs ?? DEFAULT_RESUME_TIMEOUT_MS;
    // Per-session defaults applied to EVERY session this connection creates
    // (openThread + resumeThread) — e.g. { autoCompact, compactRatio, gateTimeoutMs }.
    this.sessionDefaults = opts.sessionDefaults ?? {};

    /** threadId -> CodexSession */
    this.sessions = new Map();
    /**
     * Threads whose resume RPC timed out on this connection. JSON-RPC cannot prove
     * cancellation of server-side replay, so these ids stay unroutable and cannot be
     * retried until the caller explicitly reconnects/re-opens a fresh connection.
     */
    this.poisonedResumeThreads = new Set();
    this.closed = false;

    // the SOLE handlers on the shared client; fan out by threadId.
    this.client.setNotificationHandler((msg) => this._route(msg));
    this.client.setServerRequestHandler((msg) => this._routeServerRequest(msg));
  }

  _route(message) {
    const key = routingKey(message);
    const session = key != null ? this.sessions.get(key) : null;
    if (!session) {
      // redundant/unknown-thread notification (e.g. a thread/started for a
      // thread we haven't registered yet, or a late one after close) — drop it.
      return;
    }
    session.onNotification(message);
  }

  _routeServerRequest(message) {
    const key = routingKey(message);
    const session = key != null ? this.sessions.get(key) : null;
    if (!session) {
      // no owner — let the transport reject it (returning undefined -> -32601).
      this.logger?.warn?.("server-request for unknown thread", { key, method: message?.method });
      return undefined;
    }
    // MUST return the promise so the transport replies when the gate resolves.
    return session.onServerRequest(message);
  }

  /**
   * Open a new thread + session. threadId is unknown until thread/start
   * returns; register the session in the Map keyed by that id afterward. This
   * is safe because thread/start does not auto-start a turn — the only
   * notification that can precede registration is the redundant thread/started.
   */
  async openThread(sessionOpts = {}) {
    if (this.closed) throw new Error("CodexConnection is closed.");
    const session = new CodexSession(this.client, { logger: this.logger, ...this.sessionDefaults, ...sessionOpts });
    const threadId = await session.start();
    if (!threadId) throw new Error("thread/start returned no threadId.");
    this.sessions.set(threadId, session);
    return session;
  }

  /**
   * Resume a persisted thread on this (fresh) connection. CRITICAL: register
   * the session in the Map BEFORE issuing thread/resume, because resume replays
   * notifications and server-requests synchronously or before the RPC response.
   * `onSessionPrepared` is an INTERNAL SYNCHRONOUS lifecycle seam: after atomic
   * registration but before the request, it must attach the consumer that will
   * observe replay and may return an idempotent cleanup for rollback. A Promise
   * return is rejected rather than awaited because awaiting would reopen the
   * exact pre-attach window this seam closes. The connection remains ignorant of
   * the concrete consumer (for MCP this is McpCodexHandle).
   *
   * `path`/`cwd` are optional fallbacks — the primary path is threadId-only
   * (verified to re-attach a prior-process rollout with context intact); a stale
   * path could make an explicit-path resume fail where threadId-only succeeds,
   * so it is not sent by default.
   *
   * A resume that hangs (accepted-but-never-answered) would block boot forever
   * since transport.request has no timeout, so we bound it and treat a
   * timeout/rejection as a resume failure the caller can drop honestly.
   */
  async resumeThread(threadId, { path, cwd, onSessionPrepared } = {}) {
    if (this.closed) throw new Error("CodexConnection is closed.");
    if (!threadId) throw new Error("resumeThread requires a threadId.");
    if (this.poisonedResumeThreads.has(threadId)) {
      throw new Error(`thread ${threadId} resume previously timed out on this connection; reconnect/re-open before retrying.`);
    }
    // Final atomic double-attach guard. Manager reservations close its own races,
    // while this protects every caller and prevents a loser from replacing the
    // winner's session between preflight and registration.
    if (this.sessions.has(threadId)) {
      throw new Error(`thread ${threadId} is already live on this connection.`);
    }
    const session = new CodexSession(this.client, { logger: this.logger, ...this.sessionDefaults });
    session.threadId = threadId;
    this.sessions.set(threadId, session); // pre-register before replay

    let provisionalCleanup = null;
    try {
      if (onSessionPrepared != null) {
        if (typeof onSessionPrepared !== "function") throw new TypeError("onSessionPrepared must be a synchronous function.");
        provisionalCleanup = onSessionPrepared(session);
        if (provisionalCleanup?.then) {
          throw new TypeError("onSessionPrepared must complete synchronously, not return a Promise.");
        }
        if (provisionalCleanup != null && typeof provisionalCleanup !== "function") {
          throw new TypeError("onSessionPrepared must return an idempotent cleanup function or undefined.");
        }
      }
      const request = this.client.request(METHOD.THREAD_RESUME, threadResumeParams({ threadId, path, cwd }));
      await this._withTimeout(request, this.resumeTimeoutMs, `thread/resume ${threadId}`, {
        onTimeout: (timeoutError) => {
          // Poison before rollback deletes the session. Server-side work may continue,
          // but no same-connection retry can ever become the owner of its late replay.
          this.poisonedResumeThreads.add(threadId);
          this.client.cancelRequest?.(request, timeoutError);
        }
      });
      return session;
    } catch (error) {
      // Rollback order is load-bearing: detach the provisional consumer first so
      // close-induced gate events cannot re-enter it, safe-default every held gate,
      // then compare-delete only our own registration (never a concurrent winner).
      let cleanupError = null;
      try {
        provisionalCleanup?.();
      } catch (candidate) {
        cleanupError = candidate;
      }
      session.close();
      this.detachSession(threadId, session);
      if (cleanupError) {
        throw new AggregateError([error, cleanupError], `thread/resume ${threadId} failed and provisional cleanup also failed`);
      }
      throw error;
    }
  }

  _withTimeout(promise, ms, label, { onTimeout } = {}) {
    let timer;
    let settled = false;
    const observed = Promise.resolve(promise).then(
      (value) => {
        settled = true;
        return value;
      },
      (error) => {
        settled = true;
        throw error;
      }
    );
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (settled) return;
        const error = new Error(`${label} timed out after ${ms}ms`);
        try {
          onTimeout?.(error);
        } catch (timeoutCleanupError) {
          reject(new AggregateError([error, timeoutCleanupError], `${label} timed out and timeout cleanup failed`));
          return;
        }
        reject(error);
      }, ms);
      timer.unref?.();
    });
    return Promise.race([observed, timeout]).finally(() => clearTimeout(timer));
  }

  getSession(threadId) {
    return this.sessions.get(threadId);
  }

  /** Remove exactly the expected session without disturbing a replacement. */
  detachSession(threadId, expectedSession) {
    if (this.sessions.get(threadId) !== expectedSession) return false;
    this.sessions.delete(threadId);
    return true;
  }

  closeThread(threadId) {
    const session = this.sessions.get(threadId);
    if (!session) return;
    session.close();
    this.sessions.delete(threadId);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    await this.client.close();
  }

  /** The spawned codex app-server pid (for pidfile / reaping). */
  get pid() {
    return this.client?.pid ?? null;
  }
}
