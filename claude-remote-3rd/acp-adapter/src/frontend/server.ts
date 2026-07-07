import { randomUUID } from "node:crypto";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { createAgent } from "../agent.ts";
import { disposeOnClose } from "../serve.ts";
import { ServerRegistry } from "../server/registry.ts";
import { serve, type ServerHandle } from "../server/listen.ts";
import { startIdleSweep } from "../server/idle-sweep.ts";
import { serverConfigError, type Config } from "../config.ts";
import { defaultAgentSdk, type AgentSdk, type ServerHooks } from "../session.ts";
import {
  readTelemetryConfig,
  telemetryConfigError,
  telemetryEnabledFor,
} from "../pipeline/config.ts";
import { buildTelemetryPipeline, type BuiltTelemetry } from "../pipeline/index.ts";
import { readWebSearchConfig, webSearchConfigError } from "../websearch/config.ts";
import { buildWebSearchMcp, buildWebSearchMcpFromEnv } from "../websearch/index.ts";

/**
 * The `server` front-end: run the engine in-process behind the SDK's `AcpServer`
 * (one per-connection agent factory), with the cross-connection `ServerRegistry`,
 * per-session env isolation, and per-connection dispose. `runServer` is the I/O
 * shell (coverage-excluded); `createAcpServer` is the testable assembly the WS
 * integration test drives with an injected fake SDK.
 */

/** Build the SDK `AcpServer` with our per-connection factory: one `createAgent` per
 *  accepted connection, sharing the ONE `registry`, isolated per-session env, and a
 *  DEFERRED dispose (plan §11 C1 — `conn.closed` throws if read during the factory
 *  call, so schedule it in a microtask after `AgentSideConnection` construction).
 *  `deps.telemetry` (optional) installs the governance pipeline (Seam A/B) on every
 *  connection; absent → no telemetry (behaviour-preserving, what the WS tests use). */
export function createAcpServer(
  cfg: Config,
  deps: {
    sdk?: AgentSdk;
    registry?: ServerRegistry;
    telemetry?: BuiltTelemetry;
    webSearchMcp?: Record<string, McpServerConfig>;
  } = {},
): AcpServer {
  const registry = deps.registry ?? new ServerRegistry({ maxSessions: cfg.maxSessions });
  const sdk = deps.sdk ?? defaultAgentSdk;
  const envForSession = makeEnvForSession(cfg);
  const pipeline = deps.telemetry?.pipeline;
  // Web-search MCP server(s): built ONCE here at `createAcpServer` scope (NOT inside the
  // per-connection factory below — else N `createSdkMcpServer` instances) and closed over,
  // then added to every connection's hooks. `runServer` injects the validated build; a
  // direct caller falls back to the env — validated fail-closed (throws on a typo'd mode,
  // never silently off) so the guarantee holds outside the runServer path too.
  const webSearchMcp = deps.webSearchMcp ?? buildWebSearchMcpFromEnv(process.env);
  return new AcpServer({
    createLegacyAgent: (conn: AgentSideConnection) => {
      // KNOWN LIMITATION (P4 review MEDIUM, data-quality): the server serves BOTH the WS and
      // the streamable-HTTP transport through this ONE factory, but the SDK's AcpServer does
      // not hand us which transport a connection used — so telemetry stamps `transport:"ws"`
      // for every server-mode turn, mislabeling HTTP/SSE clients. Distinguishing them needs
      // transport plumbing through AcpServer (not exposed today); deferred as follow-up.
      const hooks: ServerHooks = {
        registry,
        connId: randomUUID(),
        envForSession,
        pipeline,
        transport: "ws",
        mcpServers: webSearchMcp,
      };
      const agent = createAgent(conn, sdk, hooks);
      // C1: defer the `conn.closed` read past construction — the SDK assigns the
      // underlying connection only AFTER this factory returns, so an eager read
      // throws (and disposeOnClose would swallow it → dispose never fires → leak).
      queueMicrotask(() => void disposeOnClose(conn, () => agent));
      return agent;
    },
  });
}

