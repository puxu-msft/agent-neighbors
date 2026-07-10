import { randomUUID } from "node:crypto";
import { RequestError } from "@agentclientprotocol/sdk";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { Pushable } from "./pushable.ts";
import { reduce } from "./reducer/reduce.ts";
import { resetTurnScratch, type SessionState } from "./reducer/state.ts";
import { toResponseUsage } from "./reducer/usage.ts";
import { applyReduceResult } from "./turn.ts";
import type { SdkMessage, SdkUserMessage, TurnOutcome } from "./reducer/types.ts";
import type { MessageIndex, MessageIndexEntry } from "./reducer/rewind.ts";
import type { TurnConnection } from "./turn.ts";
import type { ResolvePermission } from "./driver/types.ts";

/** Error surfaced when a prompt/cancel/etc. hits a session whose SDK query stream
 *  has permanently ended (husk). The client must start a fresh session. */
export const SESSION_ENDED_MESSAGE = "The session has ended. Please start a new session.";

/** Absolute floor (from the first cancel of a turn) before the force-cancel
 *  backstop aborts the wedged consumer so `prompt()` still resolves (issue #680). */
export const DEFAULT_FORCE_CANCEL_GRACE_MS = 30_000;

/**
 * The subset of the SDK `Query` (sdk.d.ts:2182 `Query extends AsyncGenerator`) the
 * long-lived consumer uses. The real query comes from `sdk.query({ prompt: <async
 * iterable> })` (control methods exist ONLY for an async-iterable prompt); the
 * contract tests inject a programmable fake with the same surface.
 */
export interface LongLivedQuery {
  next(): Promise<IteratorResult<SdkMessage, void>>;
  /** Ask the SDK to stop the in-flight turn (yields a trailing idle when healthy). */
  interrupt(): Promise<void>;
  /** Switch the model on the live query — affects the NEXT turn (Phase E). */
  setModel(model?: string): Promise<void>;
  /** Permanently close the query + terminate the subprocess. Not revivable. */
  close(): void;
  /** Resolves once the SDK has initialized (resume-not-found rejects here). */
  initializationResult(): Promise<unknown>;
}

/** Everything the {@link QueryFactory} needs to create a session's long-lived query. */
export interface CreateQueryParams {
  /** The streaming input the SDK drains; prompts are pushed onto it. */
  input: AsyncIterable<SdkUserMessage>;
  cwd: string;
  /** The unified session id (ACP id == SDK id, R1). */
  sessionId: string;
  /** True only on the FIRST creation of a BRAND-NEW session's query: set
   *  `options.sessionId` (R1). False for an adopted/resumed/forked session's first
   *  query and for every recreation (in-place rewind) → resume instead. */
  firstCreate: boolean;
  /** The SDK session id to resume (undefined only on a brand-new first create). */
  resume: string | undefined;
  /** gap-8 in-place-rewind truncation point, applied at query creation. */
  resumeSessionAt: string | undefined;
  /** The model to start this query with (Phase E setModel hold-pending / last-known);
   *  undefined → the SDK default. Applied as `options.model` at creation. */
  model: string | undefined;
  canUseTool: ResolvePermission;
  abort: AbortController;
  /** Per-session env for the SDK's `options.env` — carries `CLAUDE_CONFIG_DIR` +
   *  intercom namespace to isolate this session's `claude` (server mode). Undefined
   *  in stdio → the SDK inherits the process env (behaviour-preserving). */
  env?: Record<string, string | undefined>;
  /** Reconciliation: forward the SDK-reported `session_id` from the first
   *  `system:init` so the owner can update its record for later fork/backfill,
   *  and the runtime can resume by the reconciled id on recreation. */
  onSessionId?: (id: string) => void;
  /** Phase E: forward the available model list from the first query's
   *  `initializationResult()` (known only after the first spawn, D6) so the manager
   *  can advertise the "model" config option late (A2 advertise-after-first-init). */
  onModelsAvailable?: (models: ModelInfo[]) => void;
}

/**
 * Creates the long-lived query for a session — injectable so the contract tests
 * drive the consumer against a programmable fake with no live `claude`. The real
 * factory builds `sdk.query({ prompt: input, options })` with
 * `extraArgs:{"replay-user-messages":""}` + `includePartialMessages`, awaits
 * `initializationResult()` (mapping resume-not-found → `resourceNotFound`), and
 * returns the {@link LongLivedQuery}.
 */
export type QueryFactory = (params: CreateQueryParams) => Promise<LongLivedQuery>;

