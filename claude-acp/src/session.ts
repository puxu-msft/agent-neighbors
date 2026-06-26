import { randomUUID } from "node:crypto";
import {
  query,
  forkSession,
  getSessionMessages,
  type CanUseTool,
} from "@anthropic-ai/claude-agent-sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import type {
  CancelNotification,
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
} from "@agentclientprotocol/sdk";
import { createInitialState } from "./reducer/state.ts";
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
import type { SdkMessage } from "./reducer/types.ts";
import type { ClaudeRequestMeta } from "./meta-schema.ts";
import { createCanUseTool, driveTurn, extractPromptText, type TurnConnection } from "./turn.ts";
import { claudeBuildFromInit, driftWarning, isBuildDrift } from "./version.ts";

/** Per-session lifecycle state. The ACP sessionId IS the SDK session id (unified,
 *  R1) so a client can persist one id and reconnect. */
interface Session {
  cwd: string;
  /** The SDK session id (== the ACP id after the first prompt / for forked & adopted
   *  sessions), used to resume on the next prompt. */
  sdkSessionId: string | undefined;
  abort: AbortController | undefined;
  /** ACP messageId → SDK message uuid, accumulated across prompts (gap 8). The
   *  assistant projection that `resolveRewindUuid` reads. */
  messageIdToUuid: Map<string, string>;
  /** The complete per-session message index (gap-8 "record all the ids"): every
   *  user + assistant id→uuid, role-tagged, in order. The assistant subset mirrors
   *  `messageIdToUuid`; the user subset is what a future `rewindFiles` needs. Built
   *  from the persisted transcript (`getSessionMessages`) at load/backfill time. */
  index: MessageIndex;
  /** gap-8 in-place rewind: a one-shot SDK assistant uuid armed by `session/resume`
   *  + `_meta.claudeCode.rewind`; the next prompt passes it as `options.resumeSessionAt`
   *  (which truncates the conversation at that point — confirmed by exp/gap-8-in-place-rewind)
   *  then clears it. */
  resumeAt: string | undefined;
  /** R4: a prompt or a fork/resume op is in flight — reject overlapping ops. */
  busy: boolean;
}

/** The SDK functions the manager depends on — injectable so tests can spy/stub. */
export interface AgentSdk {
  query: typeof query;
  forkSession: typeof forkSession;
  getSessionMessages: typeof getSessionMessages;
}

export const defaultAgentSdk: AgentSdk = { query, forkSession, getSessionMessages };

export interface SessionManager {
  newSession(params: NewSessionRequest): NewSessionResponse;
  prompt(params: PromptRequest): Promise<PromptResponse>;
  cancel(params: CancelNotification): Promise<void>;
  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse>;
  resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse>;
  unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse>;
}

function newSessionRecord(cwd: string, sdkSessionId: string | undefined): Session {
  return {
    cwd,
    sdkSessionId,
    abort: undefined,
    messageIdToUuid: new Map(),
    index: { byAcpId: new Map(), order: [] },
    resumeAt: undefined,
    busy: false,
  };
}

/**
 * The session lifecycle (newSession / prompt / cancel / resume / fork). Drives the
 * Agent SDK per prompt (fresh `query({resume})`) and folds its stream through the
 * deterministic reducer (see turn.ts). gap-8 adds fork-by-message: a `session/fork`
 * with `_meta.claudeCode.rewind.{messageId}` resolves the id to the SDK uuid and
 * slices the fork at that point (`forkSession({upToMessageId})`).
 */
