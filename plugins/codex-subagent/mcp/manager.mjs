// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/manager.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * McpCodexManager — the MCP face's per-session handle manager.
 *
 * Owns the ONE lazily-spawned CodexConnection (the shared `codex app-server`
 * child) for a session, and a map of handleId -> McpCodexHandle (one task-scoped
 * thread each). This backs 17 tools: 11 ll_* primitives + 6 high-level compositions. See
 * docs/plans/2026-07-04-codex-mcp-face-plan.md §2/§3.
 *
 * Lifetimes (spec §5): the MCP host process = session; the app-server child =
 * shared plumbing (lazy on first ll_open, survives ll_stop, reaped only at
 * teardown); a handle's thread = task-scoped (ll_open -> ll_stop).
 *
 * Death handling (plan §1 #4, review HIGH): the transport does NOT reject
 * post-death requests (handleExit is one-shot and never sets `closed`), so a new
 * RPC after death would HANG. We therefore set `connectionDead` synchronously off
 * the client's exitPromise and guard every RPC-issuing tool at the boundary —
 * never relying on transport rejection.
 */
import { writeFileSync, rmSync, readFileSync, renameSync, readdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { CodexConnection } from "../codex/connection.mjs";
import { connectCodex } from "../codex/transport.mjs";
import { EVENT } from "../codex/events.mjs";
import { McpCodexHandle } from "./handle.mjs";
import { formatPresentationBody, formatPresentationCompletion, formatPresentationEvent, formatPresentationNudge } from "./presentation.mjs";

// Capacity knobs, env-configurable so the plugin can expose them as userConfig
// (review P4). Exported so a $0 contract can assert the `${user_config.X}` empty-string trap is
// handled: an unset userConfig expands to "" in .mcp.json env, and this MUST fall back
// to the default (never coerce "" -> 0 / false), else wiring the knob would silently
// flip the safe default. See qa-unlock-contract's env-default checks.
export function envPosInt(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}
// Boolean env parse (P-D). Same truthy vocabulary as the idle-reap flag; a default is
// returned when the var is unset/blank so an absent flag keeps the safe default.
export function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(raw));
}
// Session safe-default timeout for orphaned/unmanaged gates. The manager's synchronous
// session-before-RPC resume seam pins normal replay gates immediately; this 30-minute
// backstop remains for direct connection users, hook misuse, and future attach regressions.
const DEFAULT_GATE_TIMEOUT_MS = envPosInt("CODEX_GATE_TIMEOUT_MS", 30 * 60_000);
const DEFAULT_MAX_HANDLES = envPosInt("CODEX_MAX_HANDLES", 1024);
// Watchdog knobs (review P3/P6). STALE_HANDLE_MS: idle-since-last-interaction past
// which a non-pinned unattended turn is considered stale. TURN_STALLED_MS: turn runtime
// past which a still-running turn is flagged (interrupt if also unattended, else notice-only).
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
// spawn background turn wall-clock upper bound / app-server-death backstop: the death
// THIS timeout (never 0/unbounded — an app-server death doesn't propagate through the
// session, so the timeout is the death backstop). Caller may override per call.
const DEFAULT_DELEGATE_TIMEOUT_MS = envPosInt("CODEX_DELEGATE_TIMEOUT_MS", 10 * 60_000);
// Durable label->thread registry age-cap (P-C). A cross-sid scan skips entries
// older than this (a dead session's rollout eventually goes stale on disk; don't
// let an ancient label silently re-attach or perpetually stir ambiguity). Wide by
// default (a durable resume across days is the whole point); env-configurable.
const DEFAULT_REGISTRY_AGE_CAP_MS = envPosInt("CODEX_REGISTRY_AGE_CAP_MS", 7 * 24 * 60 * 60_000);
// Server push carrying the codex BODY, not just a wake-nudge (P1). Default ON: like a
// nudge it no-ops whenever the notify seam is unset or the CC channel isn't enabled, and
// it is per-handle opt-in (only inline direct-drive benefits). PUSH_BODY_MAX bounds the
// pushed body length (a longer body is truncated with a ll_poll hint). Content eligibility
// is category-driven by each handle's runtime receive policy.
const DEFAULT_PUSH_BODY = envBool("CODEX_PUSH_BODY", true);
const DEFAULT_PUSH_BODY_MAX = envPosInt("CODEX_PUSH_BODY_MAX", 2048);

// Default fs seam for the registry — the real node:fs functions it touches. A test
// injects a temp-dir-backed fs (or the real one against a tmpdir) for $0 coverage.
const DEFAULT_REGISTRY_FS = { readFileSync, writeFileSync, renameSync, readdirSync };

const REGISTRY_FILE_RE = /^codex-thread-registry-(.+)\.json$/;

/**
 * ThreadRegistry — the durable label->thread map for ONE session (P-C, per-sid file
 * + in-memory Map authority). Concurrency model (3 rounds of adversarial review):
 *
 *   - This process writes ONLY its own `codex-thread-registry-<sid>.json` (single
 *     writer, NO lock). `sid = CLAUDE_CODE_SESSION_ID`; the file lives beside the
 *     app-server pidfile under CLAUDE_PLUGIN_DATA. Zero cross-process write races.
 *   - The in-memory Map is AUTHORITY. It is loaded from the own-sid file at
 *     construction (missing file = empty Map; bad JSON never crashes) and, on every
 *     mutation, serialized WHOLE and swapped in via temp+rename (writeFileSync(tmp)
 *     + renameSync(tmp,final)) — single-threaded JS has no RMW interleave, and a
 *     concurrent reader sees the old or new COMPLETE file, never a torn one.
 *   - Reads of OTHER sids' files are best-effort snapshots (a cross-sid resume-by-
 *     label scan); this process NEVER writes another sid's file.
 *
 * Deliberately NOT reaped by the app-server pidfile sweep: a dead session's registry
 * is exactly the durable data a cross-session resume needs. Staleness is bounded only
 * by resume-miss prune (own sid), explicit prune, and the cross-sid scan age-cap.
 *
 * DI seam: { dataDir, sid, fs?, now?, logger? } — dataDir/sid default to env, fs to
 * node:fs, now to Date.now, logger to null. Disabled (a no-op) unless BOTH dataDir
 * and sid are present (dev/broker/MA runtimes have no plugin data dir). The logger
 * is an OBSERVABILITY seam only: a best-effort load/flush failure stays best-effort
 * (never throws, never load-bearing for a live handle) but emits a one-line warn so
 * a silently-dropped durable-resume convenience isn't invisible (never-swallow-errors).
 */
