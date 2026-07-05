// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/manager.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * McpCodexManager — the MCP face's per-session handle manager.
 *
 * Owns the ONE lazily-spawned CodexConnection (the shared `codex app-server`
 * child) for a session, and a map of handleId -> McpCodexHandle (one task-scoped
 * thread each). This is the object the 6 codex_* tools sit on. See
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

/**
 * Default auth precheck — the ratified bin.mjs precedent. A CLI check independent
 * of the app-server initialize handshake; catches unauth loudly BEFORE spawning
 * (no billed turn). Runs against the ambient CODEX_HOME (project convention: not
 * reset per session — plan §1b), which is the same home the child will use.
 */
function defaultAuthCheck() {
  const res = spawnSync("codex", ["login", "status"], { encoding: "utf8" });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  if (res.status !== 0 || /not logged in|no credentials/i.test(out)) {
    throw new Error(`codex is not authenticated — run \`codex login\` first.${out.trim() ? `\n${out.trim()}` : ""}`);
  }
}

export class McpCodexManager {
  /**
   * @param {object} [opts]  { cwd, logger, connectFn, authCheck, gateTimeoutMs, maxHandles }
   *   connectFn/authCheck are injectable for $0 testing.
   */
  constructor({ cwd, logger, connectFn = connectCodex, authCheck = defaultAuthCheck, gateTimeoutMs = DEFAULT_GATE_TIMEOUT_MS, maxHandles = DEFAULT_MAX_HANDLES } = {}) {
    this.cwd = cwd ?? process.cwd();
    this.logger = logger ?? null;
    this.connectFn = connectFn;
    this.authCheck = authCheck;
    this.gateTimeoutMs = gateTimeoutMs;
    this.maxHandles = maxHandles;

    this.connection = null;
    this.connectionDead = false;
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
    return this.connection;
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

  // ---- the 6 tool operations -------------------------------------------------

  async start({ cwd, model, sandbox, approval_policy } = {}) {
    const connection = await this._ensureConnection(cwd);
    if (this.handles.size >= this.maxHandles) {
      throw new Error(`too many open codex handles (max ${this.maxHandles}); codex_stop one first.`);
    }
    const session = await connection.openThread({ threadOptions: buildThreadOptions({ cwd: cwd ?? this.cwd, model, sandbox, approval_policy }) });
    const handleId = `codex_${++this.handleSeq}`;
    this.handles.set(handleId, new McpCodexHandle(session, { handleId, logger: this.logger }));
    return { handle: handleId, thread_id: session.threadId };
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

/** Map neutral codex_start params into thread/start options (session.mjs:117). */
function buildThreadOptions({ cwd, model, sandbox, approval_policy }) {
  const o = {};
  if (cwd != null) o.cwd = cwd;
  if (model != null) o.model = model;
  if (sandbox != null) o.sandboxPolicy = sandbox;
  if (approval_policy != null) o.approvalPolicy = approval_policy;
  return o;
}
