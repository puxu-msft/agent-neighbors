import {
  query,
  forkSession,
  getSessionMessages,
  type CanUseTool,
} from "@anthropic-ai/claude-agent-sdk";
import type { SdkMessage } from "../reducer/types.ts";
import { claudeBuildFromInit, driftWarning, isBuildDrift } from "../version.ts";
import type { Driver, RunTurnParams } from "./types.ts";

/** The SDK functions the local driver depends on — injectable so tests can spy/stub. */
export interface AgentSdk {
  query: typeof query;
  forkSession: typeof forkSession;
  getSessionMessages: typeof getSessionMessages;
}

export const defaultAgentSdk: AgentSdk = { query, forkSession, getSessionMessages };

/**
 * The local execution backend: drives `@anthropic-ai/claude-agent-sdk` in-process. This is the
 * extraction of the former inline `sdk.query(...)` + `tapSessionId` block — behaviourally identical,
 * so the existing session/turn/reducer tests stay green.
 */
export function createLocalSdkDriver(sdk: AgentSdk = defaultAgentSdk): Driver {
  return {
    runTurn(params: RunTurnParams): AsyncIterable<SdkMessage> {
      const q = sdk.query({
        prompt: params.prompt,
        options: {
          cwd: params.cwd,
          ...(params.firstPrompt
            ? { sessionId: params.sessionId }
            : { resume: params.sdkSessionId }),
          ...(!params.firstPrompt && params.resumeSessionAt !== undefined
            ? { resumeSessionAt: params.resumeSessionAt }
            : {}),
          abortController: params.abort,
          canUseTool: params.resolvePermission as unknown as CanUseTool,
        },
      });
      return tapSessionId(q, params.onSessionId);
    },
    forkSession: (sdkSessionId, opts) => sdk.forkSession(sdkSessionId, opts),
    getSessionMessages: (sdkSessionId, opts) =>
      sdk.getSessionMessages(sdkSessionId, opts) as unknown as Promise<unknown[]>,
  };
}

/** Pass SDK messages through, capturing the session id from system:init for resume + warning once on a claude build drift. */
async function* tapSessionId(
  q: AsyncIterable<unknown>,
  onSessionId: (id: string) => void,
): AsyncIterable<SdkMessage> {
  for await (const raw of q) {
    const msg = raw as SdkMessage & { session_id?: string; claude_code_version?: unknown };
    if (msg.type === "system" && msg.subtype === "init") {
      if (typeof msg.session_id === "string") onSessionId(msg.session_id);
      warnOnBuildDrift(claudeBuildFromInit(msg));
    }
    yield msg;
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
