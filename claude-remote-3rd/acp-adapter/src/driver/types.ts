import type { SdkMessage } from "../reducer/types.ts";
import type { createCanUseTool } from "../turn.ts";

/**
 * The permission resolver shape: exactly what {@link createCanUseTool} returns — a positional
 * `(toolName, input, options) => Promise<CanUseToolResult>` callback (allow / deny / throw-on-cancel).
 * The local driver passes it straight to the SDK's `canUseTool`; the Managed-Agents driver (B2)
 * calls it out-of-band when a `requires_action` arrives. Reused, never re-implemented (no duplicated
 * permission mapping).
 */
export type ResolvePermission = ReturnType<typeof createCanUseTool>;

/** Everything a backend needs to run one prompt turn. The driver yields the internal `SdkMessage`
 *  stream the reducer already consumes, so `driveTurn`/`reduce`/`TurnConnection` stay backend-neutral. */
export interface RunTurnParams {
  prompt: string;
  cwd: string;
  /** The unified session id (ACP id == SDK session id, R1). */
  sessionId: string;
  /** True on the first prompt of a session (adopt the id); false → resume by `sdkSessionId`. */
  firstPrompt: boolean;
  /** The SDK/backend session id to resume (undefined on the first prompt). */
  sdkSessionId: string | undefined;
  /** gap-8 in-place rewind truncation point (local only; the MA driver ignores + warns). */
  resumeSessionAt: string | undefined;
  abort: AbortController;
  resolvePermission: ResolvePermission;
  /** Called with the backend session id captured from the stream's system/init, for resume. */
  onSessionId: (id: string) => void;
}

/** An execution backend for the ACP adapter. `LocalSdkDriver` wraps the local Agent SDK;
 *  `ManagedAgentsDriver` (B1) talks the Managed-Agents `/v1/sessions` wire. */
export interface Driver {
  runTurn(params: RunTurnParams): AsyncIterable<SdkMessage>;
  forkSession(
    sdkSessionId: string,
    opts: { dir: string; upToMessageId?: string },
  ): Promise<{ sessionId: string }>;
  getSessionMessages(sdkSessionId: string, opts: { dir: string }): Promise<unknown[]>;
}
