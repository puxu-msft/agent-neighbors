import type { McpServerConfigForProcessTransport } from "@anthropic-ai/claude-agent-sdk";

/**
 * Web-search configuration (design §7): operator-locked + env-only (never client-
 * overridable — enabling web egress is the operator's decision, the same trust tier as
 * choosing to run the adapter). Pure + unit-tested; validated at front-end startup by
 * {@link webSearchConfigError} (fail-closed, `serverConfigError`-style).
 */

export type WebSearchProvider = "duckduckgo" | "tavily" | "brave";

/** The parsed mode. An unrecognized value is preserved as `{ unknown }` so the validator
 *  can distinguish an explicit/implicit `off` from a TYPO (which must fail loudly, not
 *  silently disable — design §7, unlike `readConfig`'s silent mode default). */
export type WebSearchMode = "off" | "builtin" | "external" | { unknown: string };

export interface WebSearchConfig {
  mode: WebSearchMode;
  /** Builtin provider; an unrecognized value is preserved as `{ unknown }` for the validator. */
  provider: WebSearchProvider | { unknown: string };
  /** API key for tavily/brave (undefined for the keyless duckduckgo default). */
  apiKey: string | undefined;
  /** Default result cap (also clamped 1..20 by the tool). */
  maxResults: number;
  /** Per-search timeout in ms (wired into the tool's AbortController). */
  timeoutMs: number;
  /** External mode: the parsed MCP server spec, or undefined if absent/unparseable. */
  mcpSpec: McpServerConfigForProcessTransport | undefined;
  /** The raw external-MCP JSON string (present-but-unparseable vs absent, for the validator). */
  mcpRaw: string | undefined;
}

type Env = Record<string, string | undefined>;

const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_TIMEOUT_MS = 10_000;

/** Parse the environment into a {@link WebSearchConfig}. Pure: no I/O, no network, no
 *  validation (that is {@link webSearchConfigError}, enforced by the front-ends). */
export function readWebSearchConfig(env: Env = process.env): WebSearchConfig {
  const rawMode = env.CLAUDE_ACP_WEB_SEARCH;
  const mode: WebSearchMode =
    rawMode === undefined || rawMode === "" || rawMode === "off"
      ? "off"
      : rawMode === "builtin" || rawMode === "external"
        ? rawMode
        : { unknown: rawMode };

  const rawProvider = env.CLAUDE_ACP_WEB_SEARCH_PROVIDER;
  const provider: WebSearchProvider | { unknown: string } =
    rawProvider === undefined || rawProvider === ""
      ? "duckduckgo"
      : rawProvider === "duckduckgo" || rawProvider === "tavily" || rawProvider === "brave"
        ? rawProvider
        : { unknown: rawProvider };

  const mcpRaw = env.CLAUDE_ACP_WEB_SEARCH_MCP || undefined;
  let mcpSpec: McpServerConfigForProcessTransport | undefined;
  if (mcpRaw !== undefined) {
    try {
      mcpSpec = JSON.parse(mcpRaw) as McpServerConfigForProcessTransport;
    } catch {
      // Preserve the parse failure as `mcpSpec === undefined` while `mcpRaw` stays set, so
      // the validator can report "present but invalid" distinctly from "missing".
      mcpSpec = undefined;
    }
  }

  return {
    mode,
    provider,
    apiKey: env.CLAUDE_ACP_WEB_SEARCH_API_KEY || undefined,
    maxResults: parsePositiveInt(env.CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS, DEFAULT_MAX_RESULTS),
    timeoutMs: parsePositiveInt(env.CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    mcpSpec,
    mcpRaw,
  };
}

/** The reason a web-search config is unusable, or undefined if OK. Fail-closed at startup
 *  (design §7): an unknown mode/provider or a missing key/spec ERRORS — a deliberate
 *  operator enablement must not silently misfire. `off` (explicit or unset) is always OK. */
export function webSearchConfigError(cfg: WebSearchConfig): string | undefined {
  if (typeof cfg.mode === "object") {
    return `CLAUDE_ACP_WEB_SEARCH must be one of off|builtin|external (got "${cfg.mode.unknown}")`;
  }
  if (cfg.mode === "off") {
    return undefined;
  }
  if (cfg.mode === "external") {
    if (cfg.mcpSpec === undefined) {
      return cfg.mcpRaw !== undefined
        ? `CLAUDE_ACP_WEB_SEARCH=external: CLAUDE_ACP_WEB_SEARCH_MCP is not valid JSON`
        : `CLAUDE_ACP_WEB_SEARCH=external requires CLAUDE_ACP_WEB_SEARCH_MCP (a JSON MCP server spec)`;
    }
    return undefined;
  }
  // builtin
  if (typeof cfg.provider === "object") {
    return `CLAUDE_ACP_WEB_SEARCH_PROVIDER must be one of duckduckgo|tavily|brave (got "${cfg.provider.unknown}")`;
  }
  if ((cfg.provider === "tavily" || cfg.provider === "brave") && cfg.apiKey === undefined) {
    return `CLAUDE_ACP_WEB_SEARCH_PROVIDER=${cfg.provider} requires CLAUDE_ACP_WEB_SEARCH_API_KEY`;
  }
  return undefined;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = raw !== undefined && raw !== "" ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
