// ==VENDORED from claude-remote-3rd/codex-broker/src/codex/session.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * Codex Session — the bidirectional driver state machine.
 *
 * Mirrors the requires_action pattern from
 * managed-agents-api/cloud-driver/session.ts (pending map keyed by gate id,
 * async resolve, clear-on-interrupt) but speaks the Codex app-server protocol.
 *
 * Knows NOTHING about intercom or "subagent". It exposes:
 *   - start()                     open a thread
 *   - inject(text)                idle -> turn/start, running -> turn/steer
 *   - interrupt()                 abort the active turn
 *   - resolveGate(gateId, result) answer a held server-request
 *   - onEvent(fn)                 subscribe to neutral events
 *   - close()
 *
 * The relationship layer drives it via those; the transport is injected so the
 * session is unit-testable against a fake client.
 *
 * Pooling: the session does NOT register transport handlers itself — a
 * CodexConnection owns the single shared client, registers the sole
 * notification/server-request handlers, and fans each message to the right
 * session by threadId, calling the public onNotification()/onServerRequest()
 * below. The session also does NOT close the shared client; the connection owns
 * the client lifecycle.
 */
import {
  METHOD,
  turnStartParams,
  turnSteerParams,
  turnInterruptParams,
  threadNameSetParams,
  threadCompactParams,
  safeDefaultResponse
} from "./protocol.mjs";
import {
  EVENT,
  normalizeNotification,
  classifyServerRequest
} from "./events.mjs";

const DEFAULT_GATE_TIMEOUT_MS = 120_000;
const DEFAULT_COMPACT_RATIO = 0.85;

/**
 * Sentinel returned by inject() when the active turn is non-steerable (a compact
 * or review turn the broker did not start). The relationship MUST NOT ack a
 * message whose inject returned this — leaving it on the bus so it redelivers
 * once the thread is idle again (native at-least-once, no in-memory queue).
 */
export const INJECT_DEFERRED = Symbol("codex-inject-deferred");

/**
 * True when a turn/steer rejection means the active turn is non-steerable
 * (compact/review). Reads the structured marker at error.data.data.codexErrorInfo
 * (billed-probe verified path — the app-server double-wraps the JSON-RPC error,
 * and transport.mjs sets error.data = message.error, so codexErrorInfo sits one
 * level deeper). Falls back to the real message string "cannot steer a compact
 * turn" — the schema-name regex does NOT match the wire message, so both are kept.
 */
export function isNonSteerableError(error) {
  const info = error?.data?.data?.codexErrorInfo ?? error?.data?.codexErrorInfo ?? null;
  if (info && typeof info === "object" && "activeTurnNotSteerable" in info) return true;
  return /cannot steer a (compact|review) turn|activeTurnNotSteerable|not steerable|non-steerable/i.test(
    String(error?.message ?? "")
  );
}

export class CodexSession {
  /**
   * @param {object} client  a transport with request/setNotificationHandler/
   *                          setServerRequestHandler/close (see transport.mjs)
   * @param {object} [opts]   { threadOptions, gateTimeoutMs, logger }
   */
  constructor(client, opts = {}) {
    this.client = client;
    this.opts = opts;
    this.logger = opts.logger ?? null;
    this.gateTimeoutMs = opts.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;

    this.threadId = null;
    this.activeTurnId = null; // non-null iff a turn is running
    // Authoritative lifecycle history. Protocol turn ids are opaque/non-orderable, so exact stale
    // rejection requires retaining terminal ids for this session's lifetime rather than guessing
    // with a fixed recent window. Session is the sole accepted/ignored transition source.
    this.terminalTurnIds = new Set();
    this.closed = false;

    // #1 compaction: observe token pressure; optionally auto-compact (default OFF).
    this.tokenUsage = null; // { total, contextWindow } from the last tokenUsage event
    this.compactPending = false; // a compact requested while a turn was running
    this.autoCompact = opts.autoCompact === true; // opt-in threshold trigger
    this.compactRatio = opts.compactRatio ?? DEFAULT_COMPACT_RATIO;

    /** gateId -> { method, resolve, timer } */
    this.gates = new Map();
    /** subscribers of neutral events */
    this.listeners = new Set();
    /** waiters for turn completion — the session's blocking turn-completion primitive (P0-7; tests use it; await uses a private listener) */
    this._idleWaiters = new Set();

    // NOTE: no transport handler self-registration. A CodexConnection owns the
    // single client's handlers and feeds this session via onNotification /
    // onServerRequest. (For standalone/unit use without a pool, a caller may
    // wire client.setNotificationHandler(m => session.onNotification(m)).)
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(event) {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch (error) {
        this.logger?.warn?.("event listener threw", { error: String(error) });
      }
    }
  }

