// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/manager.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * McpCodexManager — the MCP face's per-session handle manager.
 *
 * Owns the ONE lazily-spawned CodexConnection (the shared `codex app-server`
 * child) for a session, and a map of handleId -> McpCodexHandle (one task-scoped
 * thread each). This is the object the 9 codex_* tools sit on. See
 * docs/plans/2026-07-04-codex-mcp-face-plan.md §2/§3.
 *
 * Lifetimes (spec §5): the MCP host process = session; the app-server child =
 * shared plumbing (lazy on first codex_start, survives codex_stop, reaped only at
 * teardown); a handle's thread = task-scoped (codex_start -> codex_stop).
 *
 * Death handling (plan §1 #4, review HIGH): the transport does NOT reject
 * post-death requests (handleExit is one-shot and never sets `closed`), so a new
 * RPC after death would HANG. We therefore set `connectionDead` synchronously off
 * the client's exitPromise and guard every RPC-issuing tool at the boundary —
 * never relying on transport rejection.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { CodexConnection } from "../codex/connection.mjs";
import { connectCodex } from "../codex/transport.mjs";
import { EVENT } from "../codex/events.mjs";
import { INJECT_DEFERRED } from "../codex/session.mjs";
import { McpCodexHandle } from "./handle.mjs";

// Capacity knobs, env-configurable so the plugin can expose them as userConfig
// (review P4). Defaults are unchanged. Mirror MA's generous gate window so the
// model's poll->answer cadence wins the race against codex's built-in self-decline.
function envPosInt(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}
const DEFAULT_GATE_TIMEOUT_MS = envPosInt("CODEX_GATE_TIMEOUT_MS", 30 * 60_000);
const DEFAULT_MAX_HANDLES = envPosInt("CODEX_MAX_HANDLES", 8);
// Watchdog knobs (review P3/P6). STALE_HANDLE_MS: idle-since-last-interaction past
// which an unattended handle's turn/gate is reaped (kept <= gate timeout so it fires
// before the gate self-defaults). TURN_STALLED_MS: turn runtime past which a still-
// running turn is flagged (interrupt if also unattended, else notice-only).
// WATCHDOG_INTERVAL_MS: scan cadence. Plugin exposes STALE/TURN via userConfig;
// interval + auth TTL stay internal (no config bloat, review P4).
const DEFAULT_STALE_HANDLE_MS = envPosInt("CODEX_STALE_HANDLE_MS", 15 * 60_000);
const DEFAULT_TURN_STALLED_MS = envPosInt("CODEX_TURN_STALLED_MS", 10 * 60_000);
const DEFAULT_WATCHDOG_INTERVAL_MS = envPosInt("CODEX_WATCHDOG_INTERVAL_MS", 60_000);
// idle-GC (review P3, S0-6). IDLE_STALE_MS: an idle (no turn, no gate) detached handle
// un-touched past this is surfaced with a `[stale] idle` notice — and, only if
// IDLE_REAP is on AND the handle is not keepAlive, auto-stopped to free a maxHandles
// slot. Default is notice-only (reap off): an idle handle doesn't bill and the
// app-server survives anyway, so auto-stopping a caller's kept handle is a bad trade.
const DEFAULT_IDLE_STALE_MS = envPosInt("CODEX_IDLE_STALE_MS", 60 * 60_000);
const DEFAULT_IDLE_REAP = /^(1|true|yes|on)$/i.test(String(process.env.CODEX_IDLE_REAP ?? ""));
// codex_delegate wall-clock upper bound: a blocking delegate awaits waitForIdle with
// THIS timeout (never 0/unbounded — an app-server death doesn't propagate through the
// session, so the timeout is the death backstop). Caller may override per call.
const DEFAULT_DELEGATE_TIMEOUT_MS = envPosInt("CODEX_DELEGATE_TIMEOUT_MS", 10 * 60_000);

/**
 * Build the default auth precheck — the ratified bin.mjs precedent, hardened with:
 *   - a short SUCCESS-only TTL cache (review P6): skip the spawnSync on a reconnect
 *     within the window (a dead-connection reset re-runs _ensureConnection). Only
 *     success is cached; a failure is never cached, so `codex login` then retry works.
 *   - an explicit codex-not-on-PATH error (review P6, corrected): spawnSync returns
 *     res.error.code === "ENOENT" with res.status null(node)/undefined(bun) when the
 *     codex binary is absent — the old `res.status !== 0` mis-reported that as "not
 *     authenticated". Distinguish it so the operator fixes PATH, not login.
 * `spawn`/`now`/`ttlMs` are injectable for $0 testing.
 */
export function makeAuthCheck({ spawn = spawnSync, now = () => Date.now(), ttlMs = envPosInt("CODEX_AUTH_TTL_MS", 60_000) } = {}) {
  let okUntil = 0;
  return function authCheck() {
    if (now() < okUntil) return; // cached success within TTL — skip the spawn
    const res = spawn("codex", ["login", "status"], { encoding: "utf8" });
    if (res.error?.code === "ENOENT") {
      throw new Error("codex CLI not found on PATH — install codex (or fix PATH) first.");
    }
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    if (res.status !== 0 || /not logged in|no credentials/i.test(out)) {
      throw new Error(`codex is not authenticated — run \`codex login\` first.${out.trim() ? `\n${out.trim()}` : ""}`);
    }
    okUntil = now() + ttlMs; // cache success only
  };
}

/**
 * Default auth precheck — a CLI check independent of the app-server initialize
 * handshake; catches unauth loudly BEFORE spawning (no billed turn). Runs against
 * the ambient CODEX_HOME (project convention: not reset per session — plan §1b),
 * the same home the child will use.
 */
const defaultAuthCheck = makeAuthCheck();

export class McpCodexManager {
  /**
   * @param {object} [opts]  { cwd, logger, connectFn, authCheck, gateTimeoutMs, maxHandles, stalePollMs, turnStalledMs, watchdogIntervalMs }
   *   connectFn/authCheck are injectable for $0 testing.
   */
  constructor({ cwd, logger, connectFn = connectCodex, authCheck = defaultAuthCheck, gateTimeoutMs = DEFAULT_GATE_TIMEOUT_MS, maxHandles = DEFAULT_MAX_HANDLES, stalePollMs = DEFAULT_STALE_HANDLE_MS, turnStalledMs = DEFAULT_TURN_STALLED_MS, watchdogIntervalMs = DEFAULT_WATCHDOG_INTERVAL_MS, idleStaleMs = DEFAULT_IDLE_STALE_MS, reapIdle = DEFAULT_IDLE_REAP } = {}) {
    this.cwd = cwd ?? process.cwd();
    this.logger = logger ?? null;
    this.connectFn = connectFn;
    this.authCheck = authCheck;
    this.gateTimeoutMs = gateTimeoutMs;
    this.maxHandles = maxHandles;
    this.stalePollMs = stalePollMs;
    this.turnStalledMs = turnStalledMs;
    this.watchdogIntervalMs = watchdogIntervalMs;
    this.idleStaleMs = idleStaleMs;
    this.reapIdle = reapIdle;

    this.connection = null;
    this.connectionDead = false;
    this.watchdog = null; // setInterval handle (review P3/P6); (re)started per connection
    /** handleId -> McpCodexHandle */
    this.handles = new Map();
    this.handleSeq = 0;
  }

  async _ensureConnection(cwd) {
    // A dead connection means "respawn on next codex_start": tear down + reset.
    if (this.connectionDead) await this._resetDead();
    if (this.connection) return this.connection;
    this.authCheck(); // fail loud BEFORE spawning
    // detached: the MCP face spawns one app-server per session and owns its whole
    // teardown, so put it in its own process group — connection.close() then reaps
    // the group (incl. grandchildren) via kill(-pid) (review P1).
    const client = await this.connectFn(cwd ?? this.cwd, { detached: true });
    this.connection = new CodexConnection(client, { logger: this.logger, sessionDefaults: { gateTimeoutMs: this.gateTimeoutMs } });
    // Death detection: a synchronous flag off the client's exit. Do NOT rely on
    // transport rejection for post-death calls (it never comes — plan §1 #4).
    client.exitPromise?.then(() => {
      this.connectionDead = true;
      this.logger?.warn?.("codex app-server exited; marking connection dead");
    });
    // Record a pidfile so a SessionStart sweep can reap this app-server if the MCP
    // host is SIGKILL'd (uncatchable — _exit-on-disconnect can't run then; review P2).
    // No-op unless CLAUDE_PLUGIN_DATA + a session id are set (i.e. the plugin runtime).
    this._writePidfile();
    // Start the stale-handle watchdog for this connection (review P3/P6). Placed in
    // the new-connection branch (past the `if (this.connection) return` early-out)
    // and idempotent via `??=`, so reconnect after a death restarts a fresh interval.
    this._startWatchdog();
    return this.connection;
  }

  // ---- watchdog (review P3/P6) ----------------------------------------------

  /** Scan all handles once; delegate the per-handle stale/stalled policy to each. */
  _watchdogTick(now = Date.now()) {
    // A dead connection means every interrupt RPC would hang (post-death, plan §1 #4);
    // skip the whole scan until the next codex_start resets the connection.
    if (this.connectionDead) return;
    const toReap = [];
    for (const [handleId, handle] of this.handles) {
      handle.watchdogTick(now, { stalePollMs: this.stalePollMs, turnStalledMs: this.turnStalledMs, idleStaleMs: this.idleStaleMs });
      // idle-GC (S0-6): opt-in reap of a truly idle detached handle to free a slot —
      // NEVER a keepAlive handle (kept on purpose for re-dispatch / blocking delegate).
      if (this.reapIdle && !handle.keepAlive && handle.isIdleStale(now, this.idleStaleMs)) {
        toReap.push(handleId);
      }
    }
    for (const handleId of toReap) {
      this.stop(handleId).catch((error) => this.logger?.warn?.("idle-reap stop failed", { handleId, error: String(error?.message ?? error) }));
    }
  }

  _startWatchdog() {
    this.watchdog ??= setInterval(() => this._watchdogTick(), this.watchdogIntervalMs);
    this.watchdog.unref?.(); // never keep the process alive just for the watchdog
  }

  _stopWatchdog() {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  /** Per-session pidfile path under CLAUDE_PLUGIN_DATA, or null (dev/broker/MA). */
  _pidfilePath() {
    const data = process.env.CLAUDE_PLUGIN_DATA;
    const sid = process.env.CLAUDE_CODE_SESSION_ID;
    if (!data || !sid) return null;
    return join(data, `app-server-${sid}.pid`);
  }

  _writePidfile() {
    const p = this._pidfilePath();
    if (!p || !this.connection) return;
    try {
      writeFileSync(p, JSON.stringify({ hostPid: process.pid, appServerPid: this.connection.pid }));
    } catch {
      /* best-effort — the sweep is a backstop, not load-bearing */
    }
  }

  _removePidfile() {
    const p = this._pidfilePath();
    if (!p) return;
    try {
      rmSync(p, { force: true });
    } catch {
      /* best-effort */
    }
  }

  async _resetDead() {
    this._stopWatchdog(); // no handles to watch until the next codex_start respawns
    const conn = this.connection;
    this.connection = null;
    this.connectionDead = false;
    this.handles.clear();
    // conn.close() is safe on a dead client (exitPromise already resolved; the
    // transport's close awaits it without hanging).
    if (conn) {
      try { await conn.close(); } catch { /* best-effort — child already gone */ }
    }
  }

  _live(handleId) {
    if (this.connectionDead) throw new Error("codex app-server died; call codex_start to respawn.");
    const handle = this.handles.get(handleId);
    if (!handle) throw new Error(`unknown codex handle: ${handleId}`);
    return handle;
  }

  // ---- the 9 tool operations -------------------------------------------------

  async start(opts = {}) {
    // Client-supplied handle label: a caller may pre-choose the handle id so it is
    // PREDICTABLE — needed for abort recovery (a driver subagent that dies without
    // returning the id) and deterministic re-dispatch of a keep-alive handle. Fail
    // fast on a bad/colliding label BEFORE spawning (no wasted app-server/thread).
    this._validateLabelEarly(opts.label);
    // Build + VALIDATE thread options before spawning (buildThreadOptions throws on
    // a bad merged option set, e.g. permissions+sandbox), so a bad request fails
    // loud without a wasted app-server/thread.
    const threadOptions = buildThreadOptions({ ...opts, cwd: opts.cwd ?? this.cwd });
    const connection = await this._ensureConnection(opts.cwd);
    if (this.handles.size >= this.maxHandles) {
      throw new Error(`too many open codex handles (max ${this.maxHandles}); codex_stop one first.`);
    }
    const session = await connection.openThread({ threadOptions });
    const handleId = this._claimHandleId(opts.label, session, connection);
    this.handles.set(handleId, new McpCodexHandle(session, { handleId, logger: this.logger, keepAlive: opts.keep_alive === true }));
    return { handle: handleId, thread_id: session.threadId };
  }

  /**
   * Resume a persisted codex thread by threadId and attach it as a new handle
   * (durable reattach — spec P1-8). Thin wrapper over the connection's tested
   * resumeThread; a double-attach guard refuses a thread already live here (two
   * clients driving one thread). NOTE: resume restores CONTEXT, not an in-flight
   * turn (an app-server death loses the running turn); the thread must be under the
   * same CODEX_HOME the rollout was written to.
   */
  async resume({ thread_id, label, keep_alive } = {}) {
    if (!thread_id || typeof thread_id !== "string") {
      throw new Error("codex_resume: thread_id is required.");
    }
    this._validateLabelEarly(label);
    // Double-attach guard: not if already attached as a handle here...
    for (const h of this.handles.values()) {
      if (h.threadId === thread_id) {
        throw new Error(`codex_resume: thread ${thread_id} is already attached (handle ${h.handleId}).`);
      }
    }
    const connection = await this._ensureConnection();
    // ...nor if already live on the connection (registered but not in our map).
    if (connection.getSession(thread_id)) {
      throw new Error(`codex_resume: thread ${thread_id} is already live on this connection.`);
    }
    if (this.handles.size >= this.maxHandles) {
      throw new Error(`too many open codex handles (max ${this.maxHandles}); codex_stop one first.`);
    }
    const session = await connection.resumeThread(thread_id);
    const handleId = this._claimHandleId(label, session, connection);
    this.handles.set(handleId, new McpCodexHandle(session, { handleId, logger: this.logger, keepAlive: keep_alive === true }));
    return { handle: handleId, thread_id: session.threadId };
  }

  /** Validate a client-supplied handle label BEFORE spawning (fail fast, no wasted thread). */
  _validateLabelEarly(label) {
    if (label == null) return;
    if (typeof label !== "string" || !label.trim()) {
      throw new Error("handle label must be a non-empty string.");
    }
    // Light footgun guard: label is an id (Map key + interpolated into the receipt),
    // never sent to codex. Reject control chars / newlines / overlong.
    if (label.length > 64 || /[\x00-\x1f\x7f]/.test(label)) {
      throw new Error("handle label must be <=64 chars with no control characters.");
    }
    if (this.handles.has(label)) {
      throw new Error(`handle label "${label}" already in use; codex_stop it first or pick another.`);
    }
  }

  /**
   * Resolve the final handle id (client label or auto-mint) with a defensive re-check:
   * two concurrent same-label opens could both pass the early check across the open/
   * resume await — don't clobber the first; drop this thread and fail loud.
   */
  _claimHandleId(label, session, connection) {
    const handleId = label ?? this._mintHandleId();
    if (this.handles.has(handleId)) {
      try { connection.closeThread(session.threadId); } catch { /* best-effort */ }
      throw new Error(`handle label "${handleId}" already in use; codex_stop it first or pick another.`);
    }
    return handleId;
  }

  /** Auto-mint a unique server handle id, skipping any id already taken (incl. by a client label). */
  _mintHandleId() {
    let id;
    do { id = `codex_${++this.handleSeq}`; } while (this.handles.has(id));
    return id;
  }

  async send(handleId, text) {
    const handle = this._live(handleId);
    try {
      return await handle.send(text);
    } catch (error) {
      // A genuine steer failure (e.g. expectedTurnId mismatch when the turn
      // completed between poll and steer) — surface loudly, NOT as "retry".
      return { status: "error", detail: String(error?.message ?? error) };
    }
  }

  poll(handleId) {
    // poll issues no RPC (reads the buffer), so it is safe post-death and lets
    // the model drain final output; annotate when the connection is dead.
    const handle = this.handles.get(handleId);
    if (!handle) throw new Error(`unknown codex handle: ${handleId}`);
    const events = handle.poll();
    if (this.connectionDead) {
      events.push({ kind: "connection-dead", detail: "codex app-server died; call codex_start to respawn." });
    }
    return events;
  }

  answer(handleId, gateId, decision, input) {
    const handle = this._live(handleId);
    return handle.answer(gateId, decision, input); // resolveGate is local (no RPC)
  }

  /** Enumerate open handles (observability + driver-abort orphan recovery). No RPC. */
  list(now = Date.now()) {
    return [...this.handles.values()].map((h) => h.describe(now));
  }

  /**
   * codex_delegate — the server-side BLOCKING delegation face (spec P1-5). Opens a
   * keepAlive handle (so the watchdog won't interrupt its own blocking turn), sends
   * the prompt, auto-declines any requires-action gate to its safe default (this
   * face is PRE-AUTHORIZED / non-interactive — pass approval_policy=never + a tight
   * sandbox/permissions for autonomy), blocks on turn completion (bounded by
   * timeoutMs — the app-server-death backstop), then returns codex's assistant
   * output and stops the handle (one-shot). NO LLM distillation (that's the
   * codex-driver subagent's job) — this returns codex's raw final message(s) while
   * keeping the intermediate delta/reasoning/gate noise out of the caller's context.
   */
  async delegate(opts = {}) {
    const { prompt, timeout_ms, ...startOpts } = opts;
    if (!prompt || typeof prompt !== "string") {
      throw new Error("codex_delegate: prompt is required.");
    }
    const timeoutMs = Number.isFinite(timeout_ms) && timeout_ms > 0 ? Math.floor(timeout_ms) : DEFAULT_DELEGATE_TIMEOUT_MS;
    // keepAlive: the blocking wait doesn't _touch, so exempt the handle from the
    // watchdog (else tier-2 would interrupt the delegate's own long turn).
    const { handle: handleId } = await this.start({ ...startOpts, keep_alive: true });
    const handle = this.handles.get(handleId);
    const session = handle.session;
    const threadId = session.threadId;
    const messages = [];
    const errors = [];
    let tokens = null;
    let gatesDeclined = 0;
    const unsub = session.onEvent((e) => {
      if (e.kind === EVENT.MESSAGE) messages.push(e.text);
      else if (e.kind === EVENT.REQUIRES_ACTION) {
        // pre-authorized: decline the gate to its safe default AND clear the handle's
        // gate map (via rejectOpenGates), so no ghost gate lingers to trip the
        // watchdog's tier-1 (gate is NOT keepAlive-exempt — a stale ghost gate could
        // interrupt this delegate's own long turn).
        gatesDeclined += handle.gates.size;
        handle.rejectOpenGates();
      }
      else if (e.kind === EVENT.ERROR) errors.push(e.message); // never swallow — surface in the result
      else if (e.kind === EVENT.TOKEN_USAGE) tokens = { total: e.total ?? null, context_window: e.contextWindow ?? null };
    });
    let status = "completed";
    try {
      const turnId = await session.inject(prompt);
      if (turnId === INJECT_DEFERRED) {
        status = "deferred"; // codex was on a non-steerable turn (should not happen on a fresh thread)
      } else {
        await session.waitForIdle(turnId, { timeoutMs });
      }
    } catch (error) {
      status = /timed out/.test(String(error?.message ?? "")) ? "timeout" : "error";
      this.logger?.warn?.("codex_delegate wait failed", { handleId, error: String(error?.message ?? error) });
    } finally {
      unsub();
      await this.stop(handleId); // one-shot: always stop (interrupts a still-running turn on timeout)
    }
    if (errors.length && status === "completed") status = "completed-with-errors";
    return { text: messages.join("\n").trim(), thread_id: threadId, status, tokens, gates_declined: gatesDeclined, errors };
  }

  async interrupt(handleId) {
    const handle = this._live(handleId);
    return handle.interrupt();
  }

  async stop(handleId) {
    const handle = this.handles.get(handleId);
    if (!handle) return { ok: false, reason: "unknown-handle" };
    this.handles.delete(handleId);
    const threadId = handle.threadId;
    // Skip the interrupt RPC when dead (it would hang); local cleanup only.
    await handle.stop({ interrupt: !this.connectionDead });
    if (this.connection && !this.connectionDead) {
      // Task-scoped teardown: closeThread is a LOCAL detach; the app-server child
      // SURVIVES for other/future handles (criterion #6).
      try { this.connection.closeThread(threadId); } catch { /* best-effort */ }
    }
    return { ok: true };
  }

  /** Session end / MCP disconnect: reap the app-server child (criterion #5). */
  async teardown() {
    this._stopWatchdog();
    this._removePidfile();
    for (const handle of this.handles.values()) handle.unsubscribe?.();
    this.handles.clear();
    const conn = this.connection;
    this.connection = null;
    if (conn) {
      try { await conn.close(); } catch { /* best-effort */ }
    }
  }
}

// Internal/test-only thread/start fields the passthrough escape hatch must NOT
// forward (hygiene, not a security boundary — see buildThreadOptions).
const THREAD_OPTIONS_DENYLIST = new Set(["experimentalRawEvents", "mockExperimentalField"]);
const VALID_PERSONALITIES = new Set(["none", "friendly", "pragmatic"]);

/**
 * Map neutral codex_start params into thread/start options (session.mjs sends this
 * as the thread/start params). Two tiers, richest-context-flow:
 *   - `thread_options`: a passthrough escape hatch for long-tail native fields
 *     (runtimeWorkspaceRoots / environments / dynamicTools / approvalsReviewer …),
 *     minus a denylist of internal/test-only fields. NOT a security boundary — it
 *     can carry any field, so validation runs on the MERGED result below.
 *   - first-class snake_case params -> camelCase wire fields, override passthrough.
 * `sandbox` is the THREAD-level `SandboxMode` string enum (read-only/workspace-write/
 * danger-full-access) — NOT the turn-level `sandboxPolicy` object (the old code sent
 * `sandboxPolicy` here, which thread/start ignores → sandbox was a silent no-op).
 */
function buildThreadOptions(params = {}) {
  const { cwd, model, model_provider, service_tier, sandbox, approval_policy, base_instructions, developer_instructions, personality, permissions, config, thread_options } = params;
  const o = {};
  if (thread_options && typeof thread_options === "object") {
    for (const [k, v] of Object.entries(thread_options)) {
      if (THREAD_OPTIONS_DENYLIST.has(k)) continue;
      o[k] = v;
    }
  }
  if (cwd != null) o.cwd = cwd;
  if (model != null) o.model = model;
  if (model_provider != null) o.modelProvider = model_provider;
  if (service_tier != null) o.serviceTier = service_tier;
  if (sandbox != null) o.sandbox = sandbox;
  if (approval_policy != null) o.approvalPolicy = approval_policy;
  if (base_instructions != null) o.baseInstructions = base_instructions;
  if (developer_instructions != null) o.developerInstructions = developer_instructions;
  if (personality != null) o.personality = personality;
  if (permissions != null) o.permissions = permissions;
  if (config != null) o.config = config;
  validateThreadOptions(o);
  return o;
}

/** Validate the MERGED thread options (so thread_options can't smuggle past these). */
function validateThreadOptions(o) {
  // permissions (named profile) cannot be combined with sandbox (ThreadStartParams).
  if (o.permissions != null && o.sandbox != null) {
    throw new Error("codex_start: permissions and sandbox are mutually exclusive — pick one.");
  }
  if (o.personality != null && !VALID_PERSONALITIES.has(o.personality)) {
    throw new Error(`codex_start: personality must be one of none|friendly|pragmatic (got ${JSON.stringify(o.personality)}).`);
  }
  if (o.runtimeWorkspaceRoots != null) {
    if (!Array.isArray(o.runtimeWorkspaceRoots) || o.runtimeWorkspaceRoots.some((p) => typeof p !== "string" || !p.startsWith("/"))) {
      throw new Error("codex_start: runtimeWorkspaceRoots must be an array of absolute paths.");
    }
  }
}