export class ThreadRegistry {
  constructor({ dataDir, sid, fs = DEFAULT_REGISTRY_FS, now = () => Date.now(), logger = null } = {}) {
    this.dataDir = dataDir ?? null;
    this.sid = sid ?? null;
    this.fs = fs;
    this.now = now;
    this.logger = logger;
    this.enabled = !!(this.dataDir && this.sid);
    /** label -> { thread_id, session_id, rollout_path, updated_at } */
    this.map = new Map();
    this._load();
  }

  _pathFor(sid) {
    return join(this.dataDir, `codex-thread-registry-${sid}.json`);
  }

  _load() {
    if (!this.enabled) return;
    let raw;
    try {
      raw = this.fs.readFileSync(this._pathFor(this.sid), "utf8");
    } catch {
      return; // missing file = empty Map (best-effort)
    }
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object") {
        for (const [label, entry] of Object.entries(obj)) {
          if (entry && typeof entry === "object" && typeof entry.thread_id === "string") {
            this.map.set(label, entry);
          }
        }
      }
    } catch {
      /* corrupt JSON: start empty rather than crash — the file is a cache, not the source of truth */
      this.logger?.warn?.("thread-registry load failed (corrupt JSON); starting empty", { sid: this.sid });
    }
  }

  /** Serialize the WHOLE Map and swap it in atomically (temp+rename). Best-effort. */
  _flush() {
    if (!this.enabled) return;
    const final = this._pathFor(this.sid);
    const tmp = `${final}.tmp`;
    try {
      this.fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)));
      this.fs.renameSync(tmp, final);
    } catch (error) {
      /* best-effort — a durable-resume convenience, not load-bearing for a live handle */
      this.logger?.warn?.("thread-registry flush failed (best-effort)", { sid: this.sid, error: String(error?.message ?? error) });
    }
  }

  /** Upsert a label -> thread mapping in the OWN sid Map + write-through. */
  upsert(label, { thread_id, session_id = null, rollout_path = null }) {
    if (!this.enabled || !label || !thread_id) return;
    this.map.set(label, { thread_id, session_id, rollout_path, updated_at: this.now() });
    this._flush();
  }

  /** The OWN sid's authoritative entry for a label, or null. */
  get(label) {
    return this.map.get(label) ?? null;
  }

  /** Delete a label from the OWN sid Map + write-through (resume-miss / explicit prune). */
  prune(label) {
    if (!this.enabled) return false;
    if (this.map.delete(label)) {
      this._flush();
      return true;
    }
    return false;
  }

  /** Read a SPECIFIC sid's entry for a label (own sid via the authoritative Map). */
  readSid(sid, label) {
    if (!this.enabled) return null;
    if (sid === this.sid) return this.get(label);
    let raw;
    try {
      raw = this.fs.readFileSync(this._pathFor(sid), "utf8");
    } catch {
      return null;
    }
    try {
      const entry = JSON.parse(raw)?.[label];
      return entry && typeof entry.thread_id === "string" ? entry : null;
    } catch {
      return null;
    }
  }

  /**
   * Scan ALL sibling registry files for a label, skipping entries older than
   * ageCapMs. Returns [{ sid, entry }]. The own sid is served from the
   * authoritative Map (kept in sync with its file by the single-writer invariant).
   */
  scanAll(label, { ageCapMs = DEFAULT_REGISTRY_AGE_CAP_MS } = {}) {
    const hits = [];
    if (!this.enabled) return hits;
    const now = this.now();
    const fresh = (entry) => ageCapMs == null || entry.updated_at == null || now - entry.updated_at <= ageCapMs;
    let files;
    try {
      files = this.fs.readdirSync(this.dataDir);
    } catch {
      return hits;
    }
    for (const f of files) {
      const m = REGISTRY_FILE_RE.exec(f);
      if (!m) continue;
      const sid = m[1];
      const entry = sid === this.sid ? this.get(label) : this._readFileEntry(sid, label);
      if (entry && typeof entry.thread_id === "string" && fresh(entry)) hits.push({ sid, entry });
    }
    return hits;
  }

  _readFileEntry(sid, label) {
    try {
      return JSON.parse(this.fs.readFileSync(this._pathFor(sid), "utf8"))?.[label] ?? null;
    } catch {
      return null;
    }
  }
}

// NO auth precheck by design. Configuring codex (login, CODEX_HOME, model_provider /
// endpoint, API key) is the operator's job, done OUT OF BAND — this plugin never
// probes or gates it. A `codex login status` check would be actively misleading: it
// only reports whether default openai/chatgpt credentials sit in auth.json, which is
// ORTHOGONAL to whether the configured model_provider endpoint actually works. It
// false-FAILS an env_key-only custom provider (no auth.json) and false-PASSES a dead
// endpoint. The authoritative error can only come from codex itself on the first real
// request, which IS bound to the real endpoint; if the request can't go out it simply
// fails then. A spawned-but-wedged app-server is already bounded by the transport's
// initialize timeout (see transport.mjs), so dropping the precheck never hangs boot.
// (This reverses the review-P6 precheck; rationale recorded in ADR-034's dated note.)

