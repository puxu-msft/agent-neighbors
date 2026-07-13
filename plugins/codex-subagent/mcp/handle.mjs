// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/handle.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * McpCodexHandle — the MCP face's per-handle direct-drive translator.
 *
 * OPEN DECISION #1 (b): each ll_open handle owns ONE CodexSession and drives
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
 *   - ll_send -> inject (idle: turn/start, running: turn/steer); surface
 *     INJECT_DEFERRED as { status:"deferred" } rather than an error  [invariant]
 *   - ll_poll -> drain new events since the cursor + re-surface still-open
 *     gates so ring eviction can never strand a gate  [plan #2]
 *   - ll_answer -> resolveGate structurally; report expired/unknown cleanly
 *   - stop -> best-effort interrupt (don't orphan a billed turn) + unsubscribe
 *
 * It does NOT own the CodexConnection: the manager calls connection.closeThread()
 * (which invokes session.close() -> reject-all-gates) after handle.stop().
 */
import { EVENT, ACTION, CATEGORY, categoryFor, hasSentinel, CLAUDE_SENTINEL } from "../codex/events.mjs";
export { hasSentinel, CLAUDE_SENTINEL };
import { INJECT_DEFERRED } from "../codex/session.mjs";
import { approvalResult, permissionsResult, userInputResult, elicitationResult } from "../codex/protocol.mjs";

// Forced-core categories pass BOTH filter layers (ingest + consume) unconditionally — a
// filter can never drop the model's directed message/completion, an error, or an approval gate.
// TEXT deliberately stays opt-in: completion is the forced-core model answer, while text is the
// rich work-output stream from which that answer is distilled.
const FORCED = new Set([CATEGORY.MESSAGE, CATEGORY.COMPLETION, CATEGORY.ERROR, CATEGORY.GATE]);
// Categories ALWAYS delivered by poll regardless of the requested set: forced-core PLUS
// lifecycle (turn boundaries / token pressure / compaction). Lifecycle is control-plane the
// driver always needs, NOT verbose opt-in content — only the truly RICH categories
// (text/reasoning/command/file-change/mcp-tool/plan) are gated by poll(categories).
// (Ingest can still filter lifecycle OUT of the ring; this is the CONSUME axis — of what IS in
// the ring, lifecycle always surfaces.)
const CONSUME_ALWAYS = new Set([...FORCED, CATEGORY.LIFECYCLE]);
const DEFAULT_CATEGORIES = new Set(CONSUME_ALWAYS);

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
// Recent terminal turn ids form a bounded duplicate/late-event window. Keeping a small history
// absorbs delayed wire terminals without making metadata grow with a long-lived handle's turn count.
const TERMINAL_CLAIM_LIMIT = 8;

// Watchdog interrupt timeout (review P3/S2): the app-server transport does NOT
// reject post-death requests (manager.mjs death-handling note), so a watchdog
// interrupt issued in the微任务 window between child-exit and the connectionDead
// flag could HANG forever. Race it against this bound and treat a timeout as a
// failure (retry next tick) so a dead connection can never wedge a pending promise.
const WATCHDOG_INTERRUPT_TIMEOUT_MS = 2000;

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
   * @param {object} [opts]  { handleId, maxBuffered, logger, now, keepAlive, emitPush, pushFn }
   */
  constructor(session, { handleId, maxBuffered = DEFAULT_MAX_BUFFERED, logger, now = () => Date.now(), keepAlive = false, reapMode = null, emitPush = false, pushFn = null, pushBody = true, pushBodyMax = 2048, bodyFn = null, eventFn = null, completionFn = null, ingestCategories = null, categories = null } = {}) {
    this.session = session;
    this.handleId = handleId ?? null;
    this.maxBuffered = maxBuffered;
    this.logger = logger ?? null;
    this._now = now; // injectable clock ($0 watchdog tests)
    // keepAlive: this handle is intentionally kept (a keep-alive detach for later
    // re-dispatch, or a keep_alive spawn) — the watchdog must NOT auto-reap
    // it for being idle (idle-GC) NOR interrupt its long turn for being unattended
    // (tier-2). It still gets notices; correctness tiers (gate) still apply.
    this.keepAlive = keepAlive === true;
    // Push nudges (P-D): when emitPush is on, a gate / turn-completed fires a best-effort
    // wake-nudge via pushFn (the manager's notify seam) — AFTER the buffer write, never
    // blocking it. Debounce by gate identity (raw jsonrpc gateId), NOT by handle, so a
    // 2nd distinct gate in one turn still nudges; the set is cleared at each turn start.
    this.emitPush = emitPush === true;
    this.pushFn = pushFn ?? null;
    this._pushedGateKeys = new Set();
    // Body-push: when emitPush is on, each completed directed MESSAGE is pushed;
    // optional TEXT output is controlled by the same persistent categories state used by poll.
    // pushBody=false downgrades an eligible body delivery to a wake nudge.
    this.pushBody = pushBody !== false;
    this.pushBodyMax = pushBodyMax;
    this.bodyFn = bodyFn ?? null;
    // Unified event push presents every eligible non-specialized ring event. Message/text bodies,
    // gates, and completions retain their dedicated richer seams and are excluded from this one.
    this.eventFn = eventFn ?? null;
    // Rich completion push is a distinct seam from bodyFn: it preserves status/tokens/errors and
    // is fed the exact ring event (including its seq) produced by the common TURN_COMPLETED path.
    this.completionFn = completionFn ?? null;
    this.pushedFullSeqs = new Set(); // seqs fully delivered via body/completion push (poll skips them)

    // ---- dual-layer ring filter ---------------------------------------------
    // ingestCategories (null = 全收) controls what is written. categories controls both
    // poll and push exits and remains runtime-mutable through setRecvMode(). Mandatory
    // core/control categories are represented in the state and also enforced by
    // _consumeAllows so callers can never filter them out.
    this.ingestCategories = ingestCategories == null ? null : new Set(ingestCategories); // null = 全收
    this.categories = new Set([...DEFAULT_CATEGORIES, ...(categories ?? [])]);

    // ---- completion accumulator ---------------------------------
    // Two storage slots so a re-armed turn never destroys the prior result:
    //   liveAccumulator      — reset on each TURN_STARTED; collects the CURRENT turn (ANY turn,
    //                          not just a spawn one — the accumulator is generalized so
    //                          completion frames and timeout backstops retain any in-flight
    //                          partial output)
    //   lastFinalizedSnapshot — replaced only on TURN_COMPLETED; source for the completion frame
    this.liveAccumulator = { messages: [], errors: [], tokens: null, from_turn: null };
    this.lastFinalizedSnapshot = null;
    // Directed message seqs are retained only for the active turn. If its text conclusion is
    // empty, completion.message_refs explicitly points consumers to the parallel message stream.
    this.turnMessageSeqs = [];
    // Completion collection is bound to a concrete ring seq, never shared across turns. A delayed
    // poll of turn N may advance collectedCompletionSeq to N, but cannot collect a newer turn N+1.
    // State-change waiters are observability only and do not collect/reap the ring result.
    this.latestCompletionSeq = null;
    this.collectedCompletionSeq = null;
    // Per-turn terminal claim unifies normal TURN_COMPLETED and the manager death-backstop. The
    // first source to claim a turn owns its sole terminal ring frame + optional rich push. The Set
    // is insertion-ordered and trimmed to TERMINAL_CLAIM_LIMIT, so interactive handles stay bounded.
    this._terminalClaims = new Set();
    // openGate: the current pinned gate surfaced to Claude ({gate_id, action, prompt, schema}),
    // or null. gatedPinned: this handle is holding a pinned (never-auto-declined) gate —
    // exempts the watchdog (gate-yield, spec §2.4). Both cleared when the gate is answered.
    this.openGate = null;
    this.gatedPinned = false;
    // Active ll_await state-change waiters on this handle — a private accepted-event listener +
    // bounded timer per waiter (never waitForIdle, so no _idleWaiter leak). stop() resolves them
    // as "stopped" so a pending state-change wait can never strand.
    this._distillRaces = new Set();
    // Background spawn machinery cleanups (private TURN_COMPLETED listener + death-backstop
    // timer, registered by manager.spawn). stop()/teardown runs them so a stopped handle
    // leaves no dangling timer/listener.
    this._bgCleanups = [];
    // backgroundTurn: PER-TURN flag — this turn was injected by a non-interactive spawn (no
    // driver polling it), so it must be EXEMPT from the watchdog's tier-2 "unattended runaway"
    // interrupt (an unattended billed background turn should not be killed for being
    // unattended — that's the point of spawn). Set by manager.spawn and cleared on
    // TURN_COMPLETED/interrupt (SEAM-5, formerly gated on distillTurn).
    this.backgroundTurn = false;
    // reapMode governs idle-GC (spec §2.5, SEAM-5): "after-completion" (default spawn) is
    // reaped after its distilled turn completes INDEPENDENT of the IDLE_REAP option; "until-stop"
    // (keep_alive) is kept until ll_stop. null = a plain ll_open handle (idle-reap via the
    // legacy keepAlive/IDLE_REAP path only). completedAt stamps the last TURN_COMPLETED for the grace.
    this.reapMode = reapMode;
    this.completedAt = null;

    /** @type {Array<{seq:number, kind:string}>} bounded ring of neutral events */
    this.buffer = [];
    this.seq = 0; // monotonic, assigned to every buffered event
    this.deliveredSeq = 0; // cursor (absolute seq, not array index)
    this.droppedCount = 0;

    /** stableGateId -> { jsonrpcGateId, actionType, prompt, schema, raw } */
    this.gates = new Map();
    this.gateSeq = 0;

    // ---- watchdog state (review P3/P6) --------------------------------------
    // Liveness = ANY tool interaction with this handle (poll/send/answer/interrupt),
    // NOT just poll — an active driver that only steers (send) or answers gates
    // without interleaving polls must still count as "attended" (else the runaway
    // tier would kill a genuinely-driven billed turn). See watchdogTick.
    this.lastActivityAt = this._now();
    // turnStartedAt is the SOLE truth source for "how long has this turn run" — set
    // off the TURN_STARTED event, cleared on TURN_COMPLETED. NEVER derive turn age
    // from session.isRunning: activeTurnId is set eagerly off the send() response
    // (before the notification), so `now - turnStartedAt` with a null start would
    // read as a huge age and mis-fire turn-stalled.
    this.turnStartedAt = null;
    this._staleNotifiedFlag = false; // debounce the unpolled `stale` notice
    this._staleInterruptedFlag = false; // debounce the stale auto-interrupt
    this._turnStalledFlag = false; // debounce the attended `turn-stalled` notice
    this._idleNotifiedFlag = false; // debounce the idle-stale notice (idle-GC)
    this._interruptInFlight = false; // guard a watchdog interrupt in progress

    this.closed = false;
    this.unsubscribe = session.onEvent((e) => this._onEvent(e));
  }

  get threadId() {
    return this.session.threadId;
  }

  /** True only when the current latest completion frame itself reached a consumer. */
  get collected() {
    return this.latestCompletionSeq != null && this.collectedCompletionSeq === this.latestCompletionSeq;
  }

  /**
   * True when the shared terminal-claim seam has already produced this turn's completion frame.
   * This deliberately reuses the Phase 3 exactly-once ownership state: session terminal history is
   * broader because a successful interrupt is terminal but intentionally emits no completion.
   */
  hasTerminalCompletion(turnId) {
    return turnId != null && this._terminalClaims.has(turnId);
  }

  /**
   * Register ownership immediately after inject returns its concrete turn id. TURN_STARTED may lag
   * or never arrive; the death-backstop must still own and complete this turn. A later matching
   * TURN_STARTED is idempotent and performs only notification-derived timing/buffer work.
   */
  registerTurn(turnId) {
    if (turnId == null) throw new Error("cannot register terminal ownership without a turn id");
    if (this.liveAccumulator.from_turn === turnId) return false;
    this.liveAccumulator = { messages: [], errors: [], tokens: null, from_turn: turnId };
    this.turnMessageSeqs = [];
    this.latestCompletionSeq = null;
    return true;
  }

  /** Runtime receive policy. Omitted fields preserve their current state. */
  setRecvMode({ mode, categories, pushBody } = {}) {
    if (mode === "push") this.emitPush = true;
    else if (mode === "pull") this.emitPush = false;
    else if (mode != null) throw new Error(`invalid receive mode: ${mode}`);
    if (categories != null) this.categories = new Set([...DEFAULT_CATEGORIES, ...categories]);
    if (pushBody != null) this.pushBody = pushBody === true;
    return this;
  }

  /**
   * A neutral snapshot of this handle for ll_list — status is GATE-FIRST (an open
   * gate is surfaced as `gated`, not `running`, so a pending action isn't masked),
   * then `running` (a turn is active), else `idle`. turn_age_ms is derived from the
   * turn-start truth source (null until the TURN_STARTED notification lands).
   */
  describe(now = Date.now()) {
    const running = this.session.activeTurnId != null;
    const gated = this.gates.size > 0;
    return {
      handle: this.handleId,
      thread_id: this.threadId,
      status: gated ? "gated" : running ? "running" : "idle",
      turn_age_ms: this.turnStartedAt != null ? now - this.turnStartedAt : null,
      open_gates: this.gates.size,
      last_activity_ms: now - this.lastActivityAt
    };
  }

  /**
   * Mark this handle as attended (any tool touched it) — refresh the liveness
   * clock and clear the stale debounce so a fresh un-attended period re-notifies.
   * The turn-stalled debounce is NOT cleared here (it is a per-turn signal, reset
   * only at a turn boundary), so an attended long turn does not re-notify each poll.
   */
  _touch() {
    this.lastActivityAt = this._now();
    this._staleNotifiedFlag = false;
    this._staleInterruptedFlag = false;
    this._idleNotifiedFlag = false;
  }

  /** True when this handle has been idle (no turn, no gate) and un-touched past the threshold — the idle-GC judge (used by the manager). */
  isIdleStale(now, idleStaleMs) {
    return this.session.activeTurnId == null && this.gates.size === 0 && (now - this.lastActivityAt) >= idleStaleMs;
  }

  /**
   * after-completion reap judge (spec §2.5): an "after-completion" handle whose distilled turn
   * has completed (no active turn, not pinned on a gate) becomes reap-eligible once its result is
   * either collected (completion returned by poll / full push) OR the post-completion grace idleStaleMs
   * has elapsed. INDEPENDENT of the IDLE_REAP option (else the default config never reclaims).
   */
  isReapEligible(now, idleStaleMs) {
    if (this.reapMode !== "after-completion") return false;
    if (this.session.activeTurnId != null || this.gatedPinned) return false;
    if (this.completedAt == null) return false; // never ran a turn to completion yet
    return this.collected || (now - this.completedAt) >= idleStaleMs;
  }

  // ---- accumulator (generalized: every turn feeds it) ------------------------

  /**
   * Finalize the in-flight turn's accumulator (called from _onEvent on TURN_COMPLETED, and
   * by ll_interrupt for a partial finalize in Task 6). Copies the LIVE accumulator
   * into lastFinalizedSnapshot (replacing the prior one). Reset now happens at
   * TURN_STARTED (see _onEvent), NOT here — this method only finalizes.
   */
  finalizeDistillTurn() {
    const live = this.liveAccumulator;
    this.lastFinalizedSnapshot = {
      text: live.messages.join("\n").trim(),
      from_turn: live.from_turn,
      tokens: live.tokens,
      errors: [...live.errors]
    };
  }

  /**
   * Block until the next accepted state transition or the attach window expires. Session is the
   * sole lifecycle acceptance source: this listener sees only events accepted and emitted by
   * CodexSession, never raw wire lifecycle. When a turn is already active, every completion/gate
   * transition is additionally bound to the captured expectedTurnId so stale turn events cannot
   * wake the waiter. The optional connectionDeath promise supplies the one non-session transition.
   */
  raceTurnCompletion(ms, { connectionDeath } = {}) {
    const expectedTurnId = this.session.activeTurnId;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let unsub = null;
      const race = { finish: null };
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        unsub?.();
        this._distillRaces.delete(race);
        resolve(outcome);
      };
      race.finish = finish;
      timer = setTimeout(() => finish({ change: "timeout", turnId: expectedTurnId }), ms);
      // NOT unref'd: ll_await deliberately blocks, so its bounded timer must keep the event loop
      // alive. Every accepted transition, connection death, and stop clears it through finish().
      unsub = this.session.onEvent((event) => {
        const eventTurnId = event.turnId ?? null;
        if (event.kind === EVENT.TURN_STARTED) {
          if (expectedTurnId == null || eventTurnId === expectedTurnId) finish({ change: "turn-started", turnId: eventTurnId });
          return;
        }
        if (expectedTurnId == null || eventTurnId !== expectedTurnId) return;
        if (event.kind === EVENT.TURN_COMPLETED) finish({ change: "turn-completed", turnId: expectedTurnId });
        else if (event.kind === EVENT.TURN_INTERRUPTED) finish({ change: "turn-interrupted", turnId: expectedTurnId });
        else if (event.kind === EVENT.REQUIRES_ACTION) finish({ change: "gate", turnId: expectedTurnId });
        else if (event.kind === EVENT.GATE_CLOSED) finish({ change: "gate-closed", turnId: expectedTurnId });
      });
      this._distillRaces.add(race);
      Promise.resolve(connectionDeath).then(() => {
        if (connectionDeath) finish({ change: "connection-dead", turnId: expectedTurnId });
      });

      // Miss-edge checks remain turn-bound. They cover a transition between the initial snapshot
      // and listener registration without accepting a stale event for a different turn.
      const activeTurnId = this.session.activeTurnId;
      if (expectedTurnId == null && activeTurnId != null) {
        finish({ change: "turn-started", turnId: activeTurnId });
        return;
      }
      if (expectedTurnId != null && activeTurnId !== expectedTurnId) {
        finish({ change: "turn-completed", turnId: expectedTurnId });
        return;
      }
      if (expectedTurnId != null && this.openGate && this.gates.get(this.openGate.gate_id)?.turnId === expectedTurnId) {
        finish({ change: "gate", turnId: expectedTurnId });
      }
    });
  }

  /** The finalized distilled snapshot, else a partial built from the live accumulator
   *  (for connection-death / interrupt tolerance — never lose the partial). */
  snapshotOrPartial() {
    if (this.lastFinalizedSnapshot) return { ...this.lastFinalizedSnapshot };
    const live = this.liveAccumulator;
    return { text: live.messages.join("\n").trim(), from_turn: live.from_turn, tokens: live.tokens, errors: [...live.errors] };
  }

  // ---- session -> buffer/gate map -------------------------------------------

  _onEvent(event) {
    if (event.kind === EVENT.REQUIRES_ACTION) {
      const stableId = `g${++this.gateSeq}`;
      const schema = projectSchema(event.actionType, event.raw);
      this.gates.set(stableId, {
        jsonrpcGateId: event.gateId,
        turnId: event.turnId ?? this.liveAccumulator.from_turn,
        actionType: event.actionType,
        prompt: event.prompt,
        schema,
        raw: event.raw
      });
      // Gate-yield (spec §2.4): the plugin NEVER auto-declines. PIN the gate (cancel the
      // session self-default timer so it never resolves to the safe default) and SURFACE it
      // via openGate + gatedPinned. gatedPinned exempts the watchdog (tier-1 gate-kill is
      // deleted; tier-2 skips a gated-pinned turn) so a background job waiting on a gate is
      // never interrupted — Claude/user answer it with ll_answer. Newest gate wins openGate.
      this.session.pinGate?.(event.gateId);
      this.gatedPinned = true;
      this.openGate = { gate_id: stableId, action: event.actionType, prompt: event.prompt, schema };
      this._push({ kind: "requires-action", category: CATEGORY.GATE, from_turn: event.turnId ?? this.liveAccumulator.from_turn, gate_id: stableId, action_type: event.actionType, prompt: event.prompt, schema });
      // Push AFTER the buffer write, best-effort — a nudge must never block/strand the
      // gate. Debounce by raw gate identity so the SAME gate re-emitted nudges once,
      // but a distinct 2nd gate in the same turn still nudges (per-gate, not per-handle).
      if (this.emitPush) {
        const key = event.gateId ?? stableId;
        if (!this._pushedGateKeys.has(key)) {
          this._pushedGateKeys.add(key);
          this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "gate", gate_id: stableId, turn: event.turnId ?? this.liveAccumulator.from_turn, action_type: event.actionType, prompt: event.prompt });
        }
      }
      return;
    }
    if (event.kind === EVENT.GATE_CLOSED) {
      this._closeGateByJsonrpcId(event.gateId);
      return;
    }
    // Lifecycle for an already-claimed turn is duplicate/late. Reject it before ANY turn-local
    // mutation: a post-timeout TURN_STARTED must not restart watchdog timing, and TURN_COMPLETED
    // must not finalize the active accumulator, clear background exemption, or stamp grace.
    if ((event.kind === EVENT.TURN_STARTED || event.kind === EVENT.TURN_COMPLETED) && event.turnId != null && this._terminalClaims.has(event.turnId)) return;

    // A TURN_COMPLETED for a different live accumulator is stale even if its old claim aged out of
    // the bounded window. The current turn remains authoritative; absorb the stale terminal whole.
    if (event.kind === EVENT.TURN_COMPLETED && event.turnId != null && this.liveAccumulator.from_turn != null && event.turnId !== this.liveAccumulator.from_turn) return;

    // Track turn lifetime for the watchdog. TURN_STARTED/COMPLETED are also in
    // BUFFERED_KINDS, so they still fall through to _push below.
    if (event.kind === EVENT.TURN_STARTED) {
      this.turnStartedAt = this._now();
      this._turnStalledFlag = false; // new turn -> allow a fresh turn-stalled notice
      this._pushedGateKeys.clear(); // new turn -> gate-nudge debounce resets (also bounds the set)
      // Session is the sole lifecycle acceptance source and emits only accepted starts. Consume that
      // decision directly; matching inject-pre-registered ownership remains idempotent.
      this.registerTurn(event.turnId);
    } else if (event.kind === EVENT.TURN_COMPLETED) {
      this.turnStartedAt = null;
      this._turnStalledFlag = false;
      this.completedAt = this._now(); // stamp for the after-completion reap grace (spec §2.5)
    } else if (event.kind === EVENT.TURN_INTERRUPTED) {
      // A successful interrupt is an accepted terminal transition but intentionally does not produce
      // a completion frame. Clear only turn-lifetime/debounce state; session already owns activeTurnId,
      // terminal registration, gate closure, and ll_await wakeup semantics.
      this.turnStartedAt = null;
      this._turnStalledFlag = false;
    }
    // ① 无条件累积(所有 turn)+ finalize:结论快照的输入位于 ingest gate 之前，因此入口过滤
    // text 也不会清空 completion。复位在 TURN_STARTED(上面)。
    const cat = categoryFor(event);
    if (cat === CATEGORY.TEXT) this.liveAccumulator.messages.push(event.text ?? "");
    else if (event.kind === EVENT.ERROR) this.liveAccumulator.errors.push(event.message ?? "codex error");
    else if (event.kind === EVENT.TOKEN_USAGE) this.liveAccumulator.tokens = { total: event.total ?? null, context_window: event.contextWindow ?? null };
    else if (event.kind === EVENT.TURN_COMPLETED) this.finalizeDistillTurn();

    // ② completion 的唯一正常生成入口。正常完成和 death-backstop 都必须经过
    // emitTerminalCompletion() 的 per-turn claim，先到者拥有唯一 ring 帧与可选 rich push。
    if (event.kind === EVENT.TURN_COMPLETED) {
      const snap = this.lastFinalizedSnapshot ?? this.snapshotOrPartial();
      const completion = {
        status: snap.errors?.length ? "completed-with-errors" : (event.status ?? "completed"),
        text: snap.text,
        tokens: snap.tokens,
        errors: snap.errors
      };
      if (!snap.text && this.turnMessageSeqs.length > 0) completion.message_refs = [...this.turnMessageSeqs];
      this.emitTerminalCompletion(snap.from_turn ?? event.turnId ?? null, completion);
      this.backgroundTurn = false;
    }

    // ③ 入口 gate:决定是否写原始 ring 事件。ITEM(富类别)现在可入 ring;未分类 item(delta
    // 已在 normalize 层排除)与既非 BUFFERED 又非 ITEM 的事件不入。completion 已在上面独立写入。
    if (event.kind !== EVENT.ITEM && !BUFFERED_KINDS.has(event.kind)) return;
    if (event.kind === EVENT.ITEM && cat == null) return; // 未分类 item 不入 ring
    if (!this._ingestAllows(cat)) return;
    const seq = this._push({ ...event, category: cat, ...(event.turnId == null && this.liveAccumulator.from_turn != null ? { from_turn: this.liveAccumulator.from_turn } : {}) });
    if (cat === CATEGORY.MESSAGE) this.turnMessageSeqs.push(seq);

    // ④ Unified push exit. Gate and completion retain their dedicated frames above; MESSAGE/TEXT
    // retain the body/truncation seam. Every other eligible category uses one presentation seam.
    // The decision happens only after this event receives its ring seq, so switching mode/categories
    // never scans or replays an older buffered event.
    if (!this.emitPush || !this._consumeAllows(cat)) return;
    if (event.kind === EVENT.MESSAGE) {
      this._emitBody(seq, event.text);
      return;
    }
    if (!this.pushBody) {
      this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: cat ?? event.kind, turn: event.turnId ?? this.liveAccumulator.from_turn });
      return;
    }
    if (this._emitEvent(seq, { ...event, category: cat, ...(event.turnId == null && this.liveAccumulator.from_turn != null ? { from_turn: this.liveAccumulator.from_turn } : {}) })) {
      this.pushedFullSeqs.add(seq);
    }
  }

  /**
   * Best-effort push of a wake-nudge payload via the manager's pushFn seam (P-D). Wrapped
   * so a synchronous throw (formatNudge / a mis-wired seam) can NEVER escape into the
   * event dispatch and stall buffer/poll/gate — the whole push path is a courtesy, not
   * load-bearing. pushFn null (no seam) is a silent no-op.
   */
  _emitNudge(payload) {
    if (!this.pushFn) return;
    try {
      this.pushFn(payload);
    } catch (error) {
      this.logger?.warn?.("push nudge failed (best-effort, ignored)", { handleId: this.handleId, error: String(error?.message ?? error) });
    }
  }

  /**
   * Claim and emit a turn's sole terminal completion. Both normal TURN_COMPLETED and the manager's
   * death-backstop call this seam, so a late source cannot create a second push or ring frame.
   * Returns the claimed ring seq, or null when another terminal source already won.
   */
  emitTerminalCompletion(turnId, fields = {}) {
    // Structural ownership guard: only the current accumulator turn may emit a terminal. This is
    // the correctness boundary for manager backstops after old bounded claims have been evicted;
    // the recent-claim window below is only duplicate absorption, never the exactly-once basis.
    if (turnId == null || turnId !== this.liveAccumulator.from_turn) return null;
    const claimKey = turnId;
    if (this._terminalClaims.has(claimKey)) return null;
    this._terminalClaims.add(claimKey);
    while (this._terminalClaims.size > TERMINAL_CLAIM_LIMIT) {
      this._terminalClaims.delete(this._terminalClaims.values().next().value);
    }
    const completion = {
      kind: "completion",
      category: CATEGORY.COMPLETION,
      status: fields.status ?? "completed",
      text: fields.text ?? "",
      tokens: fields.tokens ?? null,
      errors: fields.errors ?? [],
      from_turn: turnId,
      thread_id: this.threadId
    };
    if (Array.isArray(fields.message_refs) && fields.message_refs.length > 0) completion.message_refs = [...fields.message_refs];
    const completionSeq = this._push(completion);
    this.latestCompletionSeq = completionSeq;
    if (this.emitPush) {
      if (this.pushBody) {
        if (this._emitCompletion(completionSeq, completion)) {
          this.pushedFullSeqs.add(completionSeq);
          this.collectedCompletionSeq = completionSeq;
        }
      } else {
        // Signal-only push never acknowledges body delivery: retain the completion for ll_poll,
        // do not advance collection, and do not add its seq to full-push de-duplication.
        this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "turn-completed", turn: turnId });
      }
    }
    return completionSeq;
  }

  /** Unified presentation push for eligible events without a dedicated gate/body/completion frame. */
  _emitEvent(seq, event) {
    if (!this.eventFn) return false;
    try {
      return this.eventFn({ handle: this.handleId, thread_id: this.threadId, seq, ...event }) === true;
    } catch (error) {
      this.logger?.warn?.("event push failed (best-effort, retained for poll)", { handleId: this.handleId, error: String(error?.message ?? error) });
      return false;
    }
  }

  /** Rich completion push. A boolean true is the seam's explicit acknowledgement that the
   *  complete frame reached the channel handoff; only then may the caller de-duplicate poll. */
  _emitCompletion(seq, completion) {
    if (!this.completionFn) return false;
    try {
      return this.completionFn({
        handle: this.handleId,
        seq,
        ...completion
      }) === true;
    } catch (error) {
      this.logger?.warn?.("completion push failed (best-effort, retained for poll)", { handleId: this.handleId, error: String(error?.message ?? error) });
      return false;
    }
  }

  /** P1: best-effort body push. On a FULL (untruncated) delivery, record the seq so a
   *  later poll (e.g. to answer a gate) does not re-deliver it to the same inline
   *  consumer (MAJOR-1). A truncated push does NOT record -> poll supplies the full body. */
  _emitBody(seq, text) {
    if (!this.bodyFn) return;
    const full = String(text ?? "");
    const { text: content, truncated } = this.pushBody ? truncateUtf8(full, this.pushBodyMax) : { text: "", truncated: false };
    try {
      if (this.pushBody) {
        this.bodyFn({ handle: this.handleId, thread_id: this.threadId, reason: categoryFor({ kind: EVENT.MESSAGE, text: full }), seq, turn: this.liveAccumulator.from_turn, text: content, truncated });
        if (!truncated) this.pushedFullSeqs.add(seq);
      } else {
        this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "message" });
      }
    } catch (error) {
      this.logger?.warn?.("body push failed (best-effort, ignored)", { handleId: this.handleId, error: String(error?.message ?? error) });
    }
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
    return seq;
  }

  /** Entry (ingest) gate: may this category be WRITTEN to the ring? forced-core + null
   *  (synthetic ops events / a null already survived item item-3 filter) always pass;
   *  ingestCategories==null = 全收. */
  _ingestAllows(category) {
    if (category == null) return true;
    if (FORCED.has(category)) return true;
    return this.ingestCategories == null || this.ingestCategories.has(category);
  }

  /** Exit (consume) gate: may this ring event be READ OUT this poll? ⚠️ B2: category==null
   *  (stale/turn-stalled/dropped/near-cap ops events) ALWAYS passes — never swallow an ops
   *  alert. forced-core always passes; a rich category only when explicitly requested. */
  _consumeAllows(category, requested = this.categories) {
    if (category == null) return true;
    if (CONSUME_ALWAYS.has(category)) return true;
    return requested.has(category);
  }

  // ---- tool operations -------------------------------------------------------

  /** ll_send: inject. idle -> turn/start, running -> turn/steer. */
  async send(text) {
    this._touch();
    const wasRunning = this.session.activeTurnId != null;
    const result = await this.session.inject(text);
    if (result === INJECT_DEFERRED) {
      return { status: "deferred", detail: "codex is on a non-steerable turn (compact/review); retry after it completes." };
    }
    // Only idle->start establishes a new turn owner. A steer returns the same id and must not reset
    // the active accumulator or directed-message refs.
    if (!wasRunning && result != null) this.registerTurn(result);
    return { status: "ok", turn_id: result ?? null };
  }

  /**
   * ll_poll: drain new events since the cursor, prepend a dropped notice if
   * the ring overflowed, and re-surface every still-open gate (the gate map — not
   * the ring — is the answerability source of truth), skipping gates already in
   * this poll's fresh set to avoid duplication.
   */
  poll(categories) {
    this._touch();
    const requested = categories == null ? this.categories : new Set(categories);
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
    const fresh = this.buffer.filter((e) => e.seq > this.deliveredSeq && !this.pushedFullSeqs.has(e.seq));
    const freshGateIds = new Set();
    for (const e of fresh) {
      const { seq, ...rest } = e;
      // 出口 filter:强制核心 + 合成事件(category==null)恒通过;富类别仅当 requested。
      if (!this._consumeAllows(rest.category ?? null, requested)) continue;
      // Every ring event keeps its stable seq across the handle → manager → tools projection so
      // presentation can attribute text, lifecycle, completion, and directed messages uniformly.
      out.push({ seq, ...rest });
      if (rest.kind === "completion" && seq === this.latestCompletionSeq) this.collectedCompletionSeq = seq;
      if (rest.kind === "requires-action") freshGateIds.add(rest.gate_id);
    }
    // 游标推进对所有 fresh(含被出口 filter 跳过的)——已在 ring、seq 已过游标,不重投。此为「出口
    // filter 是每次调用的即时视图,不改投递进度」的取舍(spec §4.3;per-category 游标列 backlog)。
    this.deliveredSeq = this.seq;
    // prune pushedFullSeqs entries now behind the cursor (moot; next poll's seq>deliveredSeq already excludes them)
    for (const s of this.pushedFullSeqs) if (s <= this.deliveredSeq) this.pushedFullSeqs.delete(s);
    for (const [stableId, rec] of this.gates) {
      if (freshGateIds.has(stableId)) continue;
      out.push({ kind: "requires-action", category: CATEGORY.GATE, from_turn: rec.turnId, gate_id: stableId, action_type: rec.actionType, prompt: rec.prompt, schema: rec.schema, open: true });
    }
    return out;
  }

  /** Remove a gate by its session/raw id and recompute the public gate-yield projection. */
  _closeGateByJsonrpcId(jsonrpcGateId) {
    let closedStableId = null;
    for (const [stableId, rec] of this.gates) {
      if (rec.jsonrpcGateId !== jsonrpcGateId) continue;
      this.gates.delete(stableId);
      closedStableId = stableId;
      break;
    }
    // A gate may close before its buffered requires-action copy is polled. Remove that stale copy
    // so poll cannot resurrect an already unanswerable gate after the authoritative close event.
    if (closedStableId != null) this.buffer = this.buffer.filter((event) => !(event.kind === "requires-action" && event.gate_id === closedStableId));
    this._recomputeOpenGate();
  }

  /** Newest remaining gate is surfaced; pinning is true exactly while any gate remains. */
  _recomputeOpenGate() {
    const remaining = [...this.gates.entries()];
    const latest = remaining.at(-1);
    if (!latest) {
      this.openGate = null;
      this.gatedPinned = false;
      return;
    }
    const [stableId, rec] = latest;
    this.openGate = { gate_id: stableId, action: rec.actionType, prompt: rec.prompt, schema: rec.schema };
    this.gatedPinned = true;
  }

  /** ll_answer: resolve a held gate by its stable id, structurally. */
  answer(gateId, decision, input) {
    this._touch();
    const rec = this.gates.get(gateId);
    if (!rec) return { ok: false, reason: "unknown-gate" };
    const result = buildGateResult(rec.actionType, decision, input, rec.raw);
    // session.resolveGate emits GATE_CLOSED synchronously before resolving the server-request,
    // so successful answers use the same transition as timeout/interrupt/close. No double-clear.
    const ok = this.session.resolveGate(rec.jsonrpcGateId, result);
    if (!ok) {
      // Defensive repair for a gate that expired before gate-closed event support was observed.
      this._closeGateByJsonrpcId(rec.jsonrpcGateId);
      return { ok: false, reason: "expired" };
    }
    return { ok: true };
  }

  /** ll_interrupt: cancel the active turn, keep the thread. Finalizes an in-flight turn's
   *  accumulator to a PARTIAL snapshot + stamps completedAt so the state-change waiter observes
   *  the accepted interrupt and an after-completion handle becomes reap-eligible (AC15). Generalized
   *  (spec §5.1 Phase 2): ANY in-flight turn is finalized on interrupt, not just a spawned
   *  (formerly distillTurn-gated) one — the accumulator is now fed unconditionally. */
  interrupt() {
    this._touch();
    if (this.session.activeTurnId != null) {
      this.finalizeDistillTurn(); // partial snapshot from what accumulated so far
      this.completedAt = this._now();
    }
    // Interrupt is a turn-ending event: clear the per-turn background exemption. The session owns
    // lifecycle acceptance; successful interrupt changes activeTurnId and the waiter's miss-edge/death
    // paths observe it without a raw manager/handle lifecycle judgment.
    this.backgroundTurn = false;
    return this.session.interrupt();
  }

  /**
   * Watchdog tick (review P3/P6): called by the manager on a fixed interval with
   * the shared thresholds. Priority chain (gate-pin first — do NOT use independent ifs,
   * or a running+long+unpolled handle double-fires):
   *   tier-0  gated-pinned                       -> EXEMPT (gate-yield: never kill a job waiting on a gate; §2.4)
   *   tier-2  running + unattended + turn LONG   -> interrupt (+ stale:runaway)  [runaway/wedged upper bound; EXEMPT if a background (spawned) turn is in flight]
   *   tier-3  running + unattended + turn short  -> stale:unpolled notice only   [healthy turn self-completes]
   *   tier-4  running + attended  + turn LONG    -> turn-stalled notice only     [long turn is legit; driver decides]
   *   tier-5  idle + detached + un-touched long  -> stale:idle notice only       [idle-GC; manager does opt-in reap, exempts keepAlive]
   * "unattended" = idle past stalePollMs since the last tool interaction (_touch).
   * SEAM-5: the in-flight tier-2 exemption is bound to `backgroundTurn || gatedPinned` (a
   * spawned turn nobody is polling / a pinned gate), NOT `keepAlive` — keepAlive now governs
   * only idle-reap. A keep_alive handle running a long UNATTENDED RAW turn is no longer
   * tier-2 exempt (an unattended runaway raw turn should still be bounded); an unattended
   * SPAWNED (backgroundTurn) turn IS exempt — nobody is around to attend it by design.
   * Purely local reads; the actual interrupt is fire-and-forget with a timeout and
   * only flips the interrupt debounce on success (so a failed interrupt retries).
   */
  watchdogTick(now, { stalePollMs, turnStalledMs, idleStaleMs } = {}) {
    if (this.closed) return;
    const idle = now - this.lastActivityAt;
    const unattended = idle >= stalePollMs;
    const running = this.session.activeTurnId != null;
    const turnAge = this.turnStartedAt != null ? now - this.turnStartedAt : null;
    const turnLong = turnAge != null && turnAge >= turnStalledMs;
    // tier-0 gate-yield (spec §2.4): a pinned gate is NEVER auto-declined/interrupted by the
    // watchdog — Claude/user answers it. The old tier-1 "unattended gate -> reject+interrupt"
    // gate-kill is DELETED. A pinned handle is fully exempt from watchdog action.
    if (this.gatedPinned) return;
    const inFlightExempt = this.backgroundTurn || this.gatedPinned; // SEAM-5 (gatedPinned already returned)
    if (running && unattended && turnLong && !inFlightExempt) {
      if (!this._staleInterruptedFlag && !this._interruptInFlight) {
        void this._watchdogInterrupt("runaway", { idle_ms: idle, turn_ms: turnAge });
      }
      return;
    }
    if (running && unattended) {
      // Healthy but unpolled: notice only — the turn will complete on its own and
      // self-bound; auto-interrupting here would discard in-progress billed work.
      // (Also the fall-through for a distilled-turn long-unattended turn: notice, no kill.)
      if (!this._staleNotifiedFlag) {
        this._staleNotifiedFlag = true;
        this._push({ kind: "stale", reason: "unpolled", idle_ms: idle, turn_ms: turnAge ?? undefined });
      }
      return;
    }
    if (running && turnLong) {
      // Attended (recently touched) but the turn is running very long — a heads-up,
      // not an interrupt (a long turn can be legitimate; the driver decides).
      if (!this._turnStalledFlag) {
        this._turnStalledFlag = true;
        this._push({ kind: "turn-stalled", turn_ms: turnAge });
      }
      return;
    }
    if (idleStaleMs != null && this.isIdleStale(now, idleStaleMs)) {
      // Idle + detached + un-touched past the threshold — a notice (idle-GC is
      // notice-only here; the manager does opt-in reaping and exempts keepAlive).
      if (!this._idleNotifiedFlag) {
        this._idleNotifiedFlag = true;
        this._push({ kind: "stale", reason: "idle", idle_ms: idle });
      }
      return;
    }
  }

  /**
   * Fire-and-forget the watchdog's stale interrupt with a bounded timeout (S2), and
   * ONLY flip the interrupt debounce + push the explanatory `stale` notice on
   * success (C3/A). A failure (incl. timeout on a dead transport) is warned and
   * leaves the flag unset so the next tick retries — a single failed interrupt must
   * never permanently disarm the watchdog. The stale push is gated by the interrupt
   * flag (not _staleNotifiedFlag) so an escalation from tier-3 still surfaces `reason`.
   */
  async _watchdogInterrupt(reason, meta) {
    if (this._interruptInFlight) return;
    this._interruptInFlight = true;
    try {
      await this._interruptWithTimeout();
      this._staleInterruptedFlag = true;
      this._push({ kind: "stale", reason, ...meta });
    } catch (error) {
      this.logger?.warn?.("watchdog interrupt failed; will retry next tick", {
        handleId: this.handleId,
        reason,
        error: String(error?.message ?? error)
      });
      // leave _staleInterruptedFlag false -> retry next tick (C3)
    } finally {
      this._interruptInFlight = false;
    }
  }

  /** session.interrupt() raced against a timeout so a dead transport can't hang it. */
  _interruptWithTimeout(ms = WATCHDOG_INTERRUPT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("interrupt timed out")), ms);
      timer.unref?.();
      Promise.resolve(this.session.interrupt()).then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); }
      );
    });
  }

  /**
   * ll_stop (handle side): best-effort interrupt (so a mid-turn stop doesn't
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
    // Resolve any in-flight ll_await state-change wait so a stopped handle never strands it.
    for (const race of [...this._distillRaces]) race.finish({ change: "stopped", turnId: this.session.activeTurnId });
    // Run background spawn cleanups (private completion listener + death-backstop timer).
    for (const fn of this._bgCleanups.splice(0)) { try { fn(); } catch { /* best-effort */ } }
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

/** Truncate to a UTF-8 byte ceiling without cutting a multibyte code point. */
function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let used = 0;
  let out = "";
  for (const codePoint of text) {
    const bytes = Buffer.byteLength(codePoint, "utf8");
    if (used + bytes > maxBytes) break;
    out += codePoint;
    used += bytes;
  }
  return { text: out, truncated: true };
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
