import { PROTOCOL_VERSION, type Agent } from "@agentclientprotocol/sdk";
import type { AuthenticateRequest, InitializeRequest, InitializeResponse } from "@agentclientprotocol/sdk";
import { AGENT_NAME, AGENT_VERSION } from "./meta.ts";
import { buildAgentCapabilities } from "./capabilities.ts";
import { createSessionManager, defaultAgentSdk, type AgentSdk } from "./session.ts";
import type { TurnConnection } from "./turn.ts";

/**
 * The forked ACP agent: drives @anthropic-ai/claude-agent-sdk and maps its stream
 * to ACP through the deterministic reducer (see src/reducer/). This is the thin
 * I/O shell — the session lifecycle (newSession/prompt/cancel + gap-8
 * fork/resume) lives in {@link createSessionManager}, the mapping in the reducer.
 * It is validated end-to-end by the stdio smoke test (the live `query()` path
 * can't be covered in-process), so it is excluded from in-process coverage. `sdk`
 * is injectable so tests can stub the SDK fns.
 */
export function createAgent(connection: TurnConnection, sdk: AgentSdk = defaultAgentSdk): Agent {
  const sessions = createSessionManager(connection, sdk);
  return {
    initialize(_params: InitializeRequest): InitializeResponse {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: AGENT_NAME, version: AGENT_VERSION },
        agentCapabilities: buildAgentCapabilities(),
      };
    },

    authenticate(_params: AuthenticateRequest): void {
      // The local Claude CLI handles its own login; no ACP auth scheme in v1.
    },

    newSession: sessions.newSession,
    prompt: sessions.prompt,
    cancel: sessions.cancel,
    // gap 8: session control. loadSession replays a persisted transcript;
    // resumeSession adopts a (possibly cross-process) session id; unstable_forkSession
    // forks the whole session, or — with _meta.claudeCode.rewind.{messageId} — forks
    // at a chosen message.
    loadSession: sessions.loadSession,
    resumeSession: sessions.resumeSession,
    unstable_forkSession: sessions.unstable_forkSession,
  };
}
