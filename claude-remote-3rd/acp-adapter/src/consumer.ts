import { randomUUID } from "node:crypto";
import { RequestError } from "@agentclientprotocol/sdk";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { Pushable } from "./pushable.ts";
import { reduce } from "./reducer/reduce.ts";
import { resetTurnScratch, type SessionState } from "./reducer/state.ts";
import { toResponseUsage } from "./reducer/usage.ts";
import { applyReduceResult } from "./turn.ts";
import type { SdkMessage, SdkUserMessage } from "./reducer/types.ts";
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
  /** True only on the FIRST creation of a session's query: set `options.sessionId`
   *  (R1). On a recreation (in-place rewind, Phase D) it is false → resume instead. */
  firstCreate: boolean;
  /** The SDK session id to resume (undefined on the first create). */
  resume: string | undefined;
  /** gap-8 in-place-rewind truncation point, applied at query creation (Phase D). */
  resumeSessionAt: string | undefined;
  canUseTool: ResolvePermission;
  abort: AbortController;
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
 *  turn's outcome is known; `submit()` itself holds no loop. */
interface Turn {
  /** uuid stamped on the pushed user message; the SDK echoes it back (via
   *  `--replay-user-messages`) so the consumer can correlate output to this turn. */
  promptUuid: string;
  /** Set once resolved/rejected so a turn never settles twice (idle + result +
   *  stream-end can all race); `settleActive` is idempotent on it. */
  settled: boolean;
  resolve: (r: PromptResponse) => void;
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
  /** Called when the session is evicted (process death) so the owner drops it. */
  onEvicted?: () => void;
  /** Test seam: shrink the force-cancel grace so the backstop is assertable. */
  forceCancelGraceMs?: number;
}

/** The long-lived per-session runtime: owns one `query()`, a streaming input, and
 *  the persistent consumer. `submit` pushes a prompt + awaits its settle. */
export interface SessionRuntime {
  submit(promptText: string): Promise<PromptResponse>;
  cancel(): Promise<void>;
  teardown(): Promise<void>;
  /** A husk whose stream has ended (queryClosed) — every entry rejects. */
  isClosed(): boolean;
  /** True while a turn's deferred is unsettled — D3 serializes turns (R4). */
  isBusy(): boolean;
}

export function createSessionRuntime(deps: SessionRuntimeDeps): SessionRuntime {
  const { sessionId, cwd, connection, state, index, createQuery, canUseTool } = deps;
  const forceCancelGraceMs = deps.forceCancelGraceMs ?? DEFAULT_FORCE_CANCEL_GRACE_MS;

  const input = new Pushable<SdkUserMessage>();
  /** The SDK abort signal — aborted only on explicit teardown (kills the subprocess). */
  const abortController = new AbortController();

  let query: LongLivedQuery | undefined;
  let consumer: Promise<void> | undefined;
  let firstCreate = true;

  let turnQueue: Turn[] = [];
  let activeTurn: Turn | null = null;
  let cancelled = false;
  let queryClosed = false;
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
   *  from a prior cancel has already arrived). */
  function activateTurn(turn: Turn): void {
    activeTurn = turn;
    cancelled = false;
    pendingOrphanResults = 0;
    cancelledResultSeen = false;
    resetTurnScratch(state);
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
  function settleActive(result: PromptResponse): void {
    const turn = activeTurn;
    if (!turn || turn.settled) {
      return;
    }
    turn.settled = true;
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
        turn.reject(error);
      }
    }
  }

  /** The settle payload for a turn ending at a stream boundary (done): "cancelled"
   *  if a cancel is pending, else the accumulated outcome the reducer built. */
  function boundarySettle(): PromptResponse {
    return cancelled
      ? { stopReason: "cancelled" }
      : { stopReason: state.stopReason as PromptResponse["stopReason"], usage: toResponseUsage(state.accumulated) };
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

    /** The waking-abort path (cancel backstop / teardown): settle the active turn
     *  "cancelled", expect its orphan result, and EXIT if torn down else re-arm.
     *  Returns true if the consumer should exit. */
    const takeAbortPath = (): boolean => {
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
        if (message.type === "system" && (message as { state?: string }).state === "idle" && cancelled) {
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
                stopReason: result.settle.stopReason as PromptResponse["stopReason"],
                usage: result.settle.usage as PromptResponse["usage"],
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

  /** Lazily create the query + start the consumer on the first submit (D6). */
  async function ensureQueryAndConsumer(): Promise<void> {
    if (query) {
      return;
    }
    cancelController = new AbortController();
    const q = await createQuery({
      input,
      cwd,
      sessionId,
      firstCreate,
      resume: firstCreate ? undefined : sessionId,
      resumeSessionAt: undefined,
      canUseTool,
      abort: abortController,
    });
    firstCreate = false;
    query = q;
    consumer = runConsumer(q);
    void consumer.catch(() => {});
  }

  return {
    async submit(promptText: string): Promise<PromptResponse> {
      if (queryClosed) {
        throw RequestError.internalError(undefined, SESSION_ENDED_MESSAGE);
      }
      // D3: serialize turns — reject an overlapping prompt with a typed error
      // (full FIFO prompt-queueing is deferred to Phase E).
      if (activeTurn || turnQueue.some((t) => !t.settled)) {
        throw RequestError.invalidRequest(undefined, `session busy: ${sessionId}`);
      }

      const promptUuid = randomUUID();
      const userMessage: SdkUserMessage = {
        type: "user",
        message: { role: "user", content: promptText },
        parent_tool_use_id: null,
        uuid: promptUuid,
      };

      const turn: Turn = { promptUuid, settled: false, resolve: () => {}, reject: () => {} };
      const response = new Promise<PromptResponse>((resolve, reject) => {
        turn.resolve = resolve;
        turn.reject = reject;
      });
      turnQueue.push(turn);
      input.push(userMessage);
      try {
        await ensureQueryAndConsumer();
      } catch (error) {
        // Query creation failed (e.g. resume-not-found from initializationResult):
        // reject this turn and mark the husk so a retry fails clearly.
        turn.settled = true;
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
