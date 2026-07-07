import { describe, expect, it } from "bun:test";
import { readConfig, serverConfigError } from "../src/config.ts";

// config.ts is the pure layer the front-ends read; the transports are I/O shells.
// These pin the parse + the server-mode safety validation (fail-closed on no auth).

describe("readConfig", () => {
  it("defaults to agent mode + loopback with no env", () => {
    const cfg = readConfig({});
    expect(cfg.mode).toBe("agent");
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBeUndefined();
    expect(cfg.authToken).toBeUndefined();
    expect(cfg.allowedOrigins).toEqual([]);
    expect(cfg.allowNoAuth).toBe(false);
  });

  it("reads server mode + host/port/auth/origins", () => {
    const cfg = readConfig({
      CLAUDE_ACP_MODE: "server",
      CLAUDE_ACP_HOST: "0.0.0.0",
      CLAUDE_ACP_PORT: "8788",
      CLAUDE_ACP_AUTH_TOKEN: "secret",
      CLAUDE_ACP_ALLOWED_ORIGINS: "http://localhost:3000, https://zed.dev ,",
    });
    expect(cfg.mode).toBe("server");
    expect(cfg.host).toBe("0.0.0.0");
    expect(cfg.port).toBe(8788);
    expect(cfg.authToken).toBe("secret");
    expect(cfg.allowedOrigins).toEqual(["http://localhost:3000", "https://zed.dev"]);
  });

  it("treats an empty auth token as none, and reads the isolation inputs", () => {
    const cfg = readConfig({
      CLAUDE_ACP_MODE: "server",
      CLAUDE_ACP_AUTH_TOKEN: "",
      CLAUDE_ACP_ALLOW_NO_AUTH: "1",
      CLAUDE_ACP_SESSION_CONFIG_DIR_BASE: "/tmp/acp-sessions",
      CLAUDE_ACP_SESSION_NAMESPACE_PREFIX: "acp",
    });
    expect(cfg.authToken).toBeUndefined();
    expect(cfg.allowNoAuth).toBe(true);
    expect(cfg.sessionConfigDirBase).toBe("/tmp/acp-sessions");
    expect(cfg.sessionNamespacePrefix).toBe("acp");
  });

  it("any non-'server' mode string is agent", () => {
    expect(readConfig({ CLAUDE_ACP_MODE: "SERVER" }).mode).toBe("agent");
    expect(readConfig({ CLAUDE_ACP_MODE: "" }).mode).toBe("agent");
  });

  it("defaults the session idle TTL to 30 min and reads/validates overrides", () => {
    expect(readConfig({}).sessionIdleTtlMs).toBe(30 * 60_000);
    expect(readConfig({ CLAUDE_ACP_SESSION_IDLE_TTL_MS: "60000" }).sessionIdleTtlMs).toBe(60000);
    // 0 is a MEANINGFUL value (idle eviction disabled), not a fallback trigger.
    expect(readConfig({ CLAUDE_ACP_SESSION_IDLE_TTL_MS: "0" }).sessionIdleTtlMs).toBe(0);
    // A negative / non-integer input falls back to the default.
    expect(readConfig({ CLAUDE_ACP_SESSION_IDLE_TTL_MS: "-5" }).sessionIdleTtlMs).toBe(30 * 60_000);
    expect(readConfig({ CLAUDE_ACP_SESSION_IDLE_TTL_MS: "abc" }).sessionIdleTtlMs).toBe(
      30 * 60_000,
    );
  });
});

describe("serverConfigError", () => {
  it("is undefined for agent mode regardless of the rest", () => {
    expect(serverConfigError(readConfig({}))).toBeUndefined();
    expect(
      serverConfigError(readConfig({ CLAUDE_ACP_MODE: "agent", CLAUDE_ACP_PORT: "x" })),
    ).toBeUndefined();
  });

  it("requires a valid port in server mode", () => {
    expect(
      serverConfigError(readConfig({ CLAUDE_ACP_MODE: "server", CLAUDE_ACP_AUTH_TOKEN: "t" })),
    ).toMatch(/CLAUDE_ACP_PORT/);
    expect(
      serverConfigError(
        readConfig({
          CLAUDE_ACP_MODE: "server",
          CLAUDE_ACP_PORT: "70000",
          CLAUDE_ACP_AUTH_TOKEN: "t",
        }),
      ),
    ).toMatch(/CLAUDE_ACP_PORT/);
  });

  it("fails closed with no auth token unless explicitly allowed", () => {
    expect(
      serverConfigError(readConfig({ CLAUDE_ACP_MODE: "server", CLAUDE_ACP_PORT: "8788" })),
    ).toMatch(/CLAUDE_ACP_AUTH_TOKEN/);
    expect(
      serverConfigError(
        readConfig({
          CLAUDE_ACP_MODE: "server",
          CLAUDE_ACP_PORT: "8788",
          CLAUDE_ACP_ALLOW_NO_AUTH: "1",
        }),
      ),
    ).toBeUndefined();
  });

  it("rejects a non-loopback bind without a bearer even if no-auth is allowed", () => {
    const err = serverConfigError(
      readConfig({
        CLAUDE_ACP_MODE: "server",
        CLAUDE_ACP_PORT: "8788",
        CLAUDE_ACP_HOST: "0.0.0.0",
        CLAUDE_ACP_ALLOW_NO_AUTH: "1",
      }),
    );
    expect(err).toMatch(/non-loopback/);
  });

  it("accepts a well-formed loopback server config with a token", () => {
    expect(
      serverConfigError(
        readConfig({
          CLAUDE_ACP_MODE: "server",
          CLAUDE_ACP_PORT: "8788",
          CLAUDE_ACP_AUTH_TOKEN: "t",
        }),
      ),
    ).toBeUndefined();
  });
});
