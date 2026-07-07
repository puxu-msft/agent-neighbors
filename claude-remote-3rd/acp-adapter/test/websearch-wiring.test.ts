import { describe, expect, it } from "bun:test";
import { buildWebSearchMcp, buildWebSearchMcpFromEnv } from "../src/websearch/index.ts";
import { readWebSearchConfig } from "../src/websearch/config.ts";
import { stdioHooks } from "../src/frontend/stdio.ts";
import { createLocalQueryFactory, type AgentSdk } from "../src/driver/local-sdk.ts";
import type { CreateQueryParams } from "../src/consumer.ts";
import type { ResolvePermission } from "../src/driver/types.ts";

// The wiring seam (design §4/§8): buildWebSearchMcp maps config → mcpServers; the local
// query factory spreads it into sdk.query options iff present; stdioHooks widens the
// hooks-construction to telemetry OR web_search (NEW-ISSUE-A regression guard).

describe("buildWebSearchMcp", () => {
  it("returns undefined for off (no mcpServers → byte-identical to today)", () => {
    expect(buildWebSearchMcp(readWebSearchConfig({}))).toBeUndefined();
    expect(
      buildWebSearchMcp(readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "off" })),
    ).toBeUndefined();
  });

  it("returns undefined for an unknown mode (defensive — validator rejects it first)", () => {
    expect(
      buildWebSearchMcp(readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "buildin" })),
    ).toBeUndefined();
  });

  it("builtin → an in-process sdk MCP server named websearch", () => {
    const mcp = buildWebSearchMcp(readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "builtin" }));
    expect(mcp).toBeDefined();
    const server = mcp!.websearch as { type?: string; name?: string };
    expect(server.type).toBe("sdk");
    expect(server.name).toBe("websearch");
  });

  it("builtin + tavily/brave (with key) → an sdk MCP server (keyed provider arm)", () => {
    for (const provider of ["tavily", "brave"]) {
      const mcp = buildWebSearchMcp(
        readWebSearchConfig({
          CLAUDE_ACP_WEB_SEARCH: "builtin",
          CLAUDE_ACP_WEB_SEARCH_PROVIDER: provider,
          CLAUDE_ACP_WEB_SEARCH_API_KEY: "k",
        }),
      );
      expect((mcp!.websearch as { type?: string }).type).toBe("sdk");
    }
  });

  it("external → forwards the operator's MCP spec VERBATIM", () => {
    const spec = { command: "search-mcp", args: ["--stdio"] };
    const mcp = buildWebSearchMcp(
      readWebSearchConfig({
        CLAUDE_ACP_WEB_SEARCH: "external",
        CLAUDE_ACP_WEB_SEARCH_MCP: JSON.stringify(spec),
      }),
    );
    expect(mcp).toBeDefined();
    expect(mcp!.websearch).toEqual(spec as never);
  });

  it("throws defensively on builtin + unknown provider (validation should have caught it)", () => {
    // Bypass the validator (which the front-ends run) to prove buildWebSearchMcp never
    // silently degrades to a wrong provider.
    const cfg = readWebSearchConfig({ CLAUDE_ACP_WEB_SEARCH: "builtin" });
    (cfg as { provider: unknown }).provider = { unknown: "bing" };
    expect(() => buildWebSearchMcp(cfg)).toThrow(/bing/);
  });
});

describe("buildWebSearchMcpFromEnv (fail-closed colocated with the build)", () => {
  it("returns undefined for off", () => {
    expect(buildWebSearchMcpFromEnv({})).toBeUndefined();
  });

  it("builds for a valid builtin env", () => {
    const mcp = buildWebSearchMcpFromEnv({ CLAUDE_ACP_WEB_SEARCH: "builtin" });
    expect((mcp!.websearch as { type?: string }).type).toBe("sdk");
  });

  it("THROWS (fail-closed) on a typo'd mode — never silently off", () => {
    expect(() => buildWebSearchMcpFromEnv({ CLAUDE_ACP_WEB_SEARCH: "buildin" })).toThrow(
      /misconfigured/,
    );
  });

  it("THROWS on builtin + tavily without a key", () => {
    expect(() =>
      buildWebSearchMcpFromEnv({
        CLAUDE_ACP_WEB_SEARCH: "builtin",
        CLAUDE_ACP_WEB_SEARCH_PROVIDER: "tavily",
      }),
    ).toThrow(/misconfigured/);
  });
});

const noopPermission: ResolvePermission = (async () => ({
  behavior: "allow",
})) as unknown as ResolvePermission;

function spySdk(): { sdk: AgentSdk; calls: Array<{ options: Record<string, unknown> }> } {
  const calls: Array<{ options: Record<string, unknown> }> = [];
  const sdk: AgentSdk = {
    query: ((args: { options: Record<string, unknown> }) => {
      calls.push(args);
      return {
        async next() {
          return { value: undefined, done: true };
        },
        async interrupt() {},
        async setModel() {},
        close() {},
        async initializationResult() {
          return {};
        },
      };
    }) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "f" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => []) as unknown as AgentSdk["getSessionMessages"],
  };
  return { sdk, calls };
}

function baseParams(): CreateQueryParams {
  return {
    input: (async function* () {})(),
    cwd: "/tmp",
    sessionId: "acp-1",
    firstCreate: true,
    resume: undefined,
    resumeSessionAt: undefined,
    model: undefined,
    canUseTool: noopPermission,
    abort: new AbortController(),
  };
}

describe("createLocalQueryFactory mcpServers plumbing", () => {
  it("spreads options.mcpServers into sdk.query when passed", async () => {
    const { sdk, calls } = spySdk();
    const mcpServers = { websearch: { type: "sdk", name: "websearch" } } as never;
    await createLocalQueryFactory(sdk, mcpServers)(baseParams());
    expect(calls[0]!.options.mcpServers).toBe(mcpServers);
  });

  it("omits options.mcpServers entirely when not passed (no key, not undefined-valued)", async () => {
    const { sdk, calls } = spySdk();
    await createLocalQueryFactory(sdk)(baseParams());
    expect("mcpServers" in calls[0]!.options).toBe(false);
  });
});

describe("stdioHooks (NEW-ISSUE-A widening)", () => {
  const mcp = { websearch: { type: "sdk", name: "websearch" } } as never;
  const fakeTelemetry = { pipeline: { id: "p" }, dispose: async () => {} } as never;

  it("returns undefined when NEITHER telemetry nor web_search is set (behavior-preserving)", () => {
    expect(stdioHooks(undefined, undefined)).toBeUndefined();
  });

  it("carries mcpServers when web_search on + telemetry OFF (the acceptance-1 regression)", () => {
    const hooks = stdioHooks(mcp, undefined);
    expect(hooks).toBeDefined();
    expect(hooks!.mcpServers).toBe(mcp);
    expect(hooks!.transport).toBe("stdio");
    expect(hooks!.pipeline).toBeUndefined();
  });

  it("carries the pipeline when telemetry on + web_search off (no regression to telemetry)", () => {
    const hooks = stdioHooks(undefined, fakeTelemetry);
    expect(hooks).toBeDefined();
    expect(hooks!.pipeline).toBeDefined();
    expect(hooks!.mcpServers).toBeUndefined();
    expect(hooks!.transport).toBe("stdio");
  });

  it("carries BOTH when telemetry + web_search are on", () => {
    const hooks = stdioHooks(mcp, fakeTelemetry);
    expect(hooks!.mcpServers).toBe(mcp);
    expect(hooks!.pipeline).toBeDefined();
  });
});