export class McpCodexManager {
  /**
   * @param {object} [opts]  { cwd, logger, connectFn, gateTimeoutMs, maxHandles, stalePollMs, turnStalledMs, watchdogIntervalMs }
   *   connectFn is injectable for $0 testing. The durable label->thread
   *   registry seam is { registry | dataDir, sid, registryFs, now, registryAgeCapMs }
   *   (dataDir/sid default to the plugin env; a test injects a temp dir + fake sid).
   */
  constructor({ cwd, logger, connectFn = connectCodex, gateTimeoutMs = DEFAULT_GATE_TIMEOUT_MS, maxHandles = DEFAULT_MAX_HANDLES, stalePollMs = DEFAULT_STALE_HANDLE_MS, turnStalledMs = DEFAULT_TURN_STALLED_MS, watchdogIntervalMs = DEFAULT_WATCHDOG_INTERVAL_MS, idleStaleMs = DEFAULT_IDLE_STALE_MS, reapIdle = DEFAULT_IDLE_REAP, pushBody = DEFAULT_PUSH_BODY, pushBodyMax = DEFAULT_PUSH_BODY_MAX, registry, dataDir, sid, registryFs, now, registryAgeCapMs = DEFAULT_REGISTRY_AGE_CAP_MS } = {}) {
    this.cwd = cwd ?? process.cwd();
    this.logger = logger ?? null;
    this.connectFn = connectFn;
    this.gateTimeoutMs = gateTimeoutMs;
    this.maxHandles = maxHandles;
    this.stalePollMs = stalePollMs;
    this.turnStalledMs = turnStalledMs;
    this.watchdogIntervalMs = watchdogIntervalMs;
    this.idleStaleMs = idleStaleMs;
    this.reapIdle = reapIdle;
    // `notify` is the POST-connect push seam. ll_open/ll_resume always initialize in
    // pull; ll_recv_mode is the sole owner of runtime pull/push state.
    // Body-push defaults. Runtime receive policy may override pushBody; category eligibility is
    // held by the handle's runtime receive policy. Inert until notify is wired.
    this.pushBody = pushBody;
    this.pushBodyMax = pushBodyMax;
    this.notify = null;
    // Durable label->thread registry (P-C). Own-sid file + in-memory authority; a
    // test injects { dataDir, sid } (temp dir + fake sid); prod reads the plugin env.
    this.registryAgeCapMs = registryAgeCapMs;
    this.registry = registry ?? new ThreadRegistry({
      dataDir: dataDir ?? process.env.CLAUDE_PLUGIN_DATA,
      sid: sid ?? process.env.CLAUDE_CODE_SESSION_ID,
      fs: registryFs ?? DEFAULT_REGISTRY_FS,
      now: now ?? (() => Date.now()),
      logger: this.logger
    });

    this.connection = null;
    this.connectionPromise = null;
    this.connectionDead = false;
    // Monotonic lifecycle generation invalidates in-flight connection initialization
    // and provisional resume continuations across reset/teardown boundaries.
    this.lifecycleGeneration = 0;
    this.closing = false;
    this.closed = false;
    this.watchdog = null; // setInterval handle (review P3/P6); (re)started per connection
    /** handleId -> McpCodexHandle */
    this.handles = new Map();
    // Provisional resume reservations are manager-internal and never public handles.
    // Reserve both axes before the first await to serialize concurrent label/thread
    // resumes; a successful attach publishes the same provisional handle atomically.
    /** handleId -> { handleId, threadId, handle, session } */
    this.pendingResumesByHandle = new Map();
    /** threadId -> { handleId, threadId, handle, session } */
    this.pendingResumesByThread = new Map();
    this.handleSeq = 0;
  }

  async _ensureConnection(cwd) {
    if (this.closing || this.closed) throw new Error("codex manager lifecycle is closed; create a new manager before opening or resuming.");
    // A dead connection means "respawn on next ll_open": tear down + reset. The
    // reset owns generation invalidation, so an older initializer cannot publish.
    if (this.connectionDead) await this._resetDead();
    if (this.connection) return this.connection;
    if (this.connectionPromise) return this.connectionPromise;

    const generation = this.lifecycleGeneration;
    let initPromise;
    initPromise = (async () => {
      // No auth precheck — codex config is the operator's out-of-band job; the first
      // real request surfaces any real error (see the note above this class). Spawn
      // directly; a wedged child is bounded by the transport's initialize timeout.
      // detached: the MCP face spawns one app-server per session and owns its whole
      // teardown, so put it in its own process group — connection.close() then reaps
      // the group (incl. grandchildren) via kill(-pid) (review P1).
      const client = await this.connectFn(cwd ?? this.cwd, { detached: true });
      const connection = new CodexConnection(client, { logger: this.logger, sessionDefaults: { gateTimeoutMs: this.gateTimeoutMs } });
      if (this.closing || this.closed || this.lifecycleGeneration !== generation) {
        try { await connection.close(); } catch (error) {
          this.logger?.warn?.("stale connection initialization cleanup failed", { error: String(error?.message ?? error) });
        }
        throw new Error("codex manager lifecycle changed while the connection was initializing.");
      }
      this.connection = connection;
      // Death detection is bound to this exact published generation/connection.
      // A stale client's eventual exit must not mark a replacement dead.
      client.exitPromise?.then(() => {
        if (this.connection !== connection || this.lifecycleGeneration !== generation) return;
        this.connectionDead = true;
        this.logger?.warn?.("codex app-server exited; marking connection dead");
      });
      // Record a pidfile so a SessionStart sweep can reap this app-server if the MCP
      // host is SIGKILL'd (uncatchable — _exit-on-disconnect can't run then; review P2).
      // No-op unless CLAUDE_PLUGIN_DATA + a session id are set (i.e. the plugin runtime).
      this._writePidfile();
      // Start the stale-handle watchdog once for the single published connection.
      this._startWatchdog();
      return connection;
    })();
    this.connectionPromise = initPromise;
    try {
      return await initPromise;
    } finally {
      if (this.connectionPromise === initPromise) this.connectionPromise = null;
    }
  }

  // ---- watchdog (review P3/P6) ----------------------------------------------