/** Per-session env source (CLAUDE_CONFIG_DIR + intercom namespace) from config, or
 *  undefined to inherit the process env when no isolation is configured. */
function makeEnvForSession(cfg: Config): ServerHooks["envForSession"] {
  if (!cfg.sessionConfigDirBase && !cfg.sessionNamespacePrefix) {
    return undefined;
  }
  return (sessionId: string) => {
    const env: Record<string, string | undefined> = { ...process.env };
    if (cfg.sessionConfigDirBase) {
      env.CLAUDE_CONFIG_DIR = `${cfg.sessionConfigDirBase}/${sessionId}`;
    }
    if (cfg.sessionNamespacePrefix) {
      env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = `${cfg.sessionNamespacePrefix}-${sessionId}`;
    }
    return env;
  };
}

/** Start the server (fail-closed on an unsafe config), keep the process alive, and
 *  shut down cleanly on a signal. Owns the cross-connection `ServerRegistry` and its
 *  idle-eviction sweep (the timer lives here, in the I/O shell; the eviction LOGIC is
 *  the unit-tested `registry.evictIdle`). */
export function runServer(cfg: Config): void {
  const err = serverConfigError(cfg);
  if (err) {
    console.error("[claude-acp] refusing to start server:", err);
    process.exit(2);
  }
  // HIGH-2 (§6): fail-closed at startup if telemetry is ENABLED for this (ws) transport but
  // misconfigured (no/invalid endpoint, or cleartext without opt-in) — a misconfigured
  // operator learns now. `off` (and `server`/`all` only matter here when they actually
  // enable) → no check.
  const telemetryCfg = readTelemetryConfig(process.env);
  if (telemetryEnabledFor(telemetryCfg, "ws")) {
    const telemetryErr = telemetryConfigError(telemetryCfg);
    if (telemetryErr) {
      console.error(
        "[claude-acp] refusing to start server: telemetry misconfigured:",
        telemetryErr,
      );
      process.exit(2);
    }
  }
  const telemetry = buildTelemetryPipeline(telemetryCfg, "ws");
  // Web search opt-in (§7): fail-closed at startup on ANY misconfig (incl. a typo'd mode).
  const webSearchCfg = readWebSearchConfig(process.env);
  const webSearchErr = webSearchConfigError(webSearchCfg);
  if (webSearchErr) {
    console.error("[claude-acp] refusing to start server: web_search misconfigured:", webSearchErr);
    process.exit(2);
  }
  const webSearchMcp = buildWebSearchMcp(webSearchCfg);
  const registry = new ServerRegistry({ maxSessions: cfg.maxSessions });
  const acpServer = createAcpServer(cfg, { registry, telemetry, webSearchMcp });
  const handle: ServerHandle = serve(cfg, acpServer);
  const stopSweep = startIdleSweep(registry, cfg.sessionIdleTtlMs);
  console.error(
    `[claude-acp] server listening on ${handle.hostname}:${handle.port} ` +
      `(auth: ${cfg.authToken ? "bearer" : "NONE"}; maxSessions: ${cfg.maxSessions}; ` +
      `idleTtlMs: ${cfg.sessionIdleTtlMs || "off"}; telemetry: ${telemetry ? telemetryCfg.sink : "off"})`,
  );
  const shutdown = (): void => {
    stopSweep();
    // Flush + dispose telemetry BEFORE exit so the last buffered records reach the collector
    // (§5); a hard crash loss is accepted (fail-open). Bounded by a hard deadline so a
    // black-hole collector can never hang the exit (HIGH review) — exit wins the race.
    const disposeThenStop = handle.stop().then(() => (telemetry ? telemetry.dispose() : undefined));
    void Promise.race([disposeThenStop, delay(SHUTDOWN_DEADLINE_MS)]).finally(() =>
      process.exit(0),
    );
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

/** Hard ceiling on the shutdown flush so a wedged collector can't block `process.exit`. */
const SHUTDOWN_DEADLINE_MS = 5_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as unknown as { unref?: () => void }).unref?.();
  });
}