/** One in-flight `prompt()`. The persistent consumer settles its deferred when the
 *  turn's outcome is known; `submit()` itself holds no loop. The explicit A1 state
 *  machine: `queued` (pushed, echo not yet seen or another turn active) → `active`
 *  (its echo arrived + it owns output) → `settled` (deferred resolved/rejected). At
 *  most one `active` turn; a `result` has exactly one owner (the active turn); an
 *  orphan is a `result` with no owner. */
interface Turn {
  /** uuid stamped on the pushed user message; the SDK echoes it back (via
   *  `--replay-user-messages`) so the consumer can correlate output to this turn. */
  promptUuid: string;
  /** A1 explicit state. `queued` at push; `active` when its echo activates it;
   *  `settled` once its deferred resolves/rejects. */
  state: "queued" | "active" | "settled";
  /** Set once resolved/rejected so a turn never settles twice (idle + result +
   *  stream-end can all race); `settleActive` is idempotent on it. Mirrors
   *  `state === "settled"`. */
  settled: boolean;
  resolve: (r: TurnOutcome) => void;
  reject: (e: unknown) => void;
}

export interface SessionRuntimeDeps {
  sessionId: string;
  cwd: string;
  connection: TurnConnection;
  /** The ONE per-session reducer state (reused across turns; scratch reset on
   *  activation via `resetTurnScratch`). */
  state: SessionState;
  /** The rich per-session id index (gap-8 "record all the ids"); user uuids are
   *  recorded live from the echo, assistant uuids mirror `state.messageIdToUuid`. */
  index: MessageIndex;
  createQuery: QueryFactory;
  canUseTool: ResolvePermission;
  /** Per-session env injected into EVERY query creation (isolation: CLAUDE_CONFIG_DIR
   *  + intercom namespace); undefined = inherit the process env (stdio). */
  env?: Record<string, string | undefined>;
  /** The SDK session id to resume on the FIRST query (HIGH-1): set for an
   *  adopted/resumed/forked session (its `sdkSessionId` is already known), undefined
   *  for a brand-new session (which CREATEs with `options.sessionId`, R1). */
  resume?: string;
  /** Called when the owner should reconcile the SDK-reported `session_id` (for
   *  later fork/backfill). */
  onSessionId?: (id: string) => void;
  /** Called with the available model list once the first query initializes (Phase E
   *  A2: late model advertisement — the list is known only after the first spawn, D6). */
  onModelsAvailable?: (models: ModelInfo[]) => void;
  /** Called when the session is evicted (process death) so the owner drops it. */
  onEvicted?: () => void;
  /** Test seam: shrink the force-cancel grace so the backstop is assertable. */
  forceCancelGraceMs?: number;
}

/** The long-lived per-session runtime: owns one `query()`, a streaming input, and
 *  the persistent consumer. `submit` pushes a prompt + awaits its settle. */
export interface SessionRuntime {
  /** Push a prompt + await its turn's settle. `opts.resumeAt` arms an in-place
   *  rewind: the query is RECREATED at that truncation point before the prompt runs.
   *  `opts.interrupt` (Phase E B4 forced interrupt-and-redirect): interrupt the current
   *  turn NOW (don't wait for a tool-use boundary) — it settles `cancelled` via the
   *  user-cancel path — then push this prompt as the next turn. */
  submit(
    promptText: string,
    opts?: { resumeAt?: string; interrupt?: boolean },
  ): Promise<TurnOutcome>;
  cancel(): Promise<void>;
  /** Switch the model for subsequent turns (Phase E). Before the first query exists
   *  it is held pending (applied as `options.model` at the first create); with a live
   *  query it delegates to `query.setModel` (affects the NEXT turn). A husk rejects. */
  setModel(model?: string): Promise<void>;
  teardown(): Promise<void>;
  /** A husk whose stream has ended (queryClosed) — every entry rejects. */
  isClosed(): boolean;
  /** True while a turn's deferred is unsettled — D3 serializes turns (R4). */
  isBusy(): boolean;
}

