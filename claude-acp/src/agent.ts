import { randomUUID } from "node:crypto";
import { query, type CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { PROTOCOL_VERSION, type Agent } from "@agentclientprotocol/sdk";
import type {
  AuthenticateRequest,
  CancelNotification,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
} from "@agentclientprotocol/sdk";
import { AGENT_NAME, AGENT_VERSION } from "./meta.ts";
import { buildAgentCapabilities } from "./capabilities.ts";
import { createInitialState } from "./reducer/state.ts";
import type { SdkMessage } from "./reducer/types.ts";
import { createCanUseTool, driveTurn, extractPromptText, type TurnConnection } from "./turn.ts";
import { claudeBuildFromInit, driftWarning, isBuildDrift } from "./version.ts";

interface Session {
  cwd: string;
  /** The SDK session id (from system:init), used to resume on the next prompt. */
  sdkSessionId: string | undefined;
  abort: AbortController | undefined;
  /** ACP messageId → SDK message uuid, accumulated across the session's prompts so
   *  fork/rewind can resolve a client-cited messageId to the uuid the SDK levers
   *  key on (gap 8). Persistent per-session — the per-prompt reducer state aliases
   *  this instance, so the reducer keeps populating it (`reduce.ts` handleAssistant). */
  messageIdToUuid: Map<string, string>;
}

/**
 * The forked ACP agent: drives @anthropic-ai/claude-agent-sdk and maps its
 * stream to ACP through the deterministic reducer (see src/reducer/). This is
 * the I/O shell — all mapping logic lives in the reducer/turn modules; it is
 * validated end-to-end by the stdio smoke test (the live `query()` path can't be
 * covered in-process), so it is excluded from in-process coverage.
 */
export function createAgent(connection: TurnConnection): Agent {
  const sessions = new Map<string, Session>();

  return {
    initialize(_params: InitializeRequest): InitializeResponse {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: AGENT_NAME, version: AGENT_VERSION },
        agentCapabilities: buildAgentCapabilities(),
      };
    },

    newSession(params: NewSessionRequest): NewSessionResponse {
      const sessionId = randomUUID();
      sessions.set(sessionId, {
        cwd: params.cwd,
        sdkSessionId: undefined,
        abort: undefined,
        messageIdToUuid: new Map(),
      });
      return { sessionId };
    },

    authenticate(_params: AuthenticateRequest): void {
      // The local Claude CLI handles its own login; no ACP auth scheme in v1.
    },

    async prompt(params: PromptRequest): Promise<PromptResponse> {
      const session = sessions.get(params.sessionId);
      if (!session) {
        throw new Error(`unknown session: ${params.sessionId}`);
      }
      const text = extractPromptText(params.prompt as Array<{ type?: string; text?: string }>);
      const state = createInitialState();
      state.cwd = session.cwd;
      // gap 8: alias the persistent per-session map so the reducer's messageId→uuid
      // writes survive the prompt (for later fork/rewind resolution).
      state.messageIdToUuid = session.messageIdToUuid;

      const abort = new AbortController();
      session.abort = abort;

      const q = query({
        prompt: text,
        options: {
          cwd: session.cwd,
          resume: session.sdkSessionId,
          abortController: abort,
          // Our CanUseToolResult is structurally a PermissionResult; the cast
          // bridges our loose `updatedPermissions` typing to the SDK's.
          canUseTool: createCanUseTool(
            connection,
            params.sessionId,
            session.cwd,
          ) as unknown as CanUseTool,
        },
      });

      const settle = await driveTurn(tapSessionId(q, session), state, params.sessionId, connection);
      // stop_reason values pass through; cast bridges the raw SDK string to ACP's
      // StopReason union (Stage 1 turns settle as "end_turn").
      return {
        stopReason: settle.stopReason as PromptResponse["stopReason"],
        usage: settle.usage as PromptResponse["usage"],
      };
    },

    async cancel(params: CancelNotification): Promise<void> {
      sessions.get(params.sessionId)?.abort?.abort();
    },
  };
}

/** Pass SDK messages through, capturing the session id from system:init for resume. */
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

let warnedDrift = false;
/** Warn once (to stderr — never the ACP wire) if the live claude build drifted from the fixtures. */
function warnOnBuildDrift(build: string | undefined): void {
  if (!warnedDrift && build !== undefined && isBuildDrift(build)) {
    warnedDrift = true;
    console.error(driftWarning(build));
  }
}
