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
import { EVENT, ACTION, CATEGORY, categoryFor } from "../codex/events.mjs";
import { INJECT_DEFERRED } from "../codex/session.mjs";
import { approvalResult, permissionsResult, userInputResult, elicitationResult } from "../codex/protocol.mjs";

// Forced-core categories: message/error/gate pass BOTH filter layers (ingest + consume)
// unconditionally — a filter can never drop the model's answer, an error, or an approval gate.
const FORCED = new Set([CATEGORY.MESSAGE, CATEGORY.ERROR, CATEGORY.GATE]);
// Categories ALWAYS delivered by poll regardless of the requested set: forced-core PLUS
// lifecycle (turn boundaries / token pressure / compaction). Lifecycle is control-plane the
// driver always needs (it's how you learn a turn completed), NOT verbose opt-in content — only
// the truly RICH categories (reasoning/command/file-change/mcp-tool/plan) are gated by
// poll(categories). (Ingest can still filter lifecycle OUT of the ring for a message-only handle;
// this is the CONSUME axis — of what IS in the ring, lifecycle always surfaces.)
const CONSUME_ALWAYS = new Set([...FORCED, CATEGORY.LIFECYCLE]);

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
  constructor(session, { handleId, maxBuffered = DEFAULT_MAX_BUFFERED, logger, now = () => Date.now(), keepAlive = false, reapMode = null, emitPush = false, pushFn = null, pushBody = true, pushBodyMax = 2048, pushFilter = "tagged", bodyFn = null, ingestCategories = null, pushCategories = null } = {}) {
    this.session = session;
    this.handleId = handleId ?? null;
    this.maxBuffered = maxBuffered;
    this.logger = logger ?? null;
    this._now = now; // injectable clock ($0 watchdog tests)
    // keepAlive: this handle is intentionally kept (a keep-alive detach for later
    // re-dispatch, or a keep_alive codex_spawn) — the watchdog must NOT auto-reap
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
    // Body-push (P1): when emitPush is on, EACH completed agentMessage (subject to
    // _filterAllows) fires a best-effort push carrying the codex body itself (not just
    // a wake-nudge), truncated at pushBodyMax. pushBody=false downgrades to a nudge.
    this.pushBody = pushBody !== false;
    this.pushBodyMax = pushBodyMax;
    this.pushFilter = pushFilter;
    this.bodyFn = bodyFn ?? null;
    this.pushedFullSeqs = new Set(); // seqs fully delivered via body-push (poll skips them)

    // ---- dual-layer ring filter (Phase 3) -----------------------------------
    // ingestCategories (null = 全收): the ENTRY axis — a rich item is only WRITTEN to the ring
    // if its category is allowed here. Forced-core (message/error/gate) + synthetic (null) always
    // pass. pushCategories: an independent PUSH axis (reserved for category-driven server push,
    // default empty = no rich category pushes). Both stored as Sets for O(1) membership.
    this.ingestCategories = ingestCategories == null ? null : new Set(ingestCategories); // null = 全收
    this.pushCategories = new Set(pushCategories ?? []); // 默认空 = 类别不推

    // ---- distill accumulator (codex_spawn -> codex_await) --------------------
    // Two storage slots so a re-armed turn never destroys the prior result:
    //   liveAccumulator      — reset on each TURN_STARTED; collects the CURRENT turn (ANY turn,
    //                          not just a codex_spawn one — the accumulator is now generalized so
    //                          `await`/`snapshotOrPartial` have a non-empty basis for any in-flight
    //                          turn, spec §5.1 Phase 2)
    //   lastFinalizedSnapshot — replaced only on TURN_COMPLETED; what codex_await reads
    this.liveAccumulator = { messages: [], errors: [], tokens: null, from_turn: null };
    this.lastFinalizedSnapshot = null;
    // collected: set true ONLY when codex_await returns a finalized snapshot (SEAM-2);
    // a running/gated/idle return must NOT set it (else a subagent pull would let an
    // uncollected result get reaped + skip-persisted). Task 6 reads it for idle-GC.
    this.collected = false;
    // openGate: the current pinned gate surfaced to Claude ({gate_id, action, prompt, schema}),
    // or null. gatedPinned: this handle is holding a pinned (never-auto-declined) gate —
    // exempts the watchdog (gate-yield, spec §2.4). Both cleared when the gate is answered.
    this.openGate = null;
    this.gatedPinned = false;
    // Active codex_await races on this handle — a private TURN_COMPLETED listener + timer
    // per in-flight await (spec §2.2 H1: NEVER waitForIdle, so no _idleWaiter leak). stop()
    // resolves them to "running" so a pending await can never strand.
    this._distillRaces = new Set();
    // Background spawn machinery cleanups (private TURN_COMPLETED listener + death-backstop
    // timer, registered by manager.spawn). stop()/teardown runs them so a stopped handle
    // leaves no dangling timer/listener.
    this._bgCleanups = [];
    // suppressNudge: PER-TURN flag — a codex_spawn handle's completion is delivered by the
    // manager's RICH completion frame (distilled result), so the handle must NOT also emit
    // its generic "turn-completed — codex_poll" nudge (would double-push). Set by
    // manager.spawn at inject time; cleared on TURN_COMPLETED (so the NEXT raw turn on the
    // same handle nudges normally again).
    this.suppressNudge = false;
    // backgroundTurn: PER-TURN flag — this turn was injected by a non-interactive spawn (no
    // driver polling it), so it must be EXEMPT from the watchdog's tier-2 "unattended runaway"
    // interrupt (an unattended billed background turn should not be killed for being
    // unattended — that's the point of spawn). Set alongside suppressNudge by manager.spawn;
    // cleared on TURN_COMPLETED/interrupt (SEAM-5, formerly gated on distillTurn).
    this.backgroundTurn = false;
    // reapMode governs idle-GC (spec §2.5, SEAM-5): "after-completion" (default codex_spawn) is
    // reaped after its distilled turn completes INDEPENDENT of the IDLE_REAP option; "until-stop"
    // (keep_alive) is kept until codex_stop. null = a plain codex_start handle (idle-reap via the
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

  /**
   * A neutral snapshot of this handle for codex_list — status is GATE-FIRST (an open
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
   * either collected (codex_await returned the snapshot) OR the post-completion grace idleStaleMs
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
   * by codex_interrupt for a partial finalize in Task 6). Copies the LIVE accumulator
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
   * Race an in-flight distilled turn's completion against an attach window (codex_await,
   * spec §2.2 H1). Resolves (NEVER rejects, so no unhandledRejection):
   *   "completed" — TURN_COMPLETED landed (snapshot finalized by _onEvent);
   *   "gated"     — a gate got pinned (openGate set) while waiting (Task 4 wiring);
   *   "running"   — the window elapsed with the turn still in flight.
   * Uses a PRIVATE session.onEvent subscription + a real setTimeout — deliberately NOT
   * session.waitForIdle (whose non-unref timer + reject-on-close would strand/throw). The
   * race is registered on the handle so stop()/teardown resolves it to "running".
   */
  raceTurnCompletion(ms) {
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
      timer = setTimeout(() => finish("running"), ms);
      // NOT unref'd: codex_await is a DELIBERATELY blocking call — its window timer must
      // keep the event loop alive to deliver the "running" result; it is always cleared
      // on resolve (completion/gate/timeout) and by stop(). (Contrast the unref'd
      // watchdog-interrupt timer, a background safety race.)
      unsub = this.session.onEvent((e) => {
        if (e.kind === EVENT.TURN_COMPLETED) finish("completed");
        else if (this.openGate) finish("gated");
      });
      this._distillRaces.add(race);
      // 防丢边(spec §5.2):只认 activeTurnId==null,绝不加 `|| lastFinalizedSnapshot`(跨 turn 存活会误返陈旧结论,M1)
      if (this.session.activeTurnId == null) { finish("completed"); return; }
      // If a gate is ALREADY pinned when we start racing, yield immediately.
      if (this.openGate) finish("gated");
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
        actionType: event.actionType,
        prompt: event.prompt,
        schema,
        raw: event.raw
      });
      // Gate-yield (spec §2.4): the plugin NEVER auto-declines. PIN the gate (cancel the
      // session self-default timer so it never resolves to the safe default) and SURFACE it
      // via openGate + gatedPinned. gatedPinned exempts the watchdog (tier-1 gate-kill is
      // deleted; tier-2 skips a gated-pinned turn) so a background job waiting on a gate is
      // never interrupted — Claude/user answer it with codex_answer. Newest gate wins openGate.
      this.session.pinGate?.(event.gateId);
      this.gatedPinned = true;
      this.openGate = { gate_id: stableId, action: event.actionType, prompt: event.prompt, schema };
      this._push({ kind: "requires-action", gate_id: stableId, action_type: event.actionType, prompt: event.prompt, schema });
      // Push AFTER the buffer write, best-effort — a nudge must never block/strand the
      // gate. Debounce by raw gate identity so the SAME gate re-emitted nudges once,
      // but a distinct 2nd gate in the same turn still nudges (per-gate, not per-handle).
      if (this.emitPush) {
        const key = event.gateId ?? stableId;
        if (!this._pushedGateKeys.has(key)) {
          this._pushedGateKeys.add(key);
          this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "gate", gate_id: stableId, action_type: event.actionType, prompt: event.prompt });
        }
      }
      return;
    }
    // Track turn lifetime for the watchdog. TURN_STARTED/COMPLETED are also in
    // BUFFERED_KINDS, so they still fall through to _push below.
    if (event.kind === EVENT.TURN_STARTED) {
      this.turnStartedAt = this._now();
      this._turnStalledFlag = false; // new turn -> allow a fresh turn-stalled notice
      this._pushedGateKeys.clear(); // new turn -> gate-nudge debounce resets (also bounds the set)
      // 累积器每 turn 复位(取代旧 armDistillTurn 的复位职责;泛化后 ANY turn — raw or
      // spawned — gets a fresh accumulator basis, spec §5.1 Phase 2).
      this.liveAccumulator = { messages: [], errors: [], tokens: null, from_turn: event.turnId ?? null };
    } else if (event.kind === EVENT.TURN_COMPLETED) {
      this.turnStartedAt = null;
      this._turnStalledFlag = false;
      this.completedAt = this._now(); // stamp for the after-completion reap grace (spec §2.5)
    }
    // ① 无条件累积(所有 turn)+ finalize:喂 await 的结论快照。复位在 TURN_STARTED(上面)。折叠门
    // 已删除(distillTurn 三重开关拆解之一,spec §5.1)——ring buffer 写入本就从不依赖它(AC17)。
    if (event.kind === EVENT.MESSAGE) this.liveAccumulator.messages.push(event.text ?? "");
    else if (event.kind === EVENT.ERROR) this.liveAccumulator.errors.push(event.message ?? "codex error");
    else if (event.kind === EVENT.TOKEN_USAGE) this.liveAccumulator.tokens = { total: event.total ?? null, context_window: event.contextWindow ?? null };
    else if (event.kind === EVENT.TURN_COMPLETED) this.finalizeDistillTurn();

    // ② turn-completed nudge + per-turn 标记复位。⚠️ 必须在入口 gate 早 return 之前 —— TURN_COMPLETED
    // 的 nudge/复位不依赖 _push/seq;若 ingestCategories 排除 lifecycle 而被 gate 早 return 掉,nudge 不
    // 发、suppressNudge/backgroundTurn 会粘到下一轮(M2)。nudge 一次(suppressNudge 由 manager.spawn 设,
    // spawn 的完成由 manager richer frame 递送);复位同源(SEAM-5 backgroundTurn watchdog tier-2 豁免不跨 turn)。
    if (event.kind === EVENT.TURN_COMPLETED && this.emitPush && !this.suppressNudge) {
      this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "turn-completed" });
    }
    if (event.kind === EVENT.TURN_COMPLETED) { this.suppressNudge = false; this.backgroundTurn = false; }

    // ③ 入口 gate:决定是否写 ring。ITEM(富类别)现在可入 ring;未分类 item(delta 已在 normalize 层排除)
    // 与既非 BUFFERED 又非 ITEM 的事件不入。forced-core + 允许类别通过;ring 事件携 category 供出口 filter。
    const cat = categoryFor(event);
    if (event.kind !== EVENT.ITEM && !BUFFERED_KINDS.has(event.kind)) return;
    if (event.kind === EVENT.ITEM && cat == null) return; // 未分类 item 不入 ring
    if (!this._ingestAllows(cat)) return;
    this._push({ ...event, category: cat });

    // ④ body-push(MESSAGE):⚠️ 必须在 _push 之后 —— 它读 this.seq(_push 预增的那个 seq)记
    // pushedFullSeqs 做 poll 去重。MESSAGE 是 forced-core、恒过入口 gate,故 _push 一定执行、到得了这里
    // (否则 seq 指向上一事件 → poll 对同一 body 重复投递,正是 _emitBody 当初要修的回归)。
    if (event.kind === EVENT.MESSAGE && this.emitPush && this._filterAllows(event.text)) {
      this._emitBody(this.seq, event.text);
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

  /** P2: which agentMessages push. all -> every one; tagged -> only sentinel-prefixed;
   *  gated-only -> none (gate still nudges). */
  _filterAllows(text) {
    if (this.pushFilter === "all") return true;
    if (this.pushFilter === "tagged") return hasSentinel(text);
    return false; // gated-only
  }

  /** P1: best-effort body push. On a FULL (untruncated) delivery, record the seq so a
   *  later poll (e.g. to answer a gate) does not re-deliver it to the same inline
   *  consumer (MAJOR-1). A truncated push does NOT record -> poll supplies the full body. */
  _emitBody(seq, text) {
    if (!this.bodyFn) return;
    const full = String(text ?? "");
    const truncated = this.pushBody && full.length > this.pushBodyMax;
    const content = this.pushBody ? (truncated ? full.slice(0, this.pushBodyMax) : full) : "";
    try {
      if (this.pushBody) {
        this.bodyFn({ handle: this.handleId, thread_id: this.threadId, reason: "message", seq, text: content, truncated });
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
  _consumeAllows(category, requested) {
    if (category == null) return true;
    if (CONSUME_ALWAYS.has(category)) return true;
    return requested.has(category);
  }

  // ---- tool operations -------------------------------------------------------

  /** codex_send: inject. idle -> turn/start, running -> turn/steer. */
  async send(text) {
    this._touch();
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
  poll(categories = []) {
    this._touch();
    const requested = new Set(categories);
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
      out.push(rest);
      if (rest.kind === "requires-action") freshGateIds.add(rest.gate_id);
    }
    // 游标推进对所有 fresh(含被出口 filter 跳过的)——已在 ring、seq 已过游标,不重投。此为「出口
    // filter 是每次调用的即时视图,不改投递进度」的取舍(spec §4.3;per-category 游标列 backlog)。
    this.deliveredSeq = this.seq;
    // prune pushedFullSeqs entries now behind the cursor (moot; next poll's seq>deliveredSeq already excludes them)
    for (const s of this.pushedFullSeqs) if (s <= this.deliveredSeq) this.pushedFullSeqs.delete(s);
    for (const [stableId, rec] of this.gates) {
      if (freshGateIds.has(stableId)) continue;
      out.push({ kind: "requires-action", gate_id: stableId, action_type: rec.actionType, prompt: rec.prompt, schema: rec.schema, open: true });
    }
    return out;
  }

  /** codex_answer: resolve a held gate by its stable id, structurally. */
  answer(gateId, decision, input) {
    this._touch();
    const rec = this.gates.get(gateId);
    if (!rec) return { ok: false, reason: "unknown-gate" };
    this.gates.delete(gateId);
    // Gate-yield bookkeeping: if this was the surfaced/pinned gate, clear it. gatedPinned
    // stays true only while some gate is still held (a distinct 2nd gate in the same turn).
    if (this.openGate?.gate_id === gateId) this.openGate = null;
    if (this.gates.size === 0) this.gatedPinned = false;
    const result = buildGateResult(rec.actionType, decision, input, rec.raw);
    const ok = this.session.resolveGate(rec.jsonrpcGateId, result);
    // resolveGate returns false if the gate already self-defaulted (timeout) or
    // the thread was torn down — report it, never a silent no-op / hung call.
    if (!ok) return { ok: false, reason: "expired" };
    return { ok: true };
  }

  /** codex_interrupt: cancel the active turn, keep the thread. Finalizes an in-flight turn's
   *  accumulator to a PARTIAL snapshot + stamps completedAt so codex_await isn't stuck on
   *  "running" and an after-completion handle becomes reap-eligible (AC15). Generalized
   *  (spec §5.1 Phase 2): ANY in-flight turn is finalized on interrupt, not just a spawned
   *  (formerly distillTurn-gated) one — the accumulator is now fed unconditionally. */
  interrupt() {
    this._touch();
    if (this.session.activeTurnId != null) {
      this.finalizeDistillTurn(); // partial snapshot from what accumulated so far
      this.completedAt = this._now();
    }
    // Interrupt is a turn-ending event: clear the PER-TURN flags (else a background/
    // suppressed flag leaks into a later reused turn's watchdog tier-2 exemption /
    // nudge suppression — same reset the TURN_COMPLETED path does) and resolve any
    // in-flight codex_await race with the just-finalized partial (the generalized
    // await keys activeTurnId, which session.interrupt() clears below).
    this.suppressNudge = false;
    this.backgroundTurn = false;
    for (const race of [...this._distillRaces]) race.finish("completed");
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
    // Resolve any in-flight codex_await race to "running" so a pending await never
    // strands on a stopped handle (AC5 — private listener, no rejection).
    for (const race of [...this._distillRaces]) race.finish("running");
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

// The tag a codex agentMessage prefixes to opt itself INTO a body-push under the
// default `tagged` filter (P2). A message the codex worker means for the driver's
// eyes leads with this sentinel; untagged chatter only nudges (poll for the rest).
export const CLAUDE_SENTINEL = "⟦to-claude⟧";
export function hasSentinel(text) { return String(text ?? "").trimStart().startsWith(CLAUDE_SENTINEL); }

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