export function createSessionRuntime(deps: SessionRuntimeDeps): SessionRuntime {
  const { sessionId, cwd, connection, state, index, createQuery, canUseTool } = deps;
  const forceCancelGraceMs = deps.forceCancelGraceMs ?? DEFAULT_FORCE_CANCEL_GRACE_MS;

  /** The streaming input the SDK drains. A FRESH one is swapped in on each
   *  in-place-rewind recreation (the stock builds a new Pushable per createSession,
   *  acp-agent.ts:2981) — reusing one across two live queries would double-drain it
   *  (Pushable's iterators share one queue), so `input` is mutable. */
  let input = new Pushable<SdkUserMessage>();
  /** The SDK abort signal — aborted only on explicit teardown (kills the subprocess). */
  const abortController = new AbortController();

  let query: LongLivedQuery | undefined;
  let consumer: Promise<void> | undefined;
  /** True only for a brand-new session's first query (→ set `options.sessionId`, R1);
   *  false for an adopted/resumed/forked session's first query and every recreation
   *  (→ resume). Seeded from `deps.resume` (HIGH-1). */
  let firstCreate = deps.resume === undefined;
  /** The SDK-reported session id, reconciled from the first `system:init`; recreation
   *  resumes by this (graceful degradation vs the immutable ACP id). */
  let reconciledSessionId: string | undefined = deps.resume;
  /** Set while an in-place-rewind recreation is quiescing the old consumer, so the
   *  abort branch EXITS the old loop instead of re-arming (else "abort + await
   *  consumer" DEADLOCKS, plan C1). */
  let quiescing = false;

  let turnQueue: Turn[] = [];
  let activeTurn: Turn | null = null;
  let cancelled = false;
  let queryClosed = false;
  /** The single source of truth for the session's model (Phase E setModel). Set by
   *  `setModel` (BOTH before the first query — held pending — AND mid-session, so
   *  recreation never reverts to a stale value); passed as `options.model` at every
   *  `createQuery` (first create + recreation). Undefined → the SDK default. */
  let currentModel: string | undefined;
  /** True once the model list has been forwarded (A2 late advertisement) — set on the
   *  FIRST spawn of this runtime regardless of brand-new-vs-adopted, so a recreation
   *  (in-place rewind) does not re-advertise. Decoupled from `firstCreate` (which is
   *  false for adopted sessions → would never advertise on reconnect). */
  let modelsForwarded = false;
  /** Results to skip (don't attribute to any turn) — a cancelled turn's SDK work
   *  still emits a terminal `result` after the turn settled "cancelled"; that
   *  orphan must never promote/settle a LATER turn (review CRITICAL-1). One is
   *  expected per cancelled turn whose terminal result we didn't already consume
   *  while it was active. Reset on activation (backstop against a phantom orphan
   *  the SDK never emits). */
  let pendingOrphanResults = 0;
  /** True once the cancelled active turn's terminal `result` has been observed
   *  (and dropped at the settle gate) — so settling it at idle/backstop does NOT
   *  then expect a second orphan. Reset on activation. */
  let cancelledResultSeen = false;
  /** Wake-up channel cancel()/teardown aborts to force a wedged active turn to
   *  settle "cancelled" when `query.next()` never yields again (issue #680).
   *  Distinct from `abortController` — this only wakes the consumer; it does NOT
   *  touch the SDK subprocess. Re-armed after each fire. */
  let cancelController: AbortController | undefined;
  let forceCancelTimer: ReturnType<typeof setTimeout> | undefined;

  function clearForceCancelTimer(): void {
    if (forceCancelTimer) {
      clearTimeout(forceCancelTimer);
      forceCancelTimer = undefined;
    }
  }

  /** Promote a queued turn to active: output is attributed to it and its scratch
   *  (the usage accumulators — C3) starts fresh. Clears `cancelled` so a turn
   *  enqueued after a prior cancel isn't treated as cancelled, and drops any stale
   *  orphan-skip count / seen-flag (a live turn activating means every FIFO orphan
   *  from a prior cancel has already arrived).
   *
   *  STEER (Phase E A1): if a DIFFERENT turn is currently active + unsettled when a new
   *  echo activates this one, the prior turn was superseded (its echo/result ordering
   *  proved a mid-turn steer) — settle it `cancelled`+`_meta.steered` FIRST (RC-5: NO
   *  orphan bump — a steered turn never emits its own result), then activate this one. */
  function activateTurn(turn: Turn): void {
    if (activeTurn && activeTurn !== turn && activeTurn.state === "active") {
      settleSteered(activeTurn, turn);
    }
    activeTurn = turn;
    turn.state = "active";
    cancelled = false;
    pendingOrphanResults = 0;
    cancelledResultSeen = false;
    resetTurnScratch(state);
  }

  /** Settle a turn that was SUPERSEDED by a steer: it resolves the standard wire
   *  `stopReason: "cancelled"` + `_meta.claudeCode.steered` (linking the superseding
   *  turn) and reports NO usage. Crucially — unlike a user-cancel — it does NOT bump
   *  `pendingOrphanResults` (RC-5): a steered turn has NO later result of its own (the
   *  single merged `result` belongs to the superseding turn), so expecting an orphan
   *  would eat the superseder's real result → a hang. It also does NOT `resetTurnScratch`:
   *  the reset is unnecessary here (a steered turn emitted no `result` of its own, so it
   *  contributed nothing to `state.accumulated`, which only sums at a `result` frame),
   *  and `activateTurn` resets the scratch anyway when it promotes the superseder next.
   *  The superseder's merged usage rides on its own terminal `result` (B2). */
  function settleSteered(superseded: Turn, superseder: Turn): void {
    if (superseded.settled) {
      return;
    }
    superseded.settled = true;
    superseded.state = "settled";
    clearForceCancelTimer();
    turnQueue = turnQueue.filter((t) => t !== superseded);
    if (activeTurn === superseded) {
      activeTurn = null;
    }
    superseded.resolve({
      stopReason: "cancelled",
      _meta: { claudeCode: { steered: { steered: true, byPromptUuid: superseder.promptUuid } } },
    });
  }

  /** Promote the queue head (a turn that never got its own echo — a local-only
   *  command / compaction) so an echo-less terminal `result` can settle it. Orphan
   *  results are filtered out BEFORE this (at the result site, `pendingOrphanResults`),
   *  so a promotion here is always a genuine live turn. */
  function ensureActiveTurn(): void {
    if (activeTurn) {
      return;
    }
    const head = turnQueue.find((t) => !t.settled);
    if (head) {
      activateTurn(head);
    }
  }

  /** When a turn is settled "cancelled" while its SDK terminal `result` has NOT yet
   *  been consumed, expect exactly one orphan result to arrive and be skipped. */
  function expectOrphanIfUnconsumed(): void {
    if (!cancelledResultSeen) {
      pendingOrphanResults++;
    }
  }

  /** Settle the active turn's deferred exactly once, disarm the backstop, drop it. */
  function settleActive(result: TurnOutcome): void {
    const turn = activeTurn;
    if (!turn || turn.settled) {
      return;
    }
    turn.settled = true;
    turn.state = "settled";
    clearForceCancelTimer();
    turnQueue = turnQueue.filter((t) => t !== turn);
    activeTurn = null;
    turn.resolve(result);
  }

  /** Reject every in-flight + queued turn — used when the stream dies. */
  function failAllTurns(error: unknown): void {
    clearForceCancelTimer();
    const turns = activeTurn
      ? [activeTurn, ...turnQueue.filter((t) => t !== activeTurn)]
      : [...turnQueue];
    activeTurn = null;
    turnQueue = [];
    for (const turn of turns) {
      if (!turn.settled) {
        turn.settled = true;
        turn.state = "settled";
        turn.reject(error);
      }
    }
  }

  /** The settle payload for a turn ending at a stream boundary (done): "cancelled"
   *  if a cancel is pending, else the accumulated outcome the reducer built. A turn
   *  reaching this path by construction never saw its own `result` (the result-driven
   *  settle removes the active turn instantly), so `costUsd`/`numTurns` are legitimately
   *  ABSENT here — NOT borrowed from a prior turn (that would misattribute cost, the
   *  round-2 trap). `model` is valid + current-turn-specific from `state.lastAssistantModel`
   *  (reset per turn by `resetTurnScratch`). */
  function boundarySettle(): TurnOutcome {
    return cancelled
      ? { stopReason: "cancelled" }
      : {
          stopReason: state.stopReason,
          usage: toResponseUsage(state.accumulated),
          model: state.lastAssistantModel,
        };
  }

  /** Record the rich id index live: user entries from the echo (their uuid IS the
   *  stamped promptUuid), assistant entries mirrored from `state.messageIdToUuid`
   *  (which `reduce` writes verbatim — golden-safe; the index is a session-layer
   *  superset, C4). Idempotent. */
  function recordIndex(msg: SdkMessage): void {
    if (msg.type === "user" && typeof msg.uuid === "string") {
      addIndexEntry({ acpMessageId: msg.uuid, uuid: msg.uuid, role: "user" });
    }
    // Assistant ids: sync any new msg_…→uuid the reducer just recorded.
    for (const [acpMessageId, uuid] of state.messageIdToUuid) {
      if (!index.byAcpId.has(acpMessageId)) {
        addIndexEntry({ acpMessageId, uuid, role: "assistant" });
      }
    }
  }

  function addIndexEntry(entry: MessageIndexEntry): void {
    if (index.byAcpId.has(entry.acpMessageId)) {
      return;
    }
    index.byAcpId.set(entry.acpMessageId, entry);
    index.order.push(entry);
  }

  /** The single long-lived consumer of the SDK query stream. Forwards every message
   *  through the reducer as ACP notifications and settles each Turn when it ends.
   *  The `while (true)` exits ONLY via `done`, a process-death `catch`, or an
   *  eviction abort — a bare cancel abort only WAKES it (settles + re-arms). */
  async function runConsumer(q: LongLivedQuery): Promise<void> {
    let ctrl = cancelController!;

    /** The waking-abort path (cancel backstop / teardown / rewind-quiesce): during a
     *  rewind quiesce, EXIT the old loop WITHOUT settling (the recreation owns the
     *  turn lifecycle); otherwise settle the active turn "cancelled", expect its
     *  orphan result, and EXIT if torn down else re-arm. Returns true → consumer exits. */
    const takeAbortPath = (): boolean => {
      if (quiescing) {
        // In-place rewind is quiescing us: exit cleanly. `recreateQuery` already DRAINED
        // every in-flight + queued turn (settled them cancelled) and reset the orphan
        // bookkeeping BEFORE setting `quiescing` (RC-4), and a rewind is a session-level
        // EXCLUSIVE control op (T4) — so there is nothing left to settle here. The
        // essential job is the early return that avoids the re-arm-and-continue that
        // would deadlock `await consumer`.
        return true;
      }
      if (activeTurn) {
        expectOrphanIfUnconsumed();
      }
      settleActive({ stopReason: "cancelled" });
      if (queryClosed) {
        return true;
      }
      ctrl = new AbortController();
      cancelController = ctrl;
      return false;
    };

    try {
      while (true) {
        // HIGH-2: if the backstop/teardown aborted while we were mid-iteration
        // (e.g. parked in a slow `sessionUpdate`), a listener attached now would
        // never fire on an already-aborted signal — take the abort path up front.
        if (ctrl.signal.aborted) {
          if (takeAbortPath()) return;
          continue;
        }

        const nextMessage = q.next();
        // Fresh abort listener per iteration, removed when next() wins, so a
        // long-lived session doesn't accumulate listeners on one signal.
        let onAbort!: () => void;
        const abortRace = new Promise<"abort">((resolve) => {
          onAbort = () => resolve("abort");
          ctrl.signal.addEventListener("abort", onAbort, { once: true });
        });
        const raced = await Promise.race([
          nextMessage.then((result) => ({ kind: "message" as const, result })),
          abortRace,
        ]);
        ctrl.signal.removeEventListener("abort", onAbort);

        if (raced === "abort") {
          // cancel()/teardown woke us. Abandon the in-flight next() (swallow any
          // later rejection so it can't surface as unhandled) and take the abort
          // path (settle cancelled + expect orphan + exit-or-re-arm).
          void nextMessage.catch(() => {});
          if (takeAbortPath()) return;
          continue;
        }

        const { value: message, done } = raced.result;
        if (done || !message) {
          // Stream ended: settle the in-flight turn FIRST (user-facing contract),
          // reject any queued turns the SDK never started, then release resources.
          settleActive(boundarySettle());
          for (const queued of [...turnQueue]) {
            if (!queued.settled) {
              queued.settled = true;
              queued.state = "settled";
              queued.reject(RequestError.internalError(undefined, SESSION_ENDED_MESSAGE));
            }
          }
          turnQueue = [];
          closeQueryStream();
          return;
        }

        // --- raw-message inspection (BEFORE/around reduce) ---
        // Correlation reads the RAW SDK message (the reducer INTENTIONALLY drops
        // replays → NONE), so activation must not route through reduce()'s frames.
        // In serialized mode (D3) there is at most one turn in flight, so its echo
        // simply activates it (no cross-turn handoff — that is Phase E's FIFO job).
        if (message.type === "user" && typeof message.uuid === "string") {
          const queued = turnQueue.find((t) => t.promptUuid === message.uuid && !t.settled);
          if (queued) {
            if (activeTurn !== queued) {
              activateTurn(queued);
            }
            // The echo produces no frames (reducer drops isReplay) — record its id
            // for the rich index, then move on.
            recordIndex(message);
            continue;
          }
        }
        // A cancelled turn settles at its trailing idle (its terminal `result` is
        // dropped at the settle gate below, marking it consumed), not at `result`.
        if (
          message.type === "system" &&
          (message as { state?: string }).state === "idle" &&
          cancelled
        ) {
          if (activeTurn) {
            expectOrphanIfUnconsumed();
          }
          settleActive({ stopReason: "cancelled" });
          continue;
        }

        recordIndex(message);
        const result = reduce(state, message);
        await applyReduceResult(connection, sessionId, result);

        if (result.settle) {
          // Attribute the terminal `result` to the right turn — or scrub it. The
          // usage was already folded into the shared `state.accumulated` by
          // `reduce()`, so any path that does NOT settle a turn with it MUST
          // `resetTurnScratch` so that usage can't leak into a later (echo-less)
          // turn that lacks an activation reset (review NEW-2).
          if (pendingOrphanResults > 0) {
            // An expected orphan: a cancelled turn's leftover terminal result,
            // arriving (FIFO) before any live turn's. Decrement HERE (not in
            // `ensureActiveTurn`, whose empty-queue short-circuit leaked the count →
            // hang, review NEW-1) so it is robust to queue state. Skip + scrub.
            pendingOrphanResults--;
            resetTurnScratch(state);
          } else if (cancelled && activeTurn) {
            // The cancelled active turn's OWN terminal result: consume it (the turn
            // settles "cancelled" at its idle/backstop, reporting no usage) so we
            // don't then expect a second orphan for it. Scrub the usage.
            cancelledResultSeen = true;
            resetTurnScratch(state);
          } else {
            // A live turn's terminal. Promote an echo-less head (local-only command /
            // compaction) if none is active, then settle it. If there is still no
            // turn to attribute (a stray result), scrub so its usage can't leak.
            ensureActiveTurn();
            if (activeTurn && !cancelled) {
              settleActive({
                stopReason: result.settle.stopReason,
                usage: result.settle.usage,
                costUsd: result.settle.costUsd,
                model: result.settle.model,
                numTurns: result.settle.numTurns,
              });
            } else {
              resetTurnScratch(state);
            }
          }
        }
      }
    } catch (error) {
      // The query stream itself died. Turn-level failures settle inline and never
      // reach here. Reject every in-flight turn; if the process is gone, EVICT the
      // session so the client starts fresh; other stream errors keep the husk so a
      // later prompt()/cancel() answers with a clear "session ended".
      const text = error instanceof Error ? error.message : String(error);
      const processDied =
        error instanceof Error &&
        (text.includes("ProcessTransport") ||
          text.includes("terminated process") ||
          text.includes("process exited with") ||
          text.includes("process terminated by signal") ||
          text.includes("Failed to write to process stdin"));
      if (processDied) {
        failAllTurns(
          RequestError.internalError(
            undefined,
            "The Claude Agent process exited unexpectedly. Please start a new session.",
          ),
        );
        closeQueryStream();
        deps.onEvicted?.();
      } else {
        failAllTurns(error);
        closeQueryStream();
      }
    }
  }

  /** Mark the SDK query stream permanently ended and release its resources. The
   *  iterator is not revivable, so `submit`/`cancel` consult `queryClosed` and
   *  fail/short-circuit. Idempotent. Does NOT abort `abortController` (that is
   *  teardown's job) and does NOT remove the session from its owner. */
  function closeQueryStream(): void {
    if (queryClosed) {
      return;
    }
    queryClosed = true;
    consumer = undefined;
    input.end();
    query?.close();
  }

  /** Create the query + start the consumer over the CURRENT `input`. Shared by the
   *  lazy first create and the in-place-rewind recreation. `firstCreate` flips false
   *  after the first call, so every later create (recreation) resumes. */
  async function startQuery(resumeSessionAt: string | undefined): Promise<void> {
    cancelController = new AbortController();
    // Forward the model list only on the FIRST spawn OF THIS RUNTIME (A2 late
    // advertisement), whether the session is brand-new OR adopted (resume/fork/load) —
    // do NOT tie this to `firstCreate` (which is false for adopted sessions, so tying
    // it there would never advertise on a reconnect). A recreation (in-place rewind)
    // re-inits the same model set, so re-advertising would be redundant noise.
    const forwardModels = !modelsForwarded;
    const q = await createQuery({
      input,
      cwd,
      sessionId,
      firstCreate,
      resume: firstCreate ? undefined : (reconciledSessionId ?? sessionId),
      resumeSessionAt,
      model: currentModel,
      canUseTool,
      abort: abortController,
      env: deps.env,
      onSessionId: (id) => {
        reconciledSessionId = id;
        deps.onSessionId?.(id);
      },
      onModelsAvailable: forwardModels ? deps.onModelsAvailable : undefined,
    });
    firstCreate = false;
    modelsForwarded = true; // set after a successful spawn (symmetry with firstCreate)
    query = q;
    consumer = runConsumer(q);
    void consumer.catch(() => {});
  }

  /** In-place rewind (C1 + RC-4): DRAIN any in-flight/queued turns first (settle them
   *  `cancelled` so no deferred is stranded — a rewind is a session-level EXCLUSIVE
   *  control op per T4, so normally the queue is already empty, but the drain is the
   *  robust backstop), QUIESCE the old consumer (so `await consumer` resolves rather than
   *  deadlocking), release the old query + its input WITHOUT husking, swap in a FRESH
   *  input, and recreate the query at the `resumeAt` truncation point. The rewind prompt
   *  is pushed onto the fresh input by `submit` AFTER this. */
  async function recreateQuery(resumeAt: string): Promise<void> {
    // RC-4 drain: settle any turn still in flight/queued as `cancelled` BEFORE quiescing,
    // so recreation never strands a deferred. (T4 makes rewind exclusive, so this is a
    // belt-and-suspenders backstop; the loop covers active + queued.)
    if (activeTurn || turnQueue.some((t) => !t.settled)) {
      const inflight = [
        ...(activeTurn ? [activeTurn] : []),
        ...turnQueue.filter((t) => t !== activeTurn && !t.settled),
      ];
      clearForceCancelTimer();
      turnQueue = [];
      activeTurn = null;
      for (const t of inflight) {
        if (!t.settled) {
          t.settled = true;
          t.state = "settled";
          t.resolve({ stopReason: "cancelled" });
        }
      }
    }
    // Fresh stream = fresh accounting: the recreated query is a brand-new SDK stream, so
    // any orphan/cancel bookkeeping from the OLD stream must not carry over (a bumped
    // `pendingOrphanResults` awaiting an orphan on the dead stream would else wrongly
    // skip the NEW stream's first result). Reset explicitly rather than relying on the
    // next `activateTurn` to clear it (RC-4 review R1).
    pendingOrphanResults = 0;
    cancelled = false;
    cancelledResultSeen = false;
    if (consumer) {
      quiescing = true;
      cancelController?.abort();
      await consumer;
      quiescing = false;
    }
    // If the old consumer hit process-death during the quiesce, the stream is a husk
    // (queryClosed set, session evicted) — do NOT rebuild on a dead process; the
    // caller (submit) husk-guards and rejects.
    if (queryClosed) {
      throw RequestError.internalError(undefined, SESSION_ENDED_MESSAGE);
    }
    clearForceCancelTimer();
    // End the OLD input (stops the old query's drain) + close the OLD query, but do
    // NOT set queryClosed — the session stays alive for the recreated query.
    input.end();
    query?.close();
    input = new Pushable<SdkUserMessage>();
    query = undefined;
    consumer = undefined;
    await startQuery(resumeAt);
  }

  /** Lazily create the query + start the consumer on the first submit (D6). */
  async function ensureQueryAndConsumer(resumeSessionAt?: string): Promise<void> {
    if (query) {
      return;
    }
    await startQuery(resumeSessionAt);
  }

  return {
    async submit(
      promptText: string,
      opts?: { resumeAt?: string; interrupt?: boolean },
    ): Promise<TurnOutcome> {
      if (queryClosed) {
        throw RequestError.internalError(undefined, SESSION_ENDED_MESSAGE);
      }
      // Phase E: a 2nd prompt while a turn is in flight is NOT rejected — it is pushed
      // onto the live input (STEER). `claude` merges it (mid-tool steer → the earlier
      // turn is superseded, settled cancelled+steered by `activateTurn`) or sequences
      // it (atomic turn → FIFO). The within-connection serialization for prompts moved
      // to `session.ts`'s gate (T4); only a husk (queryClosed) still rejects here.

      // Phase E B4 — FORCED interrupt-and-redirect: if requested, interrupt the current
      // turn NOW (don't wait for a tool-use boundary as push-based steer would). This
      // takes the USER-CANCEL path (not steer): the current active turn settles
      // `cancelled` at the interrupt's trailing idle, and a queued (un-activated) turn
      // settles immediately + expects its FIFO orphan. Then the new prompt is pushed as
      // the next turn. Unlike steer, the superseded turn is a plain cancel (no
      // `_meta.steered`) — the client explicitly asked to stop, not to be merged.
      if (opts?.interrupt && query && (activeTurn || turnQueue.some((t) => !t.settled))) {
        cancelled = true;
        for (const queued of [...turnQueue]) {
          if (queued !== activeTurn && !queued.settled) {
            queued.settled = true;
            queued.state = "settled";
            turnQueue = turnQueue.filter((t) => t !== queued);
            pendingOrphanResults++;
            queued.resolve({ stopReason: "cancelled" });
          }
        }
        if (
          activeTurn &&
          cancelController &&
          !cancelController.signal.aborted &&
          !forceCancelTimer
        ) {
          const ctrl = cancelController;
          forceCancelTimer = setTimeout(() => ctrl.abort(), forceCancelGraceMs);
        }
        await query.interrupt();
      }

      // In-place rewind (C1): recreate the query at the truncation point BEFORE the
      // prompt runs, so the SDK truncates the transcript there. Only when a query
      // already exists — a first-prompt rewind (armed on an adopted session) instead
      // passes resumeSessionAt to the lazy first create below.
      if (opts?.resumeAt !== undefined && query) {
        try {
          await recreateQuery(opts.resumeAt);
        } catch (error) {
          closeQueryStream();
          throw error;
        }
      }

      const promptUuid = randomUUID();
      const userMessage: SdkUserMessage = {
        type: "user",
        message: { role: "user", content: promptText },
        parent_tool_use_id: null,
        uuid: promptUuid,
      };

      const turn: Turn = {
        promptUuid,
        state: "queued",
        settled: false,
        resolve: () => {},
        reject: () => {},
      };
      const response = new Promise<TurnOutcome>((resolve, reject) => {
        turn.resolve = resolve;
        turn.reject = reject;
      });
      turnQueue.push(turn);
      input.push(userMessage);
      try {
        await ensureQueryAndConsumer(opts?.resumeAt);
      } catch (error) {
        // Query creation failed (e.g. resume-not-found from initializationResult):
        // reject this turn and mark the husk so a retry fails clearly.
        turn.settled = true;
        turn.state = "settled";
        turnQueue = turnQueue.filter((t) => t !== turn);
        closeQueryStream();
        throw error;
      }
      return response;
    },

    async cancel(): Promise<void> {
      // The stream already ended (husk): every in-flight turn was settled on close,
      // and there is no live query to interrupt.
      if (queryClosed || !query) {
        return;
      }
      cancelled = true;
      // HIGH-3: settle a queued turn that has NOT yet been activated by its echo
      // right away — it has no in-flight SDK turn whose trailing idle would settle
      // it, so leaving it would strand the prompt (idle settles nothing without an
      // active turn). Its pushed input still runs FIFO and emits an orphan result,
      // so count it to be skipped (ensureActiveTurn). The active turn (if any) is
      // settled by the consumer at the interrupt's trailing idle / the backstop.
      for (const queued of [...turnQueue]) {
        if (queued !== activeTurn && !queued.settled) {
          queued.settled = true;
          queued.state = "settled";
          turnQueue = turnQueue.filter((t) => t !== queued);
          pendingOrphanResults++;
          queued.resolve({ stopReason: "cancelled" });
        }
      }
      // Arm a backstop before interrupting: if the SDK is wedged and interrupt()
      // doesn't make it yield (issue #680), force the active turn to settle
      // "cancelled" after the floor so `prompt()` resolves instead of hanging.
      // Armed at most once per turn (absolute ceiling from the first cancel).
      if (activeTurn && cancelController && !cancelController.signal.aborted && !forceCancelTimer) {
        const ctrl = cancelController;
        forceCancelTimer = setTimeout(() => ctrl.abort(), forceCancelGraceMs);
      }
      await query.interrupt();
    },

    async setModel(model?: string): Promise<void> {
      // A husk's query stream has permanently ended — reject so the client starts
      // fresh (mirrors submit's husk guard) BEFORE touching the source of truth.
      if (queryClosed) {
        throw RequestError.internalError(undefined, SESSION_ENDED_MESSAGE);
      }
      // `currentModel` is the single source of truth: update it on BOTH paths so a
      // later recreation (in-place rewind) resumes with the last-known model, never a
      // stale value. With a live query, also delegate to the SDK (affects the NEXT
      // turn — the current turn is unaffected); before the first query it is held
      // pending and applied as `options.model` at the first create.
      currentModel = model;
      if (query) {
        await query.setModel(model);
      }
    },

    async teardown(): Promise<void> {
      // Cancel in-flight work, wake a wedged consumer, release resources, abort the
      // subprocess. `cancelController.abort()` wakes the consumer immediately so an
      // in-flight prompt() resolves now instead of after the floor.
      await this.cancel();
      clearForceCancelTimer();
      cancelController?.abort();
      closeQueryStream();
      abortController.abort();
    },

    isClosed(): boolean {
      return queryClosed;
    },

    isBusy(): boolean {
      return activeTurn !== null || turnQueue.some((t) => !t.settled);
    },
  };
}
