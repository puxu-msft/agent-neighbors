import { PROTOCOL_VERSION, type Agent } from "@agentclientprotocol/sdk";
import type { AuthenticateRequest, InitializeRequest, InitializeResponse } from "@agentclientprotocol/sdk";
import { AGENT_NAME, AGENT_VERSION } from "./meta.ts";
import { buildAgentCapabilities } from "./capabilities.ts";
import { createSessionManager, createSessionManagerWithDriver, defaultAgentSdk, type AgentSdk } from "./session.ts";
import { backendFromEnv } from "./driver/config.ts";
import { createManagedAgentsDriver } from "./driver/managed-agents.ts";
import type { TurnConnection } from "./turn.ts";

/**
 * The forked ACP agent: maps an execution backend's stream to ACP through the deterministic reducer
 * (see src/reducer/). This is the thin I/O shell — the session lifecycle (newSession/prompt/cancel +
 * gap-8 fork/resume) lives in {@link createSessionManager}, the mapping in the reducer. The backend is
 * chosen by {@link backendFromEnv}: the local Agent SDK by default, or a Managed-Agents `/v1/sessions`
 * backend when CLAUDE_ACP_BACKEND=managed-agents. `sdk` is injectable so tests can stub the local SDK.
 */
export function createAgent(connection: TurnConnection, sdk: AgentSdk = defaultAgentSdk): Agent {
  const cfg = backendFromEnv();
  const sessions = cfg.kind === "managed-agents"
    ? createSessionManagerWithDriver(connection, createManagedAgentsDriver(cfg))
    : createSessionManager(connection, sdk);
  return {
    initialize(_params: InitializeRequest): InitializeResponse {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: AGENT_NAME, version: AGENT_VERSION },
        agentCapabilities: buildAgentCapabilities(),
      };
    },

    authenticate(_params: AuthenticateRequest): void {
      // No ACP auth scheme: the local Claude CLI handles its own login; the Managed-Agents backend's
      // credentials (x-api-key / anthropic-beta) come from env (CLAUDE_ACP_API_KEY), not this call.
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
