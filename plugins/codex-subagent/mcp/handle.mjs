// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/handle.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * McpCodexHandle — the MCP face's per-handle direct-drive translator.
 *
 * OPEN DECISION #1 (b): each codex_start handle owns ONE CodexSession and drives
 * it DIRECTLY (the MA codex-driver precedent), NOT via SubagentRelationship / a
 * MessageBusPort adapter. The relationship's single-parent binding, alias/setName
 * and free-text gate answering are dead weight or lossy for a single in-process
 * client and a structured tool surface; direct-drive gives structured gate
 * answering natively and keeps the src/codex/ core reused unchanged. See
 * docs/plans/2026-07-04-codex-mcp-face-plan.md §1 #1.
 *
 * Responsibilities:
 *   - subscribe session.onEvent -> a bounded per-handle ring buffer (monotonic
 *     seq + cursor + drop-oldest-with-notice)  [plan #2]
 *   - mint a STABLE handle-scoped gate id (g<n>) per requires-action; keep a gate
 *     map that is the source of truth for answerability; never leak the raw
 *     JSON-RPC id to the model  [plan #3]
 *   - codex_send -> inject (idle: turn/start, running: turn/steer); surface
 *     INJECT_DEFERRED as { status:"deferred" } rather than an error  [invariant]
 *   - codex_poll -> drain new events since the cursor + re-surface still-open
 *     gates so ring eviction can never strand a gate  [plan #2]
 *   - codex_answer -> resolveGate structurally; report expired/unknown cleanly
 *   - stop -> best-effort interrupt (don't orphan a billed turn) + unsubscribe
 *
 * It does NOT own the CodexConnection: the manager calls connection.closeThread()
 * (which invokes session.close() -> reject-all-gates) after handle.stop().
 */
import { EVENT, ACTION } from "../codex/events.mjs";
import { INJECT_DEFERRED } from "../codex/session.mjs";
import { approvalResult, permissionsResult, userInputResult, elicitationResult } from "../codex/protocol.mjs";

// Buffer cap, env-configurable so the plugin can expose it as userConfig (review
// P4). NEAR_CAP_RATIO gates a pre-overflow warning: when the UNDELIVERED backlog
// (seq - deliveredSeq) crosses this fraction of the cap, poll surfaces a `near-cap`
// notice — a heads-up to poll more often BEFORE drop-oldest starts losing output.
function envPosInt(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}
const DEFAULT_MAX_BUFFERED = envPosInt("CODEX_MAX_BUFFERED", 1000);
const NEAR_CAP_RATIO = 0.9;

// Neutral output events the model wants on poll. Streaming deltas / unclassified
// items / raw are intentionally not buffered (poll delivers completed messages).
const BUFFERED_KINDS = new Set([
  EVENT.MESSAGE,
  EVENT.TURN_STARTED,
  EVENT.TURN_COMPLETED,
  EVENT.TOKEN_USAGE,
  EVENT.COMPACTED,
  EVENT.ERROR
]);

export class McpCodexHandle {
  /**
   * @param {import("../codex/session.mjs").CodexSession} session
   * @param {object} [opts]  { handleId, maxBuffered, logger }
   */
  constructor(session, { handleId, maxBuffered = DEFAULT_MAX_BUFFERED, logger } = {}) {
    this.session = session;
    this.handleId = handleId ?? null;
    this.maxBuffered = maxBuffered;
    this.logger = logger ?? null;

    /** @type {Array<{seq:number, kind:string}>} bounded ring of neutral events */
    this.buffer = [];
    this.seq = 0; // monotonic, assigned to every buffered event
    this.deliveredSeq = 0; // cursor (absolute seq, not array index)
    this.droppedCount = 0;

    /** stableGateId -> { jsonrpcGateId, actionType, prompt, schema, raw } */
    this.gates = new Map();
    this.gateSeq = 0;

    this.closed = false;
    this.unsubscribe = session.onEvent((e) => this._onEvent(e));
  }

  get threadId() {
    return this.session.threadId;
  }

  // ---- session -> buffer/gate map -------------------------------------------

  _onEvent(event) {
    if (event.kind === EVENT.REQUIRES_ACTION) {
      const stableId = `g${++this.gateSeq}`;
      const schema = projectSchema(event.actionType, event.raw);
      this.gates.set(stableId, {
        jsonrpcGateId: event.gateId,
        actionType: event.actionType,
        prompt: event.prompt,
        schema,
        raw: event.raw
      });
      this._push({ kind: "requires-action", gate_id: stableId, action_type: event.actionType, prompt: event.prompt, schema });
      return;
    }
    if (!BUFFERED_KINDS.has(event.kind)) return;
    this._push(event);
  }

  _push(bufEvent) {
    const seq = ++this.seq;
    this.buffer.push({ seq, ...bufEvent });
    // Bound the ring: a never-polled handle must not grow unboundedly. Drop the
    // oldest and count it; the next poll prepends a `dropped` notice. Open gates
    // are re-derived from the gate map on poll, so evicting a buffered gate copy
    // never strands the gate.
    while (this.buffer.length > this.maxBuffered) {
      this.buffer.shift();
      this.droppedCount++;
    }
  }

  // ---- tool operations -------------------------------------------------------

  /** codex_send: inject. idle -> turn/start, running -> turn/steer. */
  async send(text) {
    const result = await this.session.inject(text);
    if (result === INJECT_DEFERRED) {
      return { status: "deferred", detail: "codex is on a non-steerable turn (compact/review); retry after it completes." };
    }
    return { status: "ok", turn_id: result ?? null };
  }

  /**
   * codex_poll: drain new events since the cursor, prepend a dropped notice if
   * the ring overflowed, and re-surface every still-open gate (the gate map — not
   * the ring — is the answerability source of truth), skipping gates already in
   * this poll's fresh set to avoid duplication.
   */
  poll() {
    const out = [];
    if (this.droppedCount > 0) {
      out.push({ kind: "dropped", count: this.droppedCount });
      this.droppedCount = 0;
    }
    // Pre-overflow heads-up: if the undelivered backlog is nearing the cap, warn
    // BEFORE drop-oldest starts losing output (review P4). Fires whenever backlogged
    // (poll is model-paced, so it's a signal, not spam).
    const backlog = this.seq - this.deliveredSeq;
    if (backlog >= this.maxBuffered * NEAR_CAP_RATIO) {
      out.push({ kind: "near-cap", backlog, cap: this.maxBuffered });
    }
    const fresh = this.buffer.filter((e) => e.seq > this.deliveredSeq);
    const freshGateIds = new Set();
    for (const e of fresh) {
      const { seq, ...rest } = e;
      out.push(rest);
      if (rest.kind === "requires-action") freshGateIds.add(rest.gate_id);
    }
    this.deliveredSeq = this.seq;
    for (const [stableId, rec] of this.gates) {
      if (freshGateIds.has(stableId)) continue;
      out.push({ kind: "requires-action", gate_id: stableId, action_type: rec.actionType, prompt: rec.prompt, schema: rec.schema, open: true });
    }
    return out;
  }

  /** codex_answer: resolve a held gate by its stable id, structurally. */
  answer(gateId, decision, input) {
    const rec = this.gates.get(gateId);
    if (!rec) return { ok: false, reason: "unknown-gate" };
    this.gates.delete(gateId);
    const result = buildGateResult(rec.actionType, decision, input, rec.raw);
    const ok = this.session.resolveGate(rec.jsonrpcGateId, result);
    // resolveGate returns false if the gate already self-defaulted (timeout) or
    // the thread was torn down — report it, never a silent no-op / hung call.
    if (!ok) return { ok: false, reason: "expired" };
    return { ok: true };
  }

  /** codex_interrupt: cancel the active turn, keep the thread. */
  interrupt() {
    return this.session.interrupt();
  }

  /**
   * codex_stop (handle side): best-effort interrupt (so a mid-turn stop doesn't
   * orphan a billed generation on the shared app-server), then unsubscribe. The
   * manager calls connection.closeThread(threadId) next, which invokes
   * session.close() -> reject-all-gates.
   *
   * `interrupt` is set false by the manager when the connection is dead: the
   * transport does NOT reject post-death requests, so an interrupt RPC on a dead
   * client would hang forever (plan §1 #4). Skip it and do local cleanup only.
   */
  async stop({ interrupt = true } = {}) {
    if (this.closed) return;
    this.closed = true;
    if (interrupt) {
      try {
        await this.session.interrupt();
      } catch (error) {
        this.logger?.warn?.("stop interrupt failed (ignored)", { error: String(error) });
      }
    }
    this.unsubscribe?.();
  }
}

/**
 * Project the gate's raw params into a model-facing schema. USER_INPUT carries
 * question ids (needed to build a structured, multi-question answer — the payoff
 * of direct-drive over the relationship's free-text single-answer path).
 */
function projectSchema(actionType, raw) {
  if (actionType === ACTION.USER_INPUT) {
    const questions = Array.isArray(raw?.questions) ? raw.questions : [];
    return {
      questions: questions.map((q) => ({ id: q.id, prompt: q.prompt ?? q.question ?? null, options: q.options ?? null }))
    };
  }
  return null;
}

function isAffirmative(decision) {
  if (decision === true) return true;
  if (decision === false) return false;
  return /^(approve|accept|allow|yes|y|ok|go|grant)$/i.test(String(decision ?? "").trim());
}

/** Build the codex resolveGate result for a neutral action type + decision/input. */
function buildGateResult(actionType, decision, input, raw) {
  const yes = isAffirmative(decision);
  switch (actionType) {
    case ACTION.APPROVAL:
      return approvalResult(yes ? "accept" : "decline");
    case ACTION.PERMISSIONS:
      // grant only the requested profile on approve (least privilege), else deny.
      return yes ? permissionsResult(raw?.permissions ?? raw?.profile ?? {}, "turn") : permissionsResult({}, "turn");
    case ACTION.USER_INPUT:
      // input is { [questionId]: string[] } keyed by the ids surfaced in schema.
      return userInputResult(input ?? {});
    case ACTION.ELICITATION:
      return elicitationResult(yes ? "accept" : "decline");
    default:
      return null; // safe default
  }
}