  /** Scan all handles once; delegate the per-handle stale/stalled policy to each. */
  _watchdogTick(now = Date.now()) {
    // A dead connection means every interrupt RPC would hang (post-death, plan §1 #4);
    // skip the whole scan until the next ll_open resets the connection.
    if (this.connectionDead) return;
    const toReap = [];
    for (const [handleId, handle] of this.handles) {
      handle.watchdogTick(now, { stalePollMs: this.stalePollMs, turnStalledMs: this.turnStalledMs, idleStaleMs: this.idleStaleMs });
      // after-completion reap (spec §2.5): a spawn handle whose distilled turn completed
      // is reaped once collected / past the grace — INDEPENDENT of the IDLE_REAP option (else the
      // default config never reclaims, leaving only the 1024 hard cap).
      if (handle.isReapEligible(now, this.idleStaleMs)) {
        toReap.push(handleId);
        continue;
      }
      // idle-GC (S0-6): opt-in reap of a truly idle detached handle to free a slot —
      // NEVER a keepAlive/until-stop handle (kept on purpose for re-dispatch / interactive debug).
      const kept = handle.keepAlive || handle.reapMode === "until-stop";
      if (this.reapIdle && !kept && handle.isIdleStale(now, this.idleStaleMs)) {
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
    this.lifecycleGeneration++;
    this._stopWatchdog(); // no handles to watch until the next ll_open respawns
    const conn = this.connection;
    this.connection = null;
    this.connectionDead = false;
    this.handles.clear();
    this._clearPendingResumeReservations("connection reset");
    // conn.close() is safe on a dead client (exitPromise already resolved; the
    // transport's close awaits it without hanging).
    if (conn) {
      try { await conn.close(); } catch (error) {
        this.logger?.warn?.("dead connection close failed", { error: String(error?.message ?? error) });
      }
    }
  }

  _live(handleId) {
    if (this.connectionDead) throw new Error("codex app-server died; call ll_open to respawn.");
    const handle = this.handles.get(handleId);
    if (!handle) throw new Error(`unknown codex handle: ${handleId} — ll_send never starts a session; use ll_open to open one, spawn to delegate, or ll_resume to revive a persisted/reclaimed thread.`);
    return handle;
  }

  // ---- 17 tools: 11 ll_* primitives + 6 high-level compositions -------------

  /**
   * Deliver a handle's push payload as a wake-nudge (P-D). Renders the structured
   * payload to a compact one-liner (never the codex body) and hands it to the
   * post-connect `notify` seam, tagged { from:'codex', id:handle } so the client can
   * route it. A no-op until `notify` is wired (broker/MA reuse never sets it). Reads
   * `this.notify` LAZILY at call time — the seam is set AFTER handles may exist, so a
   * handle must never capture it at construction (review M1). `notify` is itself
   * best-effort (swallows a CC-unpatched drop / disconnect), so no guard needed here.
   */
  _pushNudge(payload) {
    this.notify?.(formatNudge(payload), { from: "codex", id: payload.handle });
  }

  /** P1: server push carrying the codex BODY (not just a nudge). Same lazy notify seam
   *  + best-effort posture as _pushNudge. All meta values MUST be strings (CC zod
   *  record(string,string) — a number would drop the whole frame). */
  _pushBody(payload) {
    this.notify?.(formatBody(payload), { from: "codex", id: payload.handle, seq: String(payload.seq ?? "") });
  }

  /** Unified non-specialized event push seam. Return true only when a notify sink accepted
   *  the complete presentation frame, so handle-level poll de-duplication remains sound. */
  _pushHandleEvent(payload) {
    if (!this.notify) return false;
    this.notify(formatPresentationEvent(payload.handle, payload), { from: "codex", id: payload.handle, seq: String(payload.seq ?? "") });
    return true;
  }

  /** Common handle completion seam. Return true only when a notify sink exists and accepted
   *  the full rich frame, so handle-level poll de-duplication never hides an undelivered result. */
  _pushHandleCompletion(payload) {
    if (!this.notify) return false;
    this.notify(formatCompletion(payload), { from: "codex", id: payload.handle, seq: String(payload.seq ?? "") });
    return true;
  }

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
      throw new Error(`too many open codex handles (max ${this.maxHandles}); ll_stop one first.`);
    }
    const session = await connection.openThread({ threadOptions });
    const handleId = this._claimHandleId(opts.label, session, connection);
    // Low-level ll_open is receive-policy neutral and always initializes in pull mode.
    // Runtime receive policy belongs exclusively to ll_recv_mode; high-level spawn composes
    // its push intent explicitly after opening instead of inheriting a manager-wide default.
    const emitPush = false;
    this.handles.set(handleId, new McpCodexHandle(session, {
      handleId, logger: this.logger, keepAlive: opts.keep_alive === true,
      reapMode: opts.reap_mode ?? opts.reapMode ?? null,
      ingestCategories: opts.ingest_categories ?? null,
      emitPush, pushFn: (payload) => this._pushNudge(payload), pushBody: this.pushBody,
      pushBodyMax: this.pushBodyMax, bodyFn: (payload) => this._pushBody(payload),
      eventFn: (payload) => this._pushHandleEvent(payload),
      completionFn: (payload) => this._pushHandleCompletion(payload)
    }));
    // Durable registry: a client-labeled start is re-attachable by that label across
    // an app-server restart / new session (P-C). Keyed by the caller's label only.
    this._registerLabel(opts.label, session);
    return { handle: handleId, thread_id: session.threadId };
  }

