/** Which execution backend the ACP adapter drives. */
export type BackendKind = "local" | "managed-agents";

export interface BackendConfig {
  kind: BackendKind;
  /** Managed-Agents base URL (e.g. http://localhost:8787) — required when kind is "managed-agents". */
  maBaseUrl?: string;
  /** API key sent as x-api-key to the MA backend (no-op'd by the local impersonator, but required by the wire). */
  apiKey?: string;
  /** anthropic-beta header value. */
  beta?: string;
}

const DEFAULT_BETA = "managed-agents-2026-04-01";

/**
 * Read the backend config from the environment. Defaults to the local Agent SDK; set
 * CLAUDE_ACP_BACKEND=managed-agents (+ CLAUDE_ACP_MA_BASE_URL, CLAUDE_ACP_API_KEY) to drive a
 * Managed-Agents `/v1/sessions` backend instead. This is the adapter's first env read (B0/R7).
 */
export function backendFromEnv(
  env: Record<string, string | undefined> = process.env,
): BackendConfig {
  const kind: BackendKind =
    env.CLAUDE_ACP_BACKEND === "managed-agents" ? "managed-agents" : "local";
  return {
    kind,
    maBaseUrl: env.CLAUDE_ACP_MA_BASE_URL,
    apiKey: env.CLAUDE_ACP_API_KEY,
    beta: env.CLAUDE_ACP_BETA ?? DEFAULT_BETA,
  };
}
