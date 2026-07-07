import { createSdkMcpServer, type McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { readWebSearchConfig, webSearchConfigError, type WebSearchConfig } from "./config.ts";
import { webSearchTool } from "./tool.ts";
import { duckDuckGo } from "./providers/duckduckgo.ts";
import { tavily } from "./providers/tavily.ts";
import { brave } from "./providers/brave.ts";
import type { SearchProvider } from "./providers/types.ts";

/**
 * Map a validated {@link WebSearchConfig} → the `mcpServers` record threaded into the
 * local backend's `sdk.query` options (design §4/§8). The ONLY place config → an MCP
 * server. Returns `undefined` for `off` (and defensively for an unknown/incomplete
 * config the validator should have rejected) → byte-identical to today, no `mcpServers`.
 *
 * - `builtin` → an in-process `createSdkMcpServer` exposing `web_search` over the
 *   configured provider (default DuckDuckGo; Tavily/Brave keyed).
 * - `external` → the operator's MCP spec forwarded VERBATIM ("bring your own search MCP").
 *
 * Called ONCE at front-end startup; the result is env-derived + stateless and threaded by
 * reference (a shared `createSdkMcpServer` instance is safe — it only closes over the
 * provider, design §8).
 */
export function buildWebSearchMcp(
  cfg: WebSearchConfig,
): Record<string, McpServerConfig> | undefined {
  if (cfg.mode === "builtin") {
    const provider = makeProvider(cfg);
    const server = createSdkMcpServer({
      name: "websearch",
      tools: [webSearchTool(provider, { maxResults: cfg.maxResults, timeoutMs: cfg.timeoutMs })],
    });
    return { websearch: server };
  }
  if (cfg.mode === "external" && cfg.mcpSpec !== undefined) {
    // The external spec is a process/URL transport (stdio/sse/http) — all valid
    // `McpServerConfig` arms. `McpServerConfigForProcessTransport` additionally allows the
    // instance-less `McpSdkServerConfig` arm (which an operator env never supplies), so the
    // widening cast is safe for every value an operator can actually configure.
    return { websearch: cfg.mcpSpec as McpServerConfig };
  }
  return undefined;
}

/**
 * Read config from `env`, VALIDATE it fail-closed, then build. Throws on any misconfig so
 * the fail-closed guarantee is COLOCATED with the build (a caller that reaches for the
 * env-derived servers can't silently get off-behavior on a typo'd `CLAUDE_ACP_WEB_SEARCH`).
 * The front-ends validate + `process.exit(2)` explicitly at startup; this covers any other
 * caller (e.g. `createAcpServer`'s default) with the same fail-closed contract.
 */
export function buildWebSearchMcpFromEnv(
  env: Record<string, string | undefined>,
): Record<string, McpServerConfig> | undefined {
  const cfg = readWebSearchConfig(env);
  const err = webSearchConfigError(cfg);
  if (err !== undefined) {
    throw new Error(`web_search misconfigured: ${err}`);
  }
  return buildWebSearchMcp(cfg);
}

/** Instantiate the configured builtin provider. Throws on an unknown provider / missing
 *  key — {@link webSearchConfigError} should have rejected these at startup, so reaching
 *  here is a programmer error, surfaced (never swallowed) rather than silently degraded. */
function makeProvider(cfg: WebSearchConfig): SearchProvider {
  const provider = cfg.provider;
  if (typeof provider === "object") {
    throw new Error(
      `web_search: unknown provider "${provider.unknown}" (validation should have rejected this)`,
    );
  }
  switch (provider) {
    case "duckduckgo":
      return duckDuckGo();
    case "tavily":
    case "brave": {
      if (cfg.apiKey === undefined) {
        throw new Error(
          `web_search: ${provider} requires an API key (validation should have rejected this)`,
        );
      }
      return provider === "tavily" ? tavily({ apiKey: cfg.apiKey }) : brave({ apiKey: cfg.apiKey });
    }
    default:
      // Exhaustive over WebSearchProvider; a new provider added without a case lands here.
      throw new Error(`web_search: unhandled provider "${String(provider)}"`);
  }
}
