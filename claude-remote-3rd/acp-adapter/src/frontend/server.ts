import type { Config } from "../config.ts";

/**
 * The `server` front-end: a long-lived WS/HTTP listener that runs the engine
 * in-process behind the SDK's `AcpServer` (per-connection agent factory). Built in
 * Phase 2 of docs/ws-http-server-plan.md — this is the stub the dispatcher calls so
 * the front-end seam exists before the transport does.
 */
export function runServer(_cfg: Config): never {
  throw new Error(
    "[claude-acp] server mode is not built yet (Phase 2 of the WS/HTTP server plan). " +
      "Use the stdio agent (CLAUDE_ACP_MODE unset or =agent).",
  );
}