  async start() {
    const res = await this.client.request(METHOD.THREAD_START, this.opts.threadOptions ?? {});
    this.threadId = res.threadId ?? res.thread?.id ?? null;
    // sessionId/path live inside the thread object on the real wire; keep them
    // for the durable registry (defensive: also accept a top-level shape).
    this.sessionId = res.thread?.sessionId ?? res.sessionId ?? null;
    this.rolloutPath = res.thread?.path ?? res.path ?? null;
    return this.threadId;
  }

  get isRunning() {
    return this.activeTurnId != null;
  }

  isTurnTerminal(turnId) {
    return turnId != null && this.terminalTurnIds.has(turnId);
  }

  markTurnTerminal(turnId) {
    if (turnId == null) return false;
    this.terminalTurnIds.add(turnId);
    if (this.activeTurnId === turnId) {
      this.activeTurnId = null;
      this._resolveIdleWaiters(turnId);
    }
    return true;
  }

  /**
   * Resolve when the active turn (optionally a specific turnId) completes — the
   * blocking turn-completion primitive (P0-7; still tested; await uses a private listener instead). Guards against miss-the-edge: if the
   * turn already completed (activeTurnId null) or a DIFFERENT turn is active (ours
   * ended), resolve immediately rather than hang. A `timeoutMs` bounds it so an
   * app-server death (TURN_COMPLETED never arrives) can't hang the waiter forever;
   * session close() rejects any pending waiters.
   */
  waitForIdle(turnId = null, { timeoutMs = 0 } = {}) {
    if (this.closed) return Promise.reject(new Error("session is closed"));
    if (this.activeTurnId == null) return Promise.resolve();
    if (turnId != null && this.activeTurnId !== turnId) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { turnId, resolve, reject, timer: null };
      if (timeoutMs > 0) {
        // NOT unref'd: this timeout is actively awaited by a blocking waitForIdle caller
        // and MUST fire (the app-server-death backstop). session.close() clears it.
        waiter.timer = setTimeout(() => {
          this._idleWaiters.delete(waiter);
          reject(new Error(`waitForIdle timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this._idleWaiters.add(waiter);
    });
  }

  _resolveIdleWaiters(completedTurnId) {
    if (this._idleWaiters.size === 0) return;
    for (const w of [...this._idleWaiters]) {
      if (w.turnId == null || completedTurnId == null || w.turnId === completedTurnId) {
        if (w.timer) clearTimeout(w.timer);
        this._idleWaiters.delete(w);
        w.resolve();
      }
    }
  }

  /**
   * Inject a message. Idle -> starts a new turn; running -> steers the active
   * turn. Returns the turnId. Callers should treat delivery as at-least-once
   * (the bus claim happens after this resolves) and tolerate duplicate injects.
   */
  async inject(text, turnOverrides = {}) {
    if (!this.threadId) {
      throw new Error("CodexSession.inject called before start().");
    }
    if (this.isRunning) {
      try {
        const res = await this.client.request(
          METHOD.TURN_STEER,
          turnSteerParams({ threadId: this.threadId, expectedTurnId: this.activeTurnId, input: text })
        );
        // steer keeps the same running turn; app-server echoes { turnId } or { turn:{id} }
        this.activeTurnId = res.turnId ?? res.turn?.id ?? this.activeTurnId;
        return this.activeTurnId;
      } catch (error) {
        if (isNonSteerableError(error)) {
          // The active turn is a compact/review turn (the app-server started it,
          // e.g. auto-compaction) — it cannot be steered. DEFER: signal the
          // relationship NOT to ack, so the bus redelivers this message once the
          // thread is idle again (native at-least-once, no in-memory queue that a
          // crash could lose). Do NOT throw — a throw would look like a real
          // failure and could no-ack hot-loop with a misleading error.
          this.logger?.info?.("inject hit non-steerable turn; deferring to bus redelivery", {
            threadId: this.threadId
          });
          return INJECT_DEFERRED;
        }
        throw error; // genuine steer failure (e.g. expectedTurnId mismatch) — unchanged behavior
      }
    }
    const res = await this.client.request(
      METHOD.TURN_START,
      turnStartParams({ threadId: this.threadId, input: text, ...turnOverrides })
    );
    // turn/started notification also sets activeTurnId; set eagerly from the
    // response too. Real app-server returns { turn:{ id } }, not { turnId }.
    this.activeTurnId = res.turnId ?? res.turn?.id ?? this.activeTurnId;
    return this.activeTurnId;
  }

  async interrupt() {
    if (!this.threadId || !this.activeTurnId) return;
    const turnId = this.activeTurnId;
    try {
      await this.client.request(METHOD.TURN_INTERRUPT, turnInterruptParams({ threadId: this.threadId, turnId }));
      // Success only: the turn is terminated -> mirror the TURN_COMPLETED path so a
      // generalized await (which keys activeTurnId) observes idle and blocking
      // waitForIdle waiters wake. A later turn/completed(aborted) wire event is then a
      // no-op for activeTurnId (its turnId no longer matches the now-null activeTurnId).
      // NOT in `finally`: a FAILED interrupt leaves the turn genuinely in flight, so
      // activeTurnId must stay set for the watchdog to retry (W8). Also compare-and-clear:
      // a delayed success for turn N must never erase a continuation turn N+1 that started while
      // the old RPC was in flight. The old turn's waiters were already resolved by its terminal.
      if (this.activeTurnId === turnId) {
        this.markTurnTerminal(turnId);
        // Successful interrupt is an accepted terminal state transition owned by the session,
        // just like an accepted wire TURN_COMPLETED. Emit it here so state-change consumers wake
        // immediately without inventing a manager-side lifecycle authority.
        this._emit({ kind: EVENT.TURN_INTERRUPTED, turnId, status: "interrupted" });
      } else if (this.activeTurnId == null) {
        // The normal terminal may have won while the RPC was in flight. Preserve that terminal
        // ownership so a delayed TURN_STARTED cannot resurrect it from idle.
        this.markTurnTerminal(turnId);
      }
    } finally {
      // Gates carry their owning turn. A stale response for turn N may arrive after turn N+1 has
      // opened gates; reject only N's gates, never the continuation turn's approvals.
      this._rejectGatesForTurn(turnId, "turn interrupted");
    }
  }

  /**
   * Name the thread on the app-server (best-effort). The broker uses the bound
   * parent's alias so `codex resume` / other clients see who owns the thread. A
   * failure is logged and swallowed — naming must never break the thread.
   */
  async setName(name) {
    if (!this.threadId || !name) return false;
    try {
      await this.client.request(METHOD.THREAD_NAME_SET, threadNameSetParams({ threadId: this.threadId, name }));
      return true;
    } catch (error) {
      this.logger?.warn?.("thread/name/set failed (ignored)", { threadId: this.threadId, error: String(error) });
      return false;
    }
  }

  /**
   * Trigger context compaction (best-effort). Compaction runs as its own turn,
   * so it can only start when the thread is idle — if a turn is running, mark it
   * pending and let onNotification fire it when the turn completes. The app-server
   * also auto-compacts on its own; this is the manual / opt-in-threshold path.
   * Returns true if a compact was issued now, false if deferred or failed.
   */
  async compact() {
    if (!this.threadId) return false;
    if (this.isRunning) {
      this.compactPending = true; // fulfilled on the next TURN_COMPLETED (idle)
      return false;
    }
    return this._doCompact();
  }

  async _doCompact() {
    this.compactPending = false;
    try {
      await this.client.request(METHOD.THREAD_COMPACT, threadCompactParams({ threadId: this.threadId }));
      return true;
    } catch (error) {
      this.logger?.warn?.("thread/compact/start failed (ignored)", { threadId: this.threadId, error: String(error) });
      return false;
    }
  }

  /**
   * Answer a held server-request gate. `result` must be a valid response
   * payload for the gate's method (build via protocol.mjs builders). Passing
   * null/undefined applies the safe default for that method.
   */
  resolveGate(gateId, result) {
    const gate = this.gates.get(gateId);
    if (!gate) return false;
    this._closeGate(gateId, "resolved");
    const payload = result ?? safeDefaultResponse(gate.method);
    gate.resolve(payload);
    return true;
  }

  // ---- fed by the CodexConnection (public: the pool routes here) ------------

  onNotification(message) {
    const event = normalizeNotification(message);
    if (!event) return;
    let accepted = true;
    if (event.kind === EVENT.TURN_STARTED) {
      // Sole lifecycle acceptance source. Terminal ids never resurrect, and an active different
      // owner rejects stale starts. Only accepted transitions are emitted to handle/listeners.
      accepted = event.turnId != null && !this.isTurnTerminal(event.turnId) && (this.activeTurnId == null || this.activeTurnId === event.turnId);
      if (accepted) this.activeTurnId = event.turnId;
    } else if (event.kind === EVENT.TURN_COMPLETED) {
      accepted = event.turnId == null || event.turnId === this.activeTurnId;
      if (accepted) {
        this.activeTurnId = null;
        this.markTurnTerminal(event.turnId);
        // Wake any waitForIdle waiter blocking on this turn's completion (P0-7).
        this._resolveIdleWaiters(event.turnId);
        // A compact requested mid-turn can now run (thread is idle). Fire it
        // fire-and-forget — it only issues thread/compact/start, it does NOT
        // replay injects (deferred injects live on the bus, redelivered by poll).
        if (this.compactPending && !this.closed) {
          void this._doCompact();
        }
      }
    } else if (event.kind === EVENT.THREAD_READY && event.threadId) {
      this.threadId = this.threadId ?? event.threadId;
    } else if (event.kind === EVENT.TOKEN_USAGE) {
      this.tokenUsage = { total: event.total, contextWindow: event.contextWindow };
      this._maybeAutoCompact(event);
    }
    if (accepted) this._emit(event);
  }

  /**
   * Opt-in threshold compaction (default OFF). When enabled and the last token
   * usage crosses compactRatio of the model context window, request a compact
   * (which self-defers if a turn is running). The app-server auto-compacts on its
   * own by default, so this is an operator override, not the primary mechanism.
   */
  _maybeAutoCompact(event) {
    if (!this.autoCompact) return;
    const { total, contextWindow } = event;
    if (contextWindow == null || total == null || contextWindow <= 0) return;
    if (total / contextWindow >= this.compactRatio) {
      this.logger?.info?.("token pressure crossed compactRatio; requesting compaction", {
        threadId: this.threadId,
        total,
        contextWindow,
        ratio: this.compactRatio
      });
      void this.compact();
    }
  }

  /**
   * A server-request arrives with a JSON-RPC id. We surface it as a neutral
   * requires-action event and return a Promise that stays pending until the
   * relationship calls resolveGate() — or a timeout fires the safe default.
   * The CodexConnection MUST return this promise to the transport so the reply
   * is sent when the gate resolves.
   */
  onServerRequest(message) {
    const descriptor = classifyServerRequest(message);
    const gateId = descriptor.gateId;
    return new Promise((resolve) => {
      const turnId = this.activeTurnId;
      const timer = setTimeout(() => {
        if (!this.gates.has(gateId)) return;
        this._closeGate(gateId, "timeout");
        this.logger?.warn?.("gate timed out; applying safe default", { gateId, turnId, method: descriptor.method });
        resolve(safeDefaultResponse(descriptor.method));
      }, this.gateTimeoutMs);
      timer.unref?.();
      this.gates.set(gateId, { method: descriptor.method, resolve, timer, turnId });
      // strip the internal method before handing upward — relationship sees
      // only the neutral descriptor. Preserve owner turn id as part of the gate contract.
      const { method, ...neutral } = descriptor;
      this._emit({ ...neutral, turnId });
    });
  }

  _closeGate(gateId, reason) {
    const gate = this.gates.get(gateId);
    if (!gate) return false;
    if (gate.timer) clearTimeout(gate.timer);
    this.gates.delete(gateId);
    this._emit({ kind: EVENT.GATE_CLOSED, gateId, turnId: gate.turnId, reason });
    return true;
  }

  /**
   * Pin a held gate: cancel its self-default timer so it NEVER auto-resolves to the safe
   * default — the MCP face surfaces it to Claude/user for an explicit ll_answer instead
   * (gate-yield, spec §2.4). Idempotent; leaves the gate held (resolveGate still answers it).
   */
  pinGate(gateId) {
    const gate = this.gates.get(gateId);
    if (gate?.timer) {
      clearTimeout(gate.timer);
      gate.timer = null;
    }
  }

  _rejectGatesForTurn(turnId, reason) {
    for (const [gateId, gate] of [...this.gates]) {
      if (gate.turnId !== turnId) continue;
      this._closeGate(gateId, reason);
      this.logger?.warn?.("rejecting held gate", { gateId, turnId, reason });
      gate.resolve(safeDefaultResponse(gate.method));
    }
  }

  _rejectAllGates(reason) {
    for (const [gateId, gate] of [...this.gates]) {
      this._closeGate(gateId, reason);
      this.logger?.warn?.("rejecting held gate", { gateId, turnId: gate.turnId, reason });
      gate.resolve(safeDefaultResponse(gate.method));
    }
  }

  /**
   * Tear down this session's own state (reject held gates). Does NOT close the
   * shared transport client — the CodexConnection owns the client lifecycle.
   * A caller wanting to end the underlying thread should also ask the
   * connection to closeThread(threadId).
   */
  close() {
    if (this.closed) return;
    this.closed = true;
    this._rejectAllGates("session closing");
    // Reject any waitForIdle waiters — the thread is going away (P0-7).
    for (const w of this._idleWaiters) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(new Error("session closed before the turn completed"));
    }
    this._idleWaiters.clear();
  }
}
