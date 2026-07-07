import { randomUUID } from "node:crypto";
import { RequestError } from "@agentclientprotocol/sdk";
import type {
  CancelNotification,
  ClientCapabilities,
  ForkSessionRequest,
  ForkSessionResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import type { McpServerConfig, ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { createInitialState, type SessionState } from "./reducer/state.ts";
import { reduce } from "./reducer/reduce.ts";
import { userMessageChunk } from "./reducer/frames.ts";
import {
  buildMessageIndex,
  messageIdOf,
  resolveRewindUuid,
  sessionMessageToSdk,
  userMessageText,
  type MessageIndex,
  type SessionMessage,
} from "./reducer/rewind.ts";
import type { SdkMessage, TurnOutcome } from "./reducer/types.ts";
import type { ClaudeRequestMeta } from "./meta-schema.ts";
import {
  applyReduceResult,
  createCanUseTool,
  driveTurn,
  extractPromptText,
  type TurnConnection,
} from "./turn.ts";
import { type AgentSdk, defaultAgentSdk, createLocalQueryFactory } from "./driver/local-sdk.ts";
import type { Driver } from "./driver/types.ts";
import { createSessionRuntime, type QueryFactory, type SessionRuntime } from "./consumer.ts";
import type { SessionRegistry } from "./server/registry.ts";
import { wrapConnection } from "./pipeline/connection.ts";
import type { Pipeline, TurnContext } from "./pipeline/types.ts";

// The execution-backend seam. Two turn-execution strategies coexist behind ONE session manager
// (Phase C cutover): the LOCAL backend runs a long-lived per-session query() via a QueryFactory +
// the streaming consumer (src/consumer.ts); the Managed-Agents (MA) backend keeps its per-turn
// runTurn model. Both share the backend-agnostic getSessionMessages/forkSession used by
// load/resume/fork. `AgentSdk` stays the public injection point (re-exported for back-compat).
export { defaultAgentSdk } from "./driver/local-sdk.ts";
export type { AgentSdk } from "./driver/local-sdk.ts";

/** The ops both backends share (backend-agnostic: load/resume/fork use these, not the turn model). */
interface SharedBackend {
  getSessionMessages(sdkSessionId: string, opts: { dir: string }): Promise<unknown[]>;
  forkSession(
    sdkSessionId: string,
    opts: { dir: string; upToMessageId?: string },
  ): Promise<{ sessionId: string }>;
}

/** An execution backend: the two shared caps + EXACTLY ONE turn strategy. */
type ExecutionBackend =
  | ({ mode: "long-lived"; createQuery: QueryFactory } & SharedBackend)
  | ({ mode: "per-turn"; runTurn: Driver["runTurn"] } & SharedBackend);

/** Per-session lifecycle state. The ACP sessionId IS the SDK session id (unified,
 *  R1) so a client can persist one id and reconnect. */
interface Session {
  cwd: string;
  /** The SDK session id (== the ACP id after the first prompt / for forked & adopted
   *  sessions), used to resume on the next prompt. */
  sdkSessionId: string | undefined;
  /** ACP messageId → SDK message uuid, accumulated across prompts (gap 8). The
   *  assistant projection that `resolveRewindUuid` reads. For the long-lived backend
   *  this is aliased by `state.messageIdToUuid` (so `reduce()` writes it). */
  messageIdToUuid: Map<string, string>;
  /** The complete per-session message index (gap-8 "record all the ids"): every
   *  user + assistant id→uuid, role-tagged, in order. Passed by reference into the
   *  long-lived runtime so live user uuids (from the echo) land here too. */
  index: MessageIndex;
  /** gap-8 in-place rewind: a one-shot SDK assistant uuid armed by `session/resume`
   *  + `_meta.claudeCode.rewind`; the next prompt applies it (long-lived: query
   *  recreation at that truncation point; per-turn: `options.resumeSessionAt`). */
  resumeAt: string | undefined;
  /** R4/D3 + Phase E gate split (RC-1/RC-2). Serialization is split by op kind so a
   *  long-lived 2nd prompt can STEER (not reject) while control ops (load/resume/fork/
   *  rewind-armed prompt) stay exclusive:
   *  - `controlBusy` — a control op is in flight (blocks prompts + other control ops).
   *  - `promptPending` — COUNT of prompts between `enter` and `finally` (covers the
   *    admit-spawn window BEFORE the turn is pushed, where `runtime.isBusy()` is still
   *    false — RC-1 B-axis race). A counter, not a boolean, so concurrent steering
   *    prompts don't clear each other's guard early.
   *  - `configBusy` — a setModel is in flight (serializes concurrent setModels only;
   *    NEVER blocks a prompt/turn — B3: mid-turn setModel is legal). */
  controlBusy: boolean;
  promptPending: number;
  configBusy: boolean;
  /** Long-lived backend only: the ONE per-session reducer state (aliases
   *  `messageIdToUuid`, seeds `cwd`), and the lazy long-lived runtime (D6). */
  state?: SessionState;
  runtime?: SessionRuntime;
  /** Per-turn (MA) backend only: the in-flight turn's abort controller. */
  abort?: AbortController;
  /** Phase E setModel: the available model list captured from the first query's
   *  init (A2 late advertisement); undefined until the first prompt spawns the query. */
  availableModels?: ModelInfo[];
  /** Phase E setModel: the currently-selected model value for the "model" config
   *  option (wire echo only — the runtime's `currentModel` is the source of truth).
   *  Also holds a value set BEFORE the first prompt so it seeds the runtime at spawn. */
  configModel?: string;
}

export interface SessionManager {
  newSession(params: NewSessionRequest): NewSessionResponse;
  prompt(params: PromptRequest): Promise<PromptResponse>;
  cancel(params: CancelNotification): Promise<void>;
  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse>;
  resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse>;
  unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse>;
  /** Phase E: set a session config option (currently only "model" → setModel).
   *  Advertised late (after the first query init) + gated on the client having
   *  advertised session config-option support (see {@link noteClientCapabilities}). */
  setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse>;
  /** Phase E: record the client's capabilities (from `initialize`) so the manager
   *  knows whether to advertise config options. The manager is built BEFORE
   *  `initialize` runs, so this is a post-construction setter. Idempotent. */
  noteClientCapabilities(caps: ClientCapabilities | undefined): void;
  /** Tear down every live session (abort subprocesses, end inputs). Called when the
   *  ACP connection closes — REQUIRED for a multi-connection server (else a closed
   *  connection leaks its sessions' subprocesses). */
  dispose(): Promise<void>;
}

function newSessionRecord(cwd: string, sdkSessionId: string | undefined): Session {
  return {
    cwd,
    sdkSessionId,
    messageIdToUuid: new Map(),
    index: { byAcpId: new Map(), order: [] },
    resumeAt: undefined,
    controlBusy: false,
    promptPending: 0,
    configBusy: false,
  };
}

/**
 * Optional server-mode wiring a per-connection manager consults. All fields are
 * optional and ABSENT in stdio (agent) mode → the manager runs single-connection
 * with the process-inherited env (behaviour-preserving). Populated by the server
 * front-end (plan §11 Amendments A/B). The cross-connection `registry` fields are
 * added in Phase 2c.
 */
export interface ServerHooks {
  /** Per-session env (CLAUDE_CONFIG_DIR + intercom namespace) for isolation; returns
   *  undefined to inherit the process env. */
  envForSession?: (sessionId: string) => Record<string, string | undefined> | undefined;
  /** Cross-connection admission control (single-owner-per-sessionId claim + a global
   *  spawn ceiling with LRU eviction, plan §11 Amendment B). Undefined in stdio → no
   *  cross-connection coordination (single connection per process). */
  registry?: SessionRegistry;
  /** This connection's id, for registry ownership. Required when `registry` is set. */
  connId?: string;
  /** Optional governance pipeline (§2): when present with stages, the manager installs
   *  Seam A (an egress/control decorator over the connection) + Seam B (a per-turn
   *  lifecycle-emit around `prompt`). Undefined/absent → the manager makes NO pipeline
   *  calls and uses the raw connection (zero cost, behaviour-preserving). */
  pipeline?: Pipeline;
  /** The transport this connection runs on, stamped onto each turn's telemetry context.
   *  Defaults to "stdio" when absent. */
  transport?: "stdio" | "ws" | "http";
  /** Operator-locked web-search MCP server(s) (design §4/§8), env-derived at front-end
   *  startup and forwarded into the LOCAL backend's `sdk.query` options so the model can
   *  call `mcp__websearch__web_search`. Undefined (default + managed-agents path) = no
   *  mcpServers added, byte-identical to before this feature. This is an OPERATOR trust
   *  tier (a different seam from the unconsumed client `_meta.options.mcpServers`, §2). */
  mcpServers?: Record<string, McpServerConfig>;
}

/**
 * The session lifecycle (newSession / prompt / cancel / resume / fork) over the LOCAL
 * long-lived query model (Phase C): a per-session `query()` whose input is a streaming
 * `Pushable`, drained by the persistent consumer (src/consumer.ts). `sdk` is injectable
 * so tests can stub the Agent SDK. gap-8 fork/resume/rewind are preserved.
 */
export function createSessionManager(
  connection: TurnConnection,
  sdk: AgentSdk = defaultAgentSdk,
  hooks?: ServerHooks,
): SessionManager {
  return createSessionManagerFor(
    connection,
    {
      mode: "long-lived",
      createQuery: createLocalQueryFactory(sdk, hooks?.mcpServers),
      getSessionMessages: (id, opts) =>
        sdk.getSessionMessages(id, opts) as unknown as Promise<unknown[]>,
      forkSession: (id, opts) => sdk.forkSession(id, opts),
    },
    hooks,
  );
}

/** The session lifecycle over a per-turn {@link Driver} (Managed-Agents, or a legacy
 *  per-turn local driver). Each prompt runs a fresh `driver.runTurn` folded through
 *  `driveTurn`; cancel aborts. */
export function createSessionManagerWithDriver(
  connection: TurnConnection,
  driver: Driver,
  hooks?: ServerHooks,
): SessionManager {
  return createSessionManagerFor(
    connection,
    {
      mode: "per-turn",
      runTurn: (params) => driver.runTurn(params),
      getSessionMessages: (id, opts) => driver.getSessionMessages(id, opts),
      forkSession: (id, opts) => driver.forkSession(id, opts),
    },
    hooks,
  );
}

/** The config-option id for the model selector (Phase E). */
const MODEL_CONFIG_ID = "model";

/** Build the "model" `SessionConfigOption` (a select) from the SDK model list +
 *  the current selection. `currentValue` falls back to the first model's value when
 *  the client has not chosen one (a select must carry a currentValue). */
function buildModelConfigOption(
  models: ModelInfo[],
  current: string | undefined,
): SessionConfigOption {
  const currentValue = current ?? models[0]?.value ?? "";
  return {
    id: MODEL_CONFIG_ID,
    type: "select",
    name: "Model",
    category: "model",
    currentValue,
    options: models.map((m) => ({
      value: m.value,
      name: m.displayName,
      ...(m.description ? { description: m.description } : {}),
    })),
  } as SessionConfigOption;
}

/** The unified session manager over either turn strategy. */
function createSessionManagerFor(
  connection: TurnConnection,
  backend: ExecutionBackend,
  hooks?: ServerHooks,
): SessionManager {
  const sessions = new Map<string, Session>();
  const registry = hooks?.registry;
  const connId = hooks?.connId ?? "";
  /** Governance pipeline (§2), absent by default. When it has stages, Seam A wraps the
   *  connection and Seam B emits per-turn lifecycle. */
  const pipeline = hooks?.pipeline;
  const transport = hooks?.transport ?? "stdio";
  /** The per-turn telemetry contexts, keyed by sessionId (HIGH-1): ONE connection serves
   *  many sessions, so the Seam-A decorator selects the active ctx by the frame's
   *  sessionId. Set in `prompt` (Seam B) at onTurnStart; cleared in the finally with an
   *  identity guard (a concurrent steer may have already replaced it).
   *
   *  KNOWN LIMITATION (P2 review, structural): under a STEER two prompts run concurrently
   *  for the SAME sessionId, but this map holds ONE slot per session. From the 2nd prompt's
   *  onTurnStart onward, the still-live prior turn's egress frames tally into the NEW turn's
   *  ctx (tools/ttft skew). For a merge-steer this is roughly consistent (claude merges the
   *  work into the superseder's single result); for a FIFO-sequenced concurrent prompt it
   *  mis-attributes. It is NOT fixable at Seam A because ACP `SessionUpdate` frames carry no
   *  turn discriminator (only sessionId) — a turn-accurate tally must be driven from the
   *  consumer (which knows the active turn). Deferred as future work; current behaviour is
   *  pinned by a concurrent-same-session test. */
  const activeCtx = new Map<string, TurnContext>();
  /** The connection every egress path uses. When the pipeline has stages it is the
   *  Seam-A decorator; otherwise the raw connection (zero cost). Used everywhere the
   *  manager previously referenced `connection` directly. */
  const conn: TurnConnection = pipeline?.hasStages
    ? wrapConnection(connection, pipeline, (sid) => activeCtx.get(sid))
    : connection;
  /** Phase E: whether the client advertised session config-option support (via
   *  `initialize` → {@link noteClientCapabilities}). Gates the late model
   *  advertisement so a neutral client never receives a `config_option_update`. */
  let clientSupportsConfigOptions = false;

  function requireSession(sessionId: string): Session {
    const session = sessions.get(sessionId);
    if (!session) {
      throw RequestError.resourceNotFound(sessionId);
    }
    return session;
  }

  /** Tear a session down + release its registry ownership + spawn slot. Registered
   *  as the registry's teardown hook (so a cross-connection LRU eviction can reclaim
   *  this session's subprocess) and used by `dispose`. */
  async function teardownSession(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) {
      return;
    }
    sessions.delete(sessionId);
    registry?.releaseSpawn(sessionId);
    registry?.release(sessionId, connId);
    try {
      if (session.runtime) {
        await session.runtime.teardown();
      } else {
        session.abort?.abort();
      }
    } catch {
      // Best-effort: one teardown failure must not strand others.
    }
  }

  /** Claim single-ownership of a sessionId for THIS connection (registers the
   *  teardown hook). Rejects if another live connection already owns it — the guard
   *  against two connections resuming one id into two subprocesses. No-op in stdio. */
  function claimOwnership(sessionId: string): void {
    if (!registry) {
      return;
    }
    if (
      registry.claim(sessionId, connId, () => teardownSession(sessionId)) === "in-use-elsewhere"
    ) {
      throw RequestError.invalidRequest(
        undefined,
        `session ${sessionId} is in use on another connection`,
      );
    }
  }

  /** Get a session, or ADOPT an external id (resume/fork of a session this process
   *  didn't create — the unified id IS the SDK session id, R1). */
  function adopt(sessionId: string, cwd: string): Session {
    const existing = sessions.get(sessionId);
    if (existing) {
      existing.cwd = cwd;
      return existing;
    }
    claimOwnership(sessionId); // cross-connection single-owner guard (throws in-use-elsewhere)
    const session = newSessionRecord(cwd, sessionId);
    sessions.set(sessionId, session);
    return session;
  }

  /**
   * The serialization gate (RC-1 gate split). `op` selects the semantics:
   *
   * - **prompt** (a plain `session/prompt`, no rewind): rejected only by a control op
   *   in flight (`controlBusy`). A 2nd prompt while a turn is in flight is NOT rejected
   *   for the long-lived backend — it STEERS (pushed onto the live input, T5/T7). MA
   *   (per-turn) has no steer, so it also rejects on `promptPending` (kept serial).
   *   Increments `promptPending` synchronously (before any await) so a concurrent
   *   control op is blocked across the admit-spawn window where the turn is not yet
   *   pushed and `runtime.isBusy()` is still false (RC-1 B-axis race).
   * - **control** (load/resume/fork, OR a rewind-armed prompt — RC-4 exclusivity):
   *   exclusive. Rejected by ANY in-flight op (`controlBusy || promptPending>0 ||
   *   runtime.isBusy()`) and sets `controlBusy`.
   * - **setModel**: serializes concurrent setModels only (`configBusy`); NEVER blocks
   *   on a turn/prompt (B3: mid-turn setModel is legal).
   *
   * Returns a release closure that clears exactly the flag this entry set (idempotent).
   */
  function enter(
    session: Session,
    sessionId: string,
    op: "prompt" | "control" | "setModel",
    isLongLived: boolean,
  ): () => void {
    const turnInFlight = () => session.runtime?.isBusy() ?? false;
    const rejectBusy = () => {
      // R4/D3: an overlapping op — reject with a typed ACP error (not a plain Error)
      // so the client can distinguish it.
      throw RequestError.invalidRequest(undefined, `session busy: ${sessionId}`);
    };
    if (op === "setModel") {
      if (session.configBusy) {
        rejectBusy();
      }
      session.configBusy = true;
      return () => {
        session.configBusy = false;
      };
    }
    if (op === "control") {
      if (session.controlBusy || session.promptPending > 0 || turnInFlight()) {
        rejectBusy();
      }
      session.controlBusy = true;
      return () => {
        session.controlBusy = false;
      };
    }
    // op === "prompt"
    if (session.controlBusy || (!isLongLived && (session.promptPending > 0 || turnInFlight()))) {
      rejectBusy();
    }
    session.promptPending++;
    return () => {
      session.promptPending--;
    };
  }

  /** Lazily create the long-lived runtime on first prompt (D6). Establishes the
   *  per-session reducer state (aliasing `messageIdToUuid`, seeding `cwd`), seeds the
   *  resume id for an adopted session (HIGH-1), reconciles the SDK session id
   *  (HIGH-3), and evicts on process death with an identity guard (Decision 7). */
  function ensureRuntime(session: Session, sessionId: string): SessionRuntime {
    if (session.runtime) {
      return session.runtime;
    }
    if (backend.mode !== "long-lived") {
      throw new Error("ensureRuntime called on a per-turn backend");
    }
    if (!session.state) {
      const state = createInitialState();
      state.cwd = session.cwd;
      state.messageIdToUuid = session.messageIdToUuid; // alias: reduce() writes the shared map
      session.state = state;
    }
    const runtime = createSessionRuntime({
      sessionId,
      cwd: session.cwd,
      connection: conn,
      state: session.state,
      index: session.index,
      createQuery: backend.createQuery,
      canUseTool: createCanUseTool(conn, sessionId, session.cwd),
      env: hooks?.envForSession?.(sessionId),
      resume: session.sdkSessionId, // HIGH-1: adopted → resume on first prompt
      onSessionId: (id) => {
        session.sdkSessionId = id;
      },
      onModelsAvailable: (models) => {
        // Phase E A2: the model list is known only now (after the first spawn). Record
        // it, then advertise the "model" config option late — but ONLY if the client
        // opted into config options (neutral clients unaffected).
        session.availableModels = models;
        if (clientSupportsConfigOptions) {
          void conn
            .sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: [buildModelConfigOption(models, session.configModel)],
              },
            })
            .catch((err) => {
              // A dropped advertisement is non-fatal (the client can still call
              // setSessionConfigOption blind), but never swallow it silently.
              console.error(
                `[claude-acp] model config advertisement failed for ${sessionId}:`,
                err,
              );
            });
        }
      },
      onEvicted: () => {
        // Process death: release the registry spawn slot + ownership, then drop the
        // record. Identity guard: don't drop a freshly re-adopted successor.
        if (sessions.get(sessionId) === session) {
          sessions.delete(sessionId);
          registry?.releaseSpawn(sessionId);
          registry?.release(sessionId, connId);
        }
      },
    });
    session.runtime = runtime;
    // Phase E: if the client chose a model BEFORE the first prompt (runtime did not
    // exist yet), seed it into the freshly-created runtime so its first query is
    // created with `options.model`. `setModel` before the first `submit` holds it
    // pending (no live query yet), applied at the first create.
    if (session.configModel !== undefined) {
      void runtime.setModel(session.configModel);
    }
    return runtime;
  }

  /** Resolve a by-message rewind point from a request's `_meta.claudeCode.rewind`,
   *  or undefined for a whole-session op. Throws on an unknown id / unsupported
   *  file rewind. */
  async function rewindPoint(
    session: Session,
    sdkSessionId: string,
    cwd: string,
    meta: unknown,
  ): Promise<string | undefined> {
    const rewind = (meta as ClaudeRequestMeta | undefined)?.claudeCode?.rewind;
    if (!rewind || typeof rewind.messageId !== "string") {
      return undefined;
    }
    if (rewind.rewindFiles) {
      throw RequestError.invalidParams(
        undefined,
        "rewindFiles is not supported yet (gap-8 Phase 4)",
      );
    }
    let uuid = resolveRewindUuid(session.messageIdToUuid, rewind.messageId);
    if (uuid === undefined) {
      // Backfill once from the persisted transcript and retry (the live map may be
      // cold for a session adopted this process, or an early-turn id).
      await backfillMessageMap(session, sdkSessionId, cwd);
      uuid = resolveRewindUuid(session.messageIdToUuid, rewind.messageId);
    }
    if (uuid === undefined) {
      throw RequestError.resourceNotFound(rewind.messageId);
    }
    return uuid;
  }

  /** Record a persisted transcript into the session's full id index (user +
   *  assistant, role-tagged) AND the assistant `messageIdToUuid` projection that
   *  `resolveRewindUuid` reads (gap-8 "record all the ids"). Idempotent. */
  function indexTranscript(session: Session, messages: ReadonlyArray<SessionMessage>): void {
    const built = buildMessageIndex(messages);
    for (const entry of built.order) {
      if (!session.index.byAcpId.has(entry.acpMessageId)) {
        session.index.order.push(entry);
      }
      session.index.byAcpId.set(entry.acpMessageId, entry);
      if (entry.role === "assistant") {
        session.messageIdToUuid.set(entry.acpMessageId, entry.uuid);
      }
    }
  }

  /** Backfill the id index + `messageIdToUuid` from the persisted transcript (no
   *  model re-run) — for resolving a rewind point not yet in the live map. */
  async function backfillMessageMap(
    session: Session,
    sdkSessionId: string,
    cwd: string,
  ): Promise<void> {
    const messages = (await backend.getSessionMessages(sdkSessionId, {
      dir: cwd,
    })) as unknown as SessionMessage[];
    indexTranscript(session, messages);
  }

  /**
   * Replay a loaded session's persisted history as `session/update` notifications,
   * folding each message through the SAME reducer as the live path. The reducer
   * never emits `user_message_chunk` (it maps only tool_result blocks), so past USER
   * prompts are injected here, outside `reduce`, keeping the reducer pure and the
   * live goldens untouched. Also backfills `messageIdToUuid` for later fork/rewind.
   */
  async function replaySessionHistory(
    acpSessionId: string,
    session: Session,
    cwd: string,
  ): Promise<void> {
    const sdkSessionId = session.sdkSessionId ?? acpSessionId; // unified id
    const messages = (await backend.getSessionMessages(sdkSessionId, {
      dir: cwd,
    })) as unknown as SessionMessage[];
    indexTranscript(session, messages); // record the full id index (user + assistant)
    const state = createInitialState();
    state.cwd = session.cwd;
    state.messageIdToUuid = session.messageIdToUuid; // backfill as we replay
    for (const sm of messages) {
      const userText = userMessageText(sm);
      if (userText !== undefined) {
        await conn.sessionUpdate({
          sessionId: acpSessionId,
          update: userMessageChunk(userText, messageIdOf(sm)),
        });
        continue;
      }
      const result = reduce(state, sessionMessageToSdk(sm) as SdkMessage);
      await applyReduceResult(conn, acpSessionId, result);
    }
  }

  return {
    newSession(params: NewSessionRequest): NewSessionResponse {
      const sessionId = randomUUID();
      claimOwnership(sessionId); // register ownership + teardown hook (fresh uuid → always ok)
      sessions.set(sessionId, newSessionRecord(params.cwd, undefined));
      return { sessionId };
    },

    async prompt(params: PromptRequest): Promise<PromptResponse> {
      const session = requireSession(params.sessionId);
      const isLongLived = backend.mode === "long-lived";
      // Peek (do NOT clear yet — NEW-B) the armed rewind point to decide the op kind:
      // a rewind-armed prompt is an EXCLUSIVE control op (RC-4) so a concurrent steer
      // can't push onto the input mid-recreation. If enter() rejects busy, resumeAt
      // stays armed for a retry (clearing it before the throw would silently lose it).
      const rewindArmed = session.resumeAt !== undefined;
      const release = enter(
        session,
        params.sessionId,
        rewindArmed ? "control" : "prompt",
        isLongLived,
      ); // sync guard set before any await
      // Seam B (§2): the per-turn telemetry context (undefined when no pipeline → NO calls,
      // zero behaviour change). Declared here so the finally can settle+clear it, but the
      // registration + onTurnStart happen INSIDE the try (below) so a rejecting onTurnStart
      // still runs the finally (never leaks the `enter` gate / orphans the ctx — P2 review).
      const ctx = pipeline?.hasStages
        ? pipeline.makeContext({ sessionId: params.sessionId, transport })
        : undefined;
      // The manager-level outcome delivered to onTurnSettle. Assigned on every exit — a
      // normal return sets it from the settle; a throw synthesizes an error outcome
      // (below) so an error turn still produces a telemetry record (R2-1).
      let outcome: TurnOutcome | undefined;
      try {
        if (ctx) {
          // Register the ctx for the Seam-A decorator to tally into (keyed by sessionId,
          // HIGH-1), then fire onTurnStart — inside the try so the finally always runs.
          activeCtx.set(params.sessionId, ctx);
          await pipeline!.onTurnStart(ctx);
        }
        const text = extractPromptText(params.prompt as Array<{ type?: string; text?: string }>);
        // gap-8 in-place rewind: consume the one-shot armed truncation point (now that
        // enter succeeded).
        const resumeAt = session.resumeAt;
        session.resumeAt = undefined;
        // Phase E B4: a forced interrupt-and-redirect on THIS prompt (stop the current
        // turn NOW, don't wait for a tool boundary). Long-lived only (per-turn MA has no
        // live query to interrupt-then-redirect).
        const interrupt =
          (params._meta as ClaudeRequestMeta | undefined)?.claudeCode?.interrupt === true;

        if (isLongLived) {
          // Mark active BEFORE admitSpawn so a concurrent admit can never pick THIS
          // session as an eviction victim during its own admit (review HIGH TOCTOU);
          // then admit the lazy spawn under the ceiling (evicts an idle session if at
          // capacity; no-op in stdio).
          registry?.markActive(params.sessionId, true);
          if (registry && (await registry.admitSpawn(params.sessionId)) === "at-capacity") {
            throw RequestError.internalError(
              undefined,
              "server is at session capacity; retry later",
            );
          }
          const runtime = ensureRuntime(session, params.sessionId);
          try {
            const submitOpts =
              resumeAt !== undefined || interrupt
                ? {
                    ...(resumeAt !== undefined ? { resumeAt } : {}),
                    ...(interrupt ? { interrupt: true } : {}),
                  }
                : undefined;
            const settle = await runtime.submit(text, submitOpts);
            outcome = settle; // the manager-level TurnOutcome (cost/model/numTurns) for Seam B
            return {
              stopReason: settle.stopReason as PromptResponse["stopReason"],
              usage: settle.usage as PromptResponse["usage"],
              // Forward `_meta` (Phase E: a superseded turn carries
              // `_meta.claudeCode.steered` — DE-2 — so the client can distinguish a
              // steer from a plain cancel; dropping it here would break the wire contract).
              ...(settle._meta != null ? { _meta: settle._meta } : {}),
            };
          } catch (err) {
            // A query-creation failure (e.g. resume-not-found) husks the runtime;
            // reclaim it (delete + release the spawn slot/ownership) so it doesn't
            // hold a ceiling slot as an unusable husk. (LOW-2: preserved inside Seam B.)
            if (registry && session.runtime?.isClosed()) {
              await teardownSession(params.sessionId);
            }
            throw err;
          }
        }

        // Per-turn (MA) backend: a fresh query per prompt, folded through driveTurn.
        const state = createInitialState();
        state.cwd = session.cwd;
        state.messageIdToUuid = session.messageIdToUuid;
        const abort = new AbortController();
        session.abort = abort;
        // R1: a brand-new session adopts the ACP id as the SDK session id; thereafter resume.
        const firstPrompt = session.sdkSessionId === undefined;
        const stream = backend.runTurn({
          prompt: text,
          cwd: session.cwd,
          sessionId: params.sessionId,
          firstPrompt,
          sdkSessionId: session.sdkSessionId,
          resumeSessionAt: resumeAt,
          abort,
          resolvePermission: createCanUseTool(conn, params.sessionId, session.cwd),
          onSessionId: (id) => {
            session.sdkSessionId = id;
          },
        });
        const settle = await driveTurn(stream, state, params.sessionId, conn);
        outcome = settle; // TurnSettle is TurnOutcome-compatible (usage present)
        return {
          stopReason: settle.stopReason as PromptResponse["stopReason"],
          usage: settle.usage as PromptResponse["usage"],
        };
      } catch (err) {
        // A thrown turn (husk / at-capacity / stream-death) still gets a synthesized error
        // outcome so onTurnSettle fires with a valid record (R2-1); the ORIGINAL error
        // propagates unchanged.
        if (ctx) {
          outcome = { stopReason: "error", errorKind: err instanceof Error ? err.name : "unknown" };
        }
        throw err;
      } finally {
        // Unconditional cleanup FIRST — must run even if the emit throws (MEDIUM-1), else a
        // rejecting telemetry hook would wedge the session under D3 serialization.
        release();
        // RC-2: mark idle by SESSION SPAN, not per-prompt. Under a steer TWO prompts
        // run concurrently; the first to finish must NOT mark the session idle while
        // the other turn is still in flight (a mid-steer idle → an eviction victim).
        if (!(session.runtime?.isBusy() ?? false)) {
          registry?.markActive(params.sessionId, false);
        }
        // Seam B settle emit — fail-open + guarded so it can NEVER mask the turn error or
        // block cleanup. Then drop this turn's context with an identity guard: a concurrent
        // steer may have already replaced the sessionId's active ctx with a newer turn's.
        if (ctx) {
          try {
            await pipeline!.onTurnSettle(
              ctx,
              outcome ?? { stopReason: "error", errorKind: "unknown" },
            );
          } catch (e) {
            console.error("[claude-acp] telemetry onTurnSettle failed:", e);
          }
          if (activeCtx.get(params.sessionId) === ctx) {
            activeCtx.delete(params.sessionId);
          }
        }
      }
    },

    async cancel(params: CancelNotification): Promise<void> {
      const session = sessions.get(params.sessionId);
      if (!session) {
        return;
      }
      if (backend.mode === "long-lived") {
        // A never-prompted session has no runtime → correct no-op.
        await session.runtime?.cancel();
      } else {
        session.abort?.abort();
      }
    },

    async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
      // Adopt the (possibly cross-process, unified) id, then replay the persisted
      // transcript as session/update notifications so a fresh client sees the full
      // conversation — no model re-run. (History replay is what distinguishes
      // loadSession from resumeSession.)
      const session = adopt(params.sessionId, params.cwd);
      const release = enter(session, params.sessionId, "control", backend.mode === "long-lived");
      try {
        await replaySessionHistory(params.sessionId, session, params.cwd);
        return {};
      } finally {
        release();
      }
    },

    async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
      // The unified ACP id IS the SDK session id (R1) — adopt it so the next prompt
      // resumes the persisted transcript. (History replay is loadSession's job.)
      const session = adopt(params.sessionId, params.cwd);
      const release = enter(session, params.sessionId, "control", backend.mode === "long-lived");
      try {
        // gap-8 in-place rewind: with _meta.claudeCode.rewind.{messageId}, resolve the
        // truncation point and ARM it — the next prompt recreates the query at that
        // point (long-lived) / passes options.resumeSessionAt (per-turn).
        const sdkSessionId = session.sdkSessionId ?? params.sessionId;
        const uuid = await rewindPoint(session, sdkSessionId, params.cwd, params._meta);
        if (uuid !== undefined) {
          session.resumeAt = uuid;
        }
        return {};
      } finally {
        release();
      }
    },

    async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
      const src = adopt(params.sessionId, params.cwd);
      const release = enter(src, params.sessionId, "control", backend.mode === "long-lived");
      try {
        const srcSdkId = src.sdkSessionId;
        if (srcSdkId === undefined) {
          // A session that never ran a prompt has no SDK transcript to fork.
          throw RequestError.resourceNotFound(params.sessionId);
        }
        // gap-8: by-message fork when the request carries _meta.claudeCode.rewind;
        // whole-session fork otherwise.
        const upToMessageId = await rewindPoint(src, srcSdkId, params.cwd, params._meta);
        const forked = await backend.forkSession(srcSdkId, {
          dir: params.cwd,
          ...(upToMessageId !== undefined ? { upToMessageId } : {}),
        });
        const newId = forked.sessionId;
        const child = newSessionRecord(params.cwd, newId);
        // Carry the resolution map so the fork can itself be forked by message.
        child.messageIdToUuid = new Map(src.messageIdToUuid);
        claimOwnership(newId); // register the fork's own ownership (fresh id)
        sessions.set(newId, child);
        return { sessionId: newId };
      } finally {
        release();
      }
    },

    async setSessionConfigOption(
      params: SetSessionConfigOptionRequest,
    ): Promise<SetSessionConfigOptionResponse> {
      const session = requireSession(params.sessionId);
      if (params.configId !== MODEL_CONFIG_ID) {
        throw RequestError.invalidParams(undefined, `unknown config option: ${params.configId}`);
      }
      // The model select carries a value id (no `type:"boolean"` discriminator).
      const value = (params as { value?: unknown }).value;
      if (typeof value !== "string") {
        throw RequestError.invalidParams(undefined, "model config option requires a string value");
      }
      // Phase E gate (RC-1): setModel uses its OWN gate — it serializes concurrent
      // setModels (configBusy) but NEVER rejects on a turn/prompt in flight (B3: a
      // mid-turn model switch is legal and takes effect on the NEXT turn). It only
      // delegates to the live query (or holds the value until the runtime spawns).
      const release = enter(session, params.sessionId, "setModel", backend.mode === "long-lived");
      try {
        session.configModel = value; // wire echo (+ pre-spawn hold, seeded at ensureRuntime)
        if (session.runtime) {
          await session.runtime.setModel(value);
        }
        return { configOptions: [buildModelConfigOption(session.availableModels ?? [], value)] };
      } finally {
        release();
      }
    },

    noteClientCapabilities(caps: ClientCapabilities | undefined): void {
      // Gate the late model advertisement on the client having advertised session
      // config-option support. `session.configOptions` has only a `boolean?` sub-cap
      // (no `select?`), so we gate on the object's PRESENCE (RC-6): a config-options-
      // aware client opts in, a neutral client never receives a `config_option_update`.
      clientSupportsConfigOptions = caps?.session?.configOptions != null;
    },

    async dispose(): Promise<void> {
      // Snapshot the ids — teardownSession deletes from the map mid-iteration. Route
      // through teardownSession so each session releases its registry ownership +
      // spawn slot (else a server would leak ceiling slots on a connection close).
      const ids = [...sessions.keys()];
      await Promise.all(ids.map((id) => teardownSession(id)));
      sessions.clear();
    },
  };
}
