import { randomUUID } from "node:crypto";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import { createAgent } from "../agent.ts";
import { disposeOnClose } from "../serve.ts";
import { ServerRegistry } from "../server/registry.ts";
import { serve, type ServerHandle } from "../server/listen.ts";
import { startIdleSweep } from "../server/idle-sweep.ts";
import { serverConfigError, type Config } from "../config.ts";
import { defaultAgentSdk, type AgentSdk, type ServerHooks } from "../session.ts";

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
 *  call, so schedule it in a microtask after `AgentSideConnection` construction). */
export function createAcpServer(
  cfg: Config,
  deps: { sdk?: AgentSdk; registry?: ServerRegistry } = {},
): AcpServer {
  const registry = deps.registry ?? new ServerRegistry({ maxSessions: cfg.maxSessions });
  const sdk = deps.sdk ?? defaultAgentSdk;
  const envForSession = makeEnvForSession(cfg);
  return new AcpServer({
    createLegacyAgent: (conn: AgentSideConnection) => {
      const hooks: ServerHooks = { registry, connId: randomUUID(), envForSession };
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
  const registry = new ServerRegistry({ maxSessions: cfg.maxSessions });
  const acpServer = createAcpServer(cfg, { registry });
  const handle: ServerHandle = serve(cfg, acpServer);
  const stopSweep = startIdleSweep(registry, cfg.sessionIdleTtlMs);
  console.error(
    `[claude-acp] server listening on ${handle.hostname}:${handle.port} ` +
      `(auth: ${cfg.authToken ? "bearer" : "NONE"}; maxSessions: ${cfg.maxSessions}; ` +
      `idleTtlMs: ${cfg.sessionIdleTtlMs || "off"})`,
  );
  const shutdown = (): void => {
    stopSweep();
    void handle.stop().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
