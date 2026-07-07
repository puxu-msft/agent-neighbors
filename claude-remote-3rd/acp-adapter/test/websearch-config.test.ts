import { describe, expect, it } from "bun:test";
import { readWebSearchConfig, webSearchConfigError } from "../src/websearch/config.ts";

// Operator-locked, env-only config (design §7), fail-closed like serverConfigError: an
// unknown CLAUDE_ACP_WEB_SEARCH value must ERROR (NOT silent-off) — the whole point is
// deliberate operator enablement, so a typo like `buildin` must fail loudly.

describe("readWebSearchConfig", () => {
  it("defaults to off with no env", () => {
    const cfg = readWebSearchConfig({});
    expect(cfg.mode).toBe("off");
    expect(cfg.provider).toBe("duckduckgo");
    expect(cfg.maxResults).toBe(5);
    expect(cfg.timeoutMs).toBe(10_000);
    expect(cfg.apiKey).toBeUndefined();
    expect(cfg.mcpSpec).toBeUndefined();
  });

  it("parses builtin + provider + key + caps", () => {
    const cfg = readWebSearchConfig({
      CLAUDE_ACP_WEB_SEARCH: "builtin",
      CLAUDE_ACP_WEB_SEARCH_PROVIDER: "tavily",
      CLAUDE_ACP_WEB_SEARCH_API_KEY: "tvly-secret",
      CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS: "8",
      CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS: "3000",
    });
    expect(cfg.mode).toBe("builtin");
    expect(cfg.provider).toBe("tavily");
    expect(cfg.apiKey).toBe("tvly-secret");
    expect(cfg.maxResults).toBe(8);
    expect(cfg.timeoutMs).toBe(3000);
  });

  it("preserves an unknown mode string (so the validator can distinguish typo from off)", () => {
    const cfg = readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "buildin" });
    expect(cfg.mode).toEqual({ unknown: "buildin" });
  });

  it("preserves an unknown provider string", () => {
    const cfg = readWebSearchConfig({
      CLAUDE_ACP_WEB_SEARCH: "builtin",
      CLAUDE_ACP_WEB_SEARCH_PROVIDER: "bing",
    });
    expect(cfg.provider).toEqual({ unknown: "bing" });
  });

  it("parses an external MCP JSON spec", () => {
    const cfg = readWebSearchConfig({
      CLAUDE_ACP_WEB_SEARCH: "external",
      CLAUDE_ACP_WEB_SEARCH_MCP: JSON.stringify({ command: "search-mcp", args: ["--stdio"] }),
    });
    expect(cfg.mode).toBe("external");
    expect(cfg.mcpSpec).toEqual({ command: "search-mcp", args: ["--stdio"] } as never);
  });

  it("falls back to defaults on non-positive/invalid caps", () => {
    const cfg = readWebSearchConfig({
      CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS: "-3",
      CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS: "abc",
    });
    expect(cfg.maxResults).toBe(5);
    expect(cfg.timeoutMs).toBe(10_000);
  });
});

describe("webSearchConfigError (fail-closed)", () => {
  it("OK on explicit off and on unset", () => {
    expect(webSearchConfigError(readWebSearchConfig({}))).toBeUndefined();
    expect(
      webSearchConfigError(readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "off" })),
    ).toBeUndefined();
  });

  it("ERRORS on an unknown mode (typo must NOT silent-off)", () => {
    const err = webSearchConfigError(readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "buildin" }));
    expect(err).toBeDefined();
    expect(err).toContain("buildin");
  });

  it("OK on builtin + duckduckgo (keyless default)", () => {
    expect(
      webSearchConfigError(readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "builtin" })),
    ).toBeUndefined();
  });

  it("ERRORS on builtin + tavily/brave without a key", () => {
    for (const provider of ["tavily", "brave"]) {
      const err = webSearchConfigError(
        readWebSearchConfig({
          CLAUDE_ACP_WEB_SEARCH: "builtin",
          CLAUDE_ACP_WEB_SEARCH_PROVIDER: provider,
        }),
      );
      expect(err).toBeDefined();
      expect(err).toContain("API_KEY");
    }
  });

  it("OK on builtin + tavily WITH a key", () => {
    const err = webSearchConfigError(
      readWebSearchConfig({
        CLAUDE_ACP_WEB_SEARCH: "builtin",
        CLAUDE_ACP_WEB_SEARCH_PROVIDER: "tavily",
        CLAUDE_ACP_WEB_SEARCH_API_KEY: "k",
      }),
    );
    expect(err).toBeUndefined();
  });

  it("ERRORS on builtin + unknown provider", () => {
    const err = webSearchConfigError(
      readWebSearchConfig({
        CLAUDE_ACP_WEB_SEARCH: "builtin",
        CLAUDE_ACP_WEB_SEARCH_PROVIDER: "bing",
      }),
    );
    expect(err).toBeDefined();
    expect(err).toContain("bing");
  });

  it("ERRORS on external with a missing MCP JSON", () => {
    const err = webSearchConfigError(readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "external" }));
    expect(err).toBeDefined();
    expect(err).toContain("MCP");
  });

  it("ERRORS on external with an unparseable MCP JSON", () => {
    const err = webSearchConfigError(
      readWebSearchConfig({
        CLAUDE_ACP_WEB_SEARCH: "external",
        CLAUDE_ACP_WEB_SEARCH_MCP: "{not json",
      }),
    );
    expect(err).toBeDefined();
  });

  it("OK on external WITH a parseable MCP JSON", () => {
    const err = webSearchConfigError(
      readWebSearchConfig({
        CLAUDE_ACP_WEB_SEARCH: "external",
        CLAUDE_ACP_WEB_SEARCH_MCP: JSON.stringify({ command: "x" }),
      }),
    );
    expect(err).toBeUndefined();
  });
});