  /**
   * Resume a persisted codex thread and attach it as a new handle (durable reattach
   * — spec P1-8, P-C). A thread is addressed by `thread_id` OR a durable `label`
   * (the caller's stable name from a prior start/resume; resolved via the label
   * registry). Thin wrapper over the connection's tested resumeThread; a double-
   * attach guard refuses a thread already live here (two clients driving one thread).
   * NOTE: resume restores CONTEXT, not an in-flight turn (an app-server death loses
   * the running turn); the thread must be under the same CODEX_HOME the rollout was
   * written to.
   *
   * Label resolution (design, per-sid namespace):
   *   - `owner_sid` given -> resolve strictly from that sid's registry file.
   *   - else own sid first (authoritative Map); on a miss, scan ALL sibling files
   *     (age-cap filtered): exactly-1 wins, multi -> AMBIGUITY error (never silently
   *     cross threads), 0 -> miss error.
   * A resume that fails when the thread_id came from THIS session's OWN-sid label
   * prunes that dead entry (write-through); a cross-sid stale entry is left for its
   * owning session / the age-cap (single-writer: never write another sid's file).
   */
  async resume({ thread_id, label, owner_sid, keep_alive,
                 reap_mode, ingest_categories } = {}) {
    const resolved = this._resolveResumeThreadId({ thread_id, label, owner_sid });
    const realThreadId = resolved.thread_id;
    this._validateLabelEarly(label);
    // Double-attach guard: not if already attached as a handle here...
    for (const h of this.handles.values()) {
      if (h.threadId === realThreadId) {
        throw new Error(`ll_resume: thread ${realThreadId} is already attached (handle ${h.handleId}).`);
      }
    }
    // Reserve both manager axes before the first await. A reservation is never a
    // public handle, but closes same-label and same-thread races before either loser
    // can issue thread/resume or overwrite a successful handle.
    const handleId = label ?? this._mintHandleId();
    const reservation = {
      handleId,
      threadId: realThreadId,
      handle: null,
      session: null,
      cleanup: null,
      cancelled: false,
      generation: this.lifecycleGeneration
    };
    this._reserveResume(reservation);
    let connection = null;
    try {
      connection = await this._ensureConnection();
      // A non-manager caller may already have registered this thread while the
      // connection was being established. The connection repeats this check
      // atomically at pre-registration as the final defense.
      if (connection.getSession(realThreadId)) {
        throw new Error(`ll_resume: thread ${realThreadId} is already live on this connection.`);
      }
      if (this.handles.size + this.pendingResumesByHandle.size > this.maxHandles) {
        throw new Error(`too many open or pending codex handles (max ${this.maxHandles}); ll_stop one first.`);
      }

      const session = await connection.resumeThread(realThreadId, {
        onSessionPrepared: (preparedSession) => {
          // This callback is deliberately synchronous. McpCodexHandle subscribes in
          // its constructor, so returning proves every subsequently routed replay
          // already has its ordinary consumer. It remains provisional/invisible
          // until resumeThread resolves and the same instance is published below.
          const handle = this._createHandle(preparedSession, {
            handleId,
            keepAlive: keep_alive === true,
            reapMode: reap_mode ?? null,
            ingestCategories: ingest_categories ?? null
          });
          reservation.session = preparedSession;
          reservation.handle = handle;
          let cleaned = false;
          reservation.cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            // Never expose rollback events to this provisional consumer. Connection
            // then closes the session (safe-default gates) and compare-deletes it.
            if (this.handles.get(handleId) === handle) this.handles.delete(handleId);
            handle.closed = true;
            handle.unsubscribe?.();
          };
          return reservation.cleanup;
        }
      });
      if (reservation.session !== session || reservation.handle?.session !== session) {
        throw new Error(`ll_resume: prepared session identity changed for thread ${realThreadId}.`);
      }
      // Lifecycle compare-own gate: teardown/reset may have cancelled and cleaned the
      // provisional objects while the uncancellable RPC was still in flight. Re-check
      // every authority immediately before publication; a stale continuation must not
      // recreate a closed handle or durable label.
      if (
        reservation.cancelled ||
        reservation.generation !== this.lifecycleGeneration ||
        this.closing ||
        this.closed ||
        this.pendingResumesByHandle.get(handleId) !== reservation ||
        this.pendingResumesByThread.get(realThreadId) !== reservation ||
        this.connection !== connection
      ) {
        reservation.cancelled = true;
        reservation.cleanup?.();
        session.close();
        connection.detachSession(realThreadId, session);
        throw new Error(`ll_resume: lifecycle cancelled before publishing thread ${realThreadId}.`);
      }
      if (this.handles.has(handleId)) {
        // RPC already succeeded, so connection.resumeThread will not run its failure
        // cleanup. Roll the provisional consumer/session back locally before failing
        // rather than leaving a registered phantom behind.
        reservation.cleanup?.();
        session.close();
        connection.detachSession(realThreadId, session);
        throw new Error(`handle label "${handleId}" already in use; ll_stop it first or pick another.`);
      }
      // Atomic publish of the already-subscribed instance. Do not reconstruct or
      // re-subscribe: replay is already buffered in this handle's ordinary ring.
      this.handles.set(handleId, reservation.handle);
      this._registerLabel(label, session);
      return { handle: handleId, thread_id: session.threadId };
    } catch (error) {
      // resume-miss (stale rollout / unknown thread). Prune ONLY when the thread_id
      // came from this session's own-sid label — never mutate another sid's file.
      if (resolved.ownLabel) this.registry.prune(resolved.ownLabel);
      throw error;
    } finally {
      this._releaseResumeReservation(reservation);
    }
  }

  _reserveResume(reservation) {
    const { handleId, threadId } = reservation;
    if (this.handles.has(handleId) || this.pendingResumesByHandle.has(handleId)) {
      throw new Error(`handle label "${handleId}" already in use or pending; ll_stop it first or pick another.`);
    }
    for (const h of this.handles.values()) {
      if (h.threadId === threadId) {
        throw new Error(`ll_resume: thread ${threadId} is already attached (handle ${h.handleId}).`);
      }
    }
    const pending = this.pendingResumesByThread.get(threadId);
    if (pending) {
      throw new Error(`ll_resume: thread ${threadId} is already pending attach (handle ${pending.handleId}).`);
    }
    this.pendingResumesByHandle.set(handleId, reservation);
    this.pendingResumesByThread.set(threadId, reservation);
  }

  _releaseResumeReservation(reservation) {
    if (this.pendingResumesByHandle.get(reservation.handleId) === reservation) {
      this.pendingResumesByHandle.delete(reservation.handleId);
    }
    if (this.pendingResumesByThread.get(reservation.threadId) === reservation) {
      this.pendingResumesByThread.delete(reservation.threadId);
    }
  }

  _clearPendingResumeReservations(reason) {
    for (const reservation of new Set([
      ...this.pendingResumesByHandle.values(),
      ...this.pendingResumesByThread.values()
    ])) {
      // Mark first: an awaiting continuation can resume between cleanup awaits/calls,
      // but it must observe cancellation before it considers publication.
      reservation.cancelled = true;
      try {
        reservation.cleanup?.();
        reservation.session?.close();
        this.connection?.detachSession(reservation.threadId, reservation.session);
      } catch (error) {
        this.logger?.warn?.("pending resume cleanup failed", { reason, handleId: reservation.handleId, threadId: reservation.threadId, error: String(error?.message ?? error) });
      }
    }
    this.pendingResumesByHandle.clear();
    this.pendingResumesByThread.clear();
  }

  _createHandle(session, { handleId, keepAlive = false, reapMode = null, ingestCategories = null } = {}) {
    // Bare ll_resume mirrors ll_open: start in pull, then let ll_recv_mode own all changes.
    return new McpCodexHandle(session, {
      handleId, logger: this.logger, keepAlive,
      reapMode,
      ingestCategories,
      emitPush: false, pushFn: (payload) => this._pushNudge(payload), pushBody: this.pushBody,
      pushBodyMax: this.pushBodyMax, bodyFn: (payload) => this._pushBody(payload),
      eventFn: (payload) => this._pushHandleEvent(payload),
      completionFn: (payload) => this._pushHandleCompletion(payload)
    });
  }

  /**
   * Resolve a resume target to a concrete thread_id (design, per-sid label
   * namespace). Returns { thread_id, ownLabel } where `ownLabel` is the label to
   * prune on a resume-miss ONLY if it was resolved from THIS session's own registry
   * (else null — an explicit thread_id or a cross-sid label is never pruned here).
   */
  _resolveResumeThreadId({ thread_id, label, owner_sid }) {
    if (thread_id) {
      if (typeof thread_id !== "string") throw new Error("ll_resume: thread_id must be a string.");
      return { thread_id, ownLabel: null };
    }
    if (label == null) {
      throw new Error("ll_resume: thread_id or label is required.");
    }
    if (typeof label !== "string" || !label.trim()) {
      throw new Error("ll_resume: label must be a non-empty string.");
    }
    const ownSid = this.registry.sid;
    if (owner_sid != null) {
      const entry = this.registry.readSid(owner_sid, label);
      if (!entry) throw new Error(`ll_resume: no thread found for label "${label}" in session ${owner_sid}.`);
      return { thread_id: entry.thread_id, ownLabel: owner_sid === ownSid ? label : null };
    }
    // Own sid first (authoritative), then the cross-sid scan.
    const own = this.registry.get(label);
    if (own) return { thread_id: own.thread_id, ownLabel: label };
    const hits = this.registry.scanAll(label, { ageCapMs: this.registryAgeCapMs });
    if (hits.length === 0) {
      throw new Error(`ll_resume: no thread found for label "${label}".`);
    }
    // Dedup by DISTINCT thread_id, not by session count: a successful cross-sid
    // resume writes the label back into its OWN sid (_registerLabel), so a single
    // thread's label scatters across multiple sid files. Multiple hits that all
    // point at the SAME thread are NOT ambiguous — only genuinely distinct threads
    // are (spec: never silently cross threads). Prefer an own-sid hit to preserve
    // own-first prune semantics.
    const distinctThreadIds = new Set(hits.map((h) => h.entry.thread_id));
    if (distinctThreadIds.size > 1) {
      throw new Error(`ll_resume: label "${label}" is ambiguous across ${distinctThreadIds.size} distinct threads; pass thread_id or owner_sid.`);
    }
    const chosen = hits.find((h) => h.sid === ownSid) ?? hits[0];
    return { thread_id: chosen.entry.thread_id, ownLabel: chosen.sid === ownSid ? label : null };
  }

  /** Upsert a successful start/resume's label into the durable registry (own sid). */
  _registerLabel(label, session) {
    if (label == null) return;
    this.registry.upsert(label, {
      thread_id: session.threadId,
      session_id: session.sessionId ?? null,
      rollout_path: session.rolloutPath ?? null
    });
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
      throw new Error(`handle label "${label}" already in use; ll_stop it first or pick another.`);
    }
  }

  /**
   * Resolve the final handle id (client label or auto-mint) with a defensive re-check:
   * two concurrent same-label opens could both pass the early check across the open/
   * resume operation — don't clobber the first while open/resume is pending; drop this thread and fail loud.
   */
  _claimHandleId(label, session, connection) {
    const handleId = label ?? this._mintHandleId();
    if (this.handles.has(handleId)) {
      try { connection.closeThread(session.threadId); } catch { /* best-effort */ }
      throw new Error(`handle label "${handleId}" already in use; ll_stop it first or pick another.`);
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

  poll(handleId, requested) {
    // Internal callers may still supply an explicit requested category view for tests/low-level
    // composition. The ll_poll tool intentionally omits it and therefore reads handle state.
    const handle = this.handles.get(handleId);
    if (!handle) throw new Error(`unknown codex handle: ${handleId}`);
    const events = handle.poll(requested);
    if (this.connectionDead) {
      events.push({ kind: "connection-dead", detail: "codex app-server died; call ll_open to respawn." });
    }
    return events;
  }

  /** Mutate a handle's persistent pull/push receive policy. Omitted fields are preserved. */
  recvMode(handleId, { mode, categories, push_body } = {}) {
    const handle = this._live(handleId);
    handle.setRecvMode({ mode, categories, pushBody: push_body });
    return this.status(handleId);
  }

  /** Read one handle's describe() projection plus its persistent receive policy. */
  status(handleId, now = Date.now()) {
    const handle = this.handles.get(handleId);
    if (!handle) throw new Error(`unknown codex handle: ${handleId}`);
    return {
      ...handle.describe(now),
      turn_id: handle.session.activeTurnId ?? null,
      mode: handle.emitPush ? "push" : "pull",
      categories: [...handle.categories]
    };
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
   * Compatibility composition for internal callers: open/reuse -> recvMode(push) -> send, followed
   * by the orthogonal background death-backstop assembly. MCP high-level spawn performs the same
   * composition directly so its public contract is observably built from the low-level seams.
   */
  async spawn(opts = {}) {
    const { prompt, timeout_ms, handle: reuseHandle, keep_alive, categories, push_body, ...startOpts } = opts;
    if (!prompt || typeof prompt !== "string") {
      throw new Error("spawn: prompt is required.");
    }
    let handleId;
    if (reuseHandle != null) {
      const handle = this._live(reuseHandle);
      if (handle.session.activeTurnId != null) {
        throw new Error(`codex handle ${reuseHandle} is busy (a turn is in flight) — use ll_send to steer it; otherwise use ll_await to wait for a state change, then poll to collect completion/message frames before a new spawn.`);
      }
      handleId = reuseHandle;
    } else {
      ({ handle: handleId } = await this.start({ ...startOpts, reapMode: keep_alive ? "until-stop" : "after-completion" }));
    }
    this.recvMode(handleId, { mode: "push", categories, push_body });
    const sent = await this.send(handleId, prompt);
    if (sent.status !== "ok") throw new Error(sent.detail ?? `spawn send failed (${sent.status})`);
    this.armSpawnBackstop(handleId, sent.turn_id, timeout_ms);
    const handle = this.handles.get(handleId);
    return { handle: handleId, thread_id: handle.threadId, status: "running" };
  }

  /**
   * Attach spawn-only lifecycle policy after an ordinary low-level send: mark the turn as an
   * unattended background turn and arm its app-server-death timeout. Normal completion remains
   * exclusively owned by McpCodexHandle._onEvent; this listener only clears the timeout.
   */
  armSpawnBackstop(handleId, turnId, timeout_ms) {
    // Inspect the existing handle before enforcing connection liveness. The common completion path
    // may have produced the result and then observed app-server exit in the same microtask batch;
    // that completed turn needs no RPC/timer assembly and must remain successful.
    const handle = this.handles.get(handleId);
    if (!handle) throw new Error(`unknown codex handle: ${handleId} — ll_send never starts a session; use ll_open to open one, spawn to delegate, or ll_resume to revive a persisted/reclaimed thread.`);
    const session = handle.session;
    if (session.activeTurnId == null && handle.hasTerminalCompletion(turnId)) {
      return { handle: handleId, thread_id: session.threadId, turn_id: turnId };
    }
    if (session.activeTurnId !== turnId) {
      // Session terminal history also includes successful interrupt, which intentionally emits no
      // completion. Only the handle's shared terminal claim above proves a result was produced.
      throw new Error(`spawn: cannot arm background backstop for inactive turn ${turnId ?? "?"}.`);
    }
    if (turnId == null) {
      throw new Error("spawn: cannot arm background backstop without an accepted turn id.");
    }
    if (this.connectionDead) throw new Error("codex app-server died; call ll_open to respawn.");
    const timeoutMs = Number.isFinite(timeout_ms) && timeout_ms > 0 ? Math.floor(timeout_ms) : DEFAULT_DELEGATE_TIMEOUT_MS;
    const threadId = session.threadId;
    handle.backgroundTurn = true;

    let deathTimer = null;
    let unsubbed = false;
    const cleanup = () => {
      if (!unsubbed) { unsubbed = true; unsub(); }
      if (deathTimer) { clearTimeout(deathTimer); deathTimer = null; }
      const i = handle._bgCleanups.indexOf(cleanup);
      if (i >= 0) handle._bgCleanups.splice(i, 1);
    };
    const unsub = session.onEvent((event) => {
      if (event.kind === EVENT.TURN_COMPLETED && (event.turnId == null || event.turnId === turnId)) cleanup();
    });
    deathTimer = setTimeout(() => {
      deathTimer = null;
      void this._spawnDeathBackstop(handleId, turnId, threadId);
    }, timeoutMs);
    deathTimer.unref?.();
    handle._bgCleanups.push(cleanup);
    return { handle: handleId, thread_id: threadId, turn_id: turnId };
  }

  /** Backstop entry into the handle's single terminal ownership/claim seam. Manager keeps no
   *  parallel dedupe state: the handle atomically validates ownership and claims the turn. */
  _pushCompletion(handleId, turnId, { thread_id, status, text, tokens, errors } = {}) {
    const handle = this.handles.get(handleId);
    if (!handle || handle.closed) return false;
    return handle.emitTerminalCompletion(turnId, { thread_id, status, text, tokens, errors }) != null;
  }

  /** Death-backstop for a background spawn turn that never completed (app-server death). */
  async _spawnDeathBackstop(handleId, turnId, threadId) {
    const handle = this.handles.get(handleId);
    if (!handle || handle.closed) return;
    if (handle.session.activeTurnId == null) return; // already completed (listener fired + deduped)
    // Gate-yield exemption (spec §2.4 / AC11a): a turn PINNED on a gate is never killed by
    // timeout_ms — a gate does NOT clear activeTurnId (session), so without this a spawn waiting
    // on a gate past timeout_ms would be interrupted + push a spurious `timeout` frame. The pinned
    // turn survives until Claude/user answers; the death-backstop only bounds a genuinely wedged/
    // dead turn. (Seam between gate-yield [T4] and the death-backstop [T5/T6].)
    if (handle.gatedPinned) return;
    // The very case this fires on (app-server death) is where session.interrupt() can HANG (the
    // dead transport never rejects), so bound handle.interrupt() with a 2s race — the timeout frame
    // must land regardless. handle.interrupt() also finalizes the in-flight distilled turn (partial).
    try {
      await Promise.race([
        Promise.resolve(handle.interrupt()),
        new Promise((_, reject) => { const t = setTimeout(() => reject(new Error("death-interrupt timed out")), 2000); t.unref?.(); })
      ]);
    } catch { /* bounded — a dead/hung transport must not stall the timeout frame */ }
    // Synthetic timeout is an authoritative terminal transition even when interrupt RPC hangs/fails.
    // Record it in session before the frame so late TURN_STARTED cannot resurrect this turn from idle.
    handle.session.markTurnTerminal(turnId);
    const snap = handle.snapshotOrPartial();
    this._pushCompletion(handleId, turnId, { thread_id: threadId, status: "timeout", text: snap.text, tokens: snap.tokens, errors: snap.errors });
  }

  /**
   * Block until this handle's next accepted state transition, then return state only. Lifecycle and
   * gate wakeups come exclusively from the session's accepted event stream; raceTurnCompletion binds
   * an active wait to its captured turn id. Distilled output remains in completion/message ring frames.
   */
  async await(handleId, attachTimeoutMs) {
    const handle = this.handles.get(handleId);
    if (!handle) {
      throw new Error(`unknown codex handle: ${handleId} — ll_await never opens a handle; use ll_resume(thread_id/label) to revive a persisted/reclaimed thread.`);
    }
    if (this.connectionDead) return this._awaitState(handle, handleId, "connection-dead", handle.session.activeTurnId);
    if (handle.openGate) return this._awaitState(handle, handleId, "gate", handle.session.activeTurnId);

    const ms = Number.isFinite(attachTimeoutMs) && attachTimeoutMs > 0 ? Math.floor(attachTimeoutMs) : 30_000;
    const transition = await handle.raceTurnCompletion(ms, { connectionDeath: this.connection?.client?.exitPromise });
    return this._awaitState(handle, handleId, transition.change, transition.turnId);
  }

  _awaitState(handle, handleId, change, turnId) {
    // The caller captured this concrete handle before blocking. stop() intentionally removes the
    // manager-map entry first, so rebuilding state through status(handleId) would turn a successful
    // stop wakeup into an unknown-handle exception. Describe the captured object directly.
    const state = {
      ...handle.describe(),
      turn_id: turnId ?? handle.session.activeTurnId ?? null,
      mode: handle.emitPush ? "push" : "pull",
      categories: [...handle.categories]
    };
    let status = state.status;
    if (change === "stopped") status = "stopped";
    else if (change === "connection-dead" || this.connectionDead) status = "connection-dead";
    return {
      ...state,
      status,
      change,
      turn_id: turnId ?? handle.session.activeTurnId ?? null,
      ...(status === "gated" && handle.openGate ? handle.openGate : {})
    };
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
    if (this.closed) return;
    if (this.closing) {
      await this.teardownPromise;
      return;
    }
    this.closing = true;
    this.lifecycleGeneration++;
    let resolveTeardown;
    this.teardownPromise = new Promise((resolve) => { resolveTeardown = resolve; });
    try {
      this._stopWatchdog();
      this._removePidfile();
      this._clearPendingResumeReservations("manager teardown");
      for (const handle of this.handles.values()) handle.unsubscribe?.();
      this.handles.clear();
      const conn = this.connection;
      this.connection = null;
      if (conn) {
        try { await conn.close(); } catch (error) {
          this.logger?.warn?.("manager teardown connection close failed", { error: String(error?.message ?? error) });
        }
      }
      // If initialization was already in flight, its generation gate will close the
      // provisional connection before rejecting. Await it so teardown does not return
      // while an owned child is still being constructed.
      const initializing = this.connectionPromise;
      if (initializing) {
        try { await initializing; } catch (error) {
          if (!/lifecycle changed/.test(String(error?.message ?? error))) {
            this.logger?.warn?.("connection initialization failed during teardown", { error: String(error?.message ?? error) });
          }
        }
      }
      this.closed = true;
    } finally {
      this.closing = false;
      resolveTeardown();
    }
  }
}

// Internal/test-only thread/start fields the passthrough escape hatch must NOT
// forward (hygiene, not a security boundary — see buildThreadOptions).
const THREAD_OPTIONS_DENYLIST = new Set(["experimentalRawEvents", "mockExperimentalField"]);
const VALID_PERSONALITIES = new Set(["none", "friendly", "pragmatic"]);

/**
 * Render a body-free wake nudge (P-D) in the same attributed block grammar used by
 * rich push and poll. Gate nudges use `<gate delivery="nudge">`; terminal nudges use
 * `<completion delivery="nudge">`. Both tell the driver to `ll_poll` for the full frame.
 */
export function formatNudge(payload = {}) {
  return formatPresentationNudge(payload);
}

export function formatBody(payload = {}) {
  return formatPresentationBody(payload);
}

/**
 * Render the common rich completion block for accepted TURN_COMPLETED or a synthetic
 * timeout/death backstop winner. Successful interrupts are state-only and never call this seam.
 * Carries escaped distilled body + status/tokens/errors/thread/message_refs.
 */
export function formatCompletion(payload = {}) {
  return formatPresentationCompletion(payload);
}

/**
 * Map neutral ll_open params into thread/start options (session.mjs sends this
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
export function buildThreadOptions(params = {}) {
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
    throw new Error("ll_open: permissions and sandbox are mutually exclusive — pick one.");
  }
  if (o.personality != null && !VALID_PERSONALITIES.has(o.personality)) {
    throw new Error(`ll_open: personality must be one of none|friendly|pragmatic (got ${JSON.stringify(o.personality)}).`);
  }
  if (o.runtimeWorkspaceRoots != null) {
    if (!Array.isArray(o.runtimeWorkspaceRoots) || o.runtimeWorkspaceRoots.some((p) => typeof p !== "string" || !p.startsWith("/"))) {
      throw new Error("ll_open: runtimeWorkspaceRoots must be an array of absolute paths.");
    }
  }
}

