import { PROTOCOL_VERSION, type Agent } from "@agentclientprotocol/sdk";
import type {
  AuthenticateRequest,
  InitializeRequest,
  InitializeResponse,
} from "@agentclientprotocol/sdk";
import { AGENT_NAME, AGENT_VERSION } from "./meta.ts";
import { buildAgentCapabilities } from "./capabilities.ts";
import {
  createSessionManager,
  createSessionManagerWithDriver,
  defaultAgentSdk,
  type AgentSdk,
  type ServerHooks,
} from "./session.ts";
import { backendFromEnv } from "./driver/config.ts";
import { createManagedAgentsDriver } from "./driver/managed-agents.ts";
import { createClientToolRegistry } from "./driver/client-tools.ts";
import {
  registerAcpClientTools,
  type AcpClientCapabilities,
  type FsCapableConnection,
} from "./driver/acp-client-tools.ts";
import type { TurnConnection } from "./turn.ts";

/** The forked ACP agent, plus `dispose()` to tear down all sessions when the connection closes. */
export type DisposableAgent = Agent & { dispose(): Promise<void> };

/**
 * The forked ACP agent: maps an execution backend's stream to ACP through the deterministic reducer
 * (see src/reducer/). This is the thin I/O shell — the session lifecycle (newSession/prompt/cancel +
 * gap-8 fork/resume) lives in {@link createSessionManager}, the mapping in the reducer. The backend is
 * chosen by {@link backendFromEnv}: the local Agent SDK by default (long-lived per-session query), or a
 * Managed-Agents `/v1/sessions` backend when CLAUDE_ACP_BACKEND=managed-agents. `sdk` is injectable so
 * tests can stub the local SDK. Exposes `dispose()` so a multi-connection server can release a closed
 * connection's sessions (the stdio entrypoint's process.exit also suffices for one-connection-per-process).
 */
export function createAgent(
  connection: TurnConnection,
  sdk: AgentSdk = defaultAgentSdk,
  hooks?: ServerHooks,
): DisposableAgent {
  const cfg = backendFromEnv();
  // The ACP client's capabilities (e.g. fs) become custom tools the MA-hosted agent can call back
  // through this connection (registered at initialize, below). Lazily read by the driver at session
  // create, so populating it after construction is fine. Unused by the local backend.
  const clientTools = createClientToolRegistry();
  const sessions =
    cfg.kind === "managed-agents"
      ? createSessionManagerWithDriver(
          connection,
          createManagedAgentsDriver(cfg, { clientTools }),
          hooks,
        )
      : createSessionManager(connection, sdk, hooks);
  return {
    initialize(params: InitializeRequest): InitializeResponse {
      // Surface the client's advertised fs capability as client tools (editor_read_file/_write_file).
      registerAcpClientTools(
        clientTools,
        connection as unknown as Partial<FsCapableConnection>,
        params.clientCapabilities as AcpClientCapabilities | undefined,
      );
      // Phase E: record whether the client supports session config options so the
      // manager knows whether to advertise the "model" config option late.
      sessions.noteClientCapabilities(params.clientCapabilities);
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
    // Phase E: model selection via the ACP session config-option surface (@experimental).
    setSessionConfigOption: sessions.setSessionConfigOption,
    // Tear down every live session when the connection closes (subprocess cleanup).
    dispose: sessions.dispose,
  };
}