export function createSessionManager(
  connection: TurnConnection,
  sdk: AgentSdk = defaultAgentSdk,
): SessionManager {
  const sessions = new Map<string, Session>();

  function requireSession(sessionId: string): Session {
    const session = sessions.get(sessionId);
    if (!session) {
      throw RequestError.resourceNotFound(sessionId);
    }
    return session;
  }

  /** Get a session, or ADOPT an external id (resume/fork of a session this process
   *  didn't create — the unified id IS the SDK session id, R1). */
  function adopt(sessionId: string, cwd: string): Session {
    const existing = sessions.get(sessionId);
    if (existing) {
      existing.cwd = cwd;
      return existing;
    }
    const session = newSessionRecord(cwd, sessionId);
    sessions.set(sessionId, session);
    return session;
  }

  function enter(session: Session, sessionId: string): void {
    if (session.busy) {
      // R4: a prompt or fork/resume is in flight — reject the overlapping op with a
      // typed ACP error (not a plain Error) so the client can distinguish it.
      throw RequestError.invalidRequest(undefined, `session busy: ${sessionId}`);
    }
    session.busy = true;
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
      throw RequestError.invalidParams(undefined, "rewindFiles is not supported yet (gap-8 Phase 4)");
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
    const messages = (await sdk.getSessionMessages(sdkSessionId, { dir: cwd })) as unknown as SessionMessage[];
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
    const messages = (await sdk.getSessionMessages(sdkSessionId, { dir: cwd })) as unknown as SessionMessage[];
    indexTranscript(session, messages); // record the full id index (user + assistant)
    const state = createInitialState();
    state.cwd = session.cwd;
    state.messageIdToUuid = session.messageIdToUuid; // backfill as we replay
    for (const sm of messages) {
      const userText = userMessageText(sm);
      if (userText !== undefined) {
        await connection.sessionUpdate({
          sessionId: acpSessionId,
          update: userMessageChunk(userText, messageIdOf(sm)),
        });
        continue;
      }
      const result = reduce(state, sessionMessageToSdk(sm) as SdkMessage);
      for (const frame of result.frames) {
        await connection.sessionUpdate({ sessionId: acpSessionId, update: frame });
      }
      for (const event of result.events ?? []) {
        await connection.notify("_claude/event", { sessionId: acpSessionId, event });
      }
    }
  }

  return {
    newSession(params: NewSessionRequest): NewSessionResponse {
      const sessionId = randomUUID();
      sessions.set(sessionId, newSessionRecord(params.cwd, undefined));
      return { sessionId };
    },

    async prompt(params: PromptRequest): Promise<PromptResponse> {
      const session = requireSession(params.sessionId);
      enter(session, params.sessionId);
      try {
        const text = extractPromptText(
          params.prompt as Array<{ type?: string; text?: string }>,
        );
        const state = createInitialState();
        state.cwd = session.cwd;
        state.messageIdToUuid = session.messageIdToUuid; // gap-8 phase-1 alias

        const abort = new AbortController();
        session.abort = abort;
        // R1: a brand-new session (no SDK transcript yet) adopts the ACP id as the
        // SDK session id (unified, cross-process resumable); thereafter resume by it.
        const firstPrompt = session.sdkSessionId === undefined;
        // gap-8 in-place rewind: apply a one-shot armed truncation point (only valid
        // with `resume`, which is set whenever firstPrompt is false), then clear it.
        const resumeAt = session.resumeAt;
        session.resumeAt = undefined;

        const q = sdk.query({
          prompt: text,
          options: {
            cwd: session.cwd,
            ...(firstPrompt
              ? { sessionId: params.sessionId }
              : { resume: session.sdkSessionId }),
            ...(!firstPrompt && resumeAt !== undefined ? { resumeSessionAt: resumeAt } : {}),
            abortController: abort,
            canUseTool: createCanUseTool(
              connection,
              params.sessionId,
              session.cwd,
            ) as unknown as CanUseTool,
          },
        });

        const settle = await driveTurn(
          tapSessionId(q, session),
          state,
          params.sessionId,
          connection,
        );
        return {
          stopReason: settle.stopReason as PromptResponse["stopReason"],
          usage: settle.usage as PromptResponse["usage"],
        };
      } finally {
        session.busy = false;
      }
    },

    async cancel(params: CancelNotification): Promise<void> {
      sessions.get(params.sessionId)?.abort?.abort();
    },

    async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
      // Adopt the (possibly cross-process, unified) id, then replay the persisted
      // transcript as session/update notifications so a fresh client sees the full
      // conversation — no model re-run. (History replay is what distinguishes
      // loadSession from resumeSession.)
      const session = adopt(params.sessionId, params.cwd);
      enter(session, params.sessionId);
      try {
        await replaySessionHistory(params.sessionId, session, params.cwd);
        return {};
      } finally {
        session.busy = false;
      }
    },

    async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
      // The unified ACP id IS the SDK session id (R1) — adopt it so the next prompt
      // resumes the persisted transcript. (History replay is loadSession's job.)
      const session = adopt(params.sessionId, params.cwd);
      enter(session, params.sessionId);
      try {
        // gap-8 in-place rewind: with _meta.claudeCode.rewind.{messageId}, resolve the
        // truncation point and ARM it — the next prompt passes options.resumeSessionAt,
        // discarding the turns after that message (confirmed truncating, exp/gap-8-in-place-rewind).
        const sdkSessionId = session.sdkSessionId ?? params.sessionId;
        const uuid = await rewindPoint(session, sdkSessionId, params.cwd, params._meta);
        if (uuid !== undefined) {
          session.resumeAt = uuid;
        }
        return {};
      } finally {
        session.busy = false;
      }
    },

    async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
      const src = adopt(params.sessionId, params.cwd);
      enter(src, params.sessionId);
      try {
        const srcSdkId = src.sdkSessionId;
        if (srcSdkId === undefined) {
          // A session that never ran a prompt has no SDK transcript to fork.
          throw RequestError.resourceNotFound(params.sessionId);
        }
        // gap-8: by-message fork when the request carries _meta.claudeCode.rewind;
        // whole-session fork otherwise.
        const upToMessageId = await rewindPoint(src, srcSdkId, params.cwd, params._meta);
        const forked = await sdk.forkSession(srcSdkId, {
          dir: params.cwd,
          ...(upToMessageId !== undefined ? { upToMessageId } : {}),
        });
        const newId = forked.sessionId;
        const child = newSessionRecord(params.cwd, newId);
        // Carry the resolution map so the fork can itself be forked by message.
        child.messageIdToUuid = new Map(src.messageIdToUuid);
        sessions.set(newId, child);
        return { sessionId: newId };
      } finally {
        src.busy = false;
      }
    },
  };

  /** Pass SDK messages through, capturing the session id from system:init for
   *  resume + warning once on a claude build drift. */
  async function* tapSessionId(
    q: AsyncIterable<unknown>,
    session: Session,
  ): AsyncIterable<SdkMessage> {
    for await (const raw of q) {
      const msg = raw as SdkMessage & { session_id?: string; claude_code_version?: unknown };
      if (msg.type === "system" && msg.subtype === "init") {
        if (typeof msg.session_id === "string") {
          session.sdkSessionId = msg.session_id;
        }
        warnOnBuildDrift(claudeBuildFromInit(msg));
      }
      yield msg;
    }
  }
}

let warnedDrift = false;
/** Warn once (to stderr — never the ACP wire) if the live claude build drifted. */
function warnOnBuildDrift(build: string | undefined): void {
  if (!warnedDrift && build !== undefined && isBuildDrift(build)) {
    warnedDrift = true;
    console.error(driftWarning(build));
  }
}
