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
  safeDefaultResponse
} from "./protocol.mjs";
import {
  EVENT,
  normalizeNotification,
  classifyServerRequest
} from "./events.mjs";

const DEFAULT_GATE_TIMEOUT_MS = 120_000;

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
    this.closed = false;

    /** gateId -> { method, resolve, timer } */
    this.gates = new Map();
    /** subscribers of neutral events */
    this.listeners = new Set();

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
      const res = await this.client.request(
        METHOD.TURN_STEER,
        turnSteerParams({ threadId: this.threadId, expectedTurnId: this.activeTurnId, input: text })
      );
      // steer keeps the same running turn; app-server echoes { turnId } or { turn:{id} }
      this.activeTurnId = res.turnId ?? res.turn?.id ?? this.activeTurnId;
      return this.activeTurnId;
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
    } finally {
      this._rejectAllGates("turn interrupted");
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
   * Answer a held server-request gate. `result` must be a valid response
   * payload for the gate's method (build via protocol.mjs builders). Passing
   * null/undefined applies the safe default for that method.
   */
  resolveGate(gateId, result) {
    const gate = this.gates.get(gateId);
    if (!gate) return false;
    this._clearGate(gateId);
    const payload = result ?? safeDefaultResponse(gate.method);
    gate.resolve(payload);
    return true;
  }

  // ---- fed by the CodexConnection (public: the pool routes here) ------------

  onNotification(message) {
    const event = normalizeNotification(message);
    if (!event) return;
    if (event.kind === EVENT.TURN_STARTED && event.turnId) {
      this.activeTurnId = event.turnId;
    } else if (event.kind === EVENT.TURN_COMPLETED) {
      if (!event.turnId || event.turnId === this.activeTurnId) {
        this.activeTurnId = null;
      }
    } else if (event.kind === EVENT.THREAD_READY && event.threadId) {
      this.threadId = this.threadId ?? event.threadId;
    }
    this._emit(event);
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
      const timer = setTimeout(() => {
        if (!this.gates.has(gateId)) return;
        this._clearGate(gateId);
        this.logger?.warn?.("gate timed out; applying safe default", { gateId, method: descriptor.method });
        resolve(safeDefaultResponse(descriptor.method));
      }, this.gateTimeoutMs);
      timer.unref?.();
      this.gates.set(gateId, { method: descriptor.method, resolve, timer });
      // strip the internal method before handing upward — relationship sees
      // only the neutral descriptor.
      const { method, ...neutral } = descriptor;
      this._emit(neutral);
    });
  }

  _clearGate(gateId) {
    const gate = this.gates.get(gateId);
    if (gate?.timer) clearTimeout(gate.timer);
    this.gates.delete(gateId);
  }

  _rejectAllGates(reason) {
    for (const [gateId, gate] of this.gates) {
      if (gate.timer) clearTimeout(gate.timer);
      this.logger?.warn?.("rejecting held gate", { gateId, reason });
      gate.resolve(safeDefaultResponse(gate.method));
    }
    this.gates.clear();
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
  }
}
