import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { serve } from "../serve.ts";
import { createAgent } from "../agent.ts";
import { defaultAgentSdk, type ServerHooks } from "../session.ts";
import {
  readTelemetryConfig,
  telemetryConfigError,
  telemetryEnabledFor,
} from "../pipeline/config.ts";
import { buildTelemetryPipeline, type BuiltTelemetry } from "../pipeline/index.ts";
import { readWebSearchConfig, webSearchConfigError } from "../websearch/config.ts";
import { buildWebSearchMcp } from "../websearch/index.ts";

/** Hard ceiling on the shutdown flush so a wedged collector can't block `process.exit`. */
const SHUTDOWN_DEADLINE_MS = 5_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as unknown as { unref?: () => void }).unref?.();
  });
}

/**
 * The stdio `ServerHooks` (or `undefined` when NOTHING needs them). Built when telemetry
 * OR web_search is enabled — the NEW-ISSUE-A widening: `stdio + web_search + telemetry
 * off` (acceptance-1) MUST still produce hooks carrying `mcpServers`, else the tool never
 * registers. Pure + exported so the widening is unit-testable (the regression guard).
 */
export function stdioHooks(
  webSearchMcp: Record<string, McpServerConfig> | undefined,
  telemetry: BuiltTelemetry | undefined,
): ServerHooks | undefined {
  if (!telemetry && !webSearchMcp) {
    return undefined;
  }
  return { pipeline: telemetry?.pipeline, transport: "stdio", mcpServers: webSearchMcp };
}

/**
 * The `agent` front-end: run the ACP agent as a stdio subprocess (the default,
 * one-connection-per-process transport). This is the thin I/O shell formerly
 * inlined in index.ts — a spawned-subprocess path, so in-process coverage cannot
 * see it; it is coverage-excluded and validated end-to-end by test/smoke.test.ts.
 */
export function runStdio(): void {
  // stdout is the ACP NDJSON channel; redirect every console.* sink to stderr so
  // stray logging can never corrupt the wire (the stock adapter does the same).
  console.log = console.error;
  console.info = console.error;
  console.warn = console.error;
  console.debug = console.error;

  // Telemetry is opt-in for stdio (mode `all`, §6). Fail-closed at startup ONLY when it is
  // actually ENABLED for this transport (HIGH-2) — the default `server`/`off` modes do not
  // enable telemetry on stdio, so a bare install with no telemetry env starts normally.
  const telemetryCfg = readTelemetryConfig(process.env);
  if (telemetryEnabledFor(telemetryCfg, "stdio")) {
    const telemetryErr = telemetryConfigError(telemetryCfg);
    if (telemetryErr) {
      console.error("[claude-acp] refusing to start: telemetry misconfigured:", telemetryErr);
      process.exit(2);
    }
  }
  const telemetry = buildTelemetryPipeline(telemetryCfg, "stdio");

  // Web search is opt-in (§7). Fail-closed at startup on ANY misconfig — including a TYPO
  // in CLAUDE_ACP_WEB_SEARCH (unknown mode → error, NOT silent-off) — since enabling it is
  // a deliberate operator decision. `off`/unset validates clean.
  const webSearchCfg = readWebSearchConfig(process.env);
  const webSearchErr = webSearchConfigError(webSearchCfg);
  if (webSearchErr) {
    console.error("[claude-acp] refusing to start: web_search misconfigured:", webSearchErr);
    process.exit(2);
  }
  const webSearchMcp = buildWebSearchMcp(webSearchCfg);

  const output = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  // NEW-ISSUE-A: build hooks/makeAgent when telemetry OR web_search is enabled (previously
  // ONLY telemetry — so acceptance-1 `stdio + web_search + telemetry off` would have gotten
  // no hooks and the tool would never register). `stdioHooks` centralizes that condition so
  // it is unit-testable (the regression guard) rather than buried in the I/O shell.
  const hooks = stdioHooks(webSearchMcp, telemetry);
  const makeAgent = hooks
    ? (conn: AgentSideConnection) => createAgent(conn, defaultAgentSdk, hooks)
    : undefined;
  const { connection } = serve(ndJsonStream(output, input), makeAgent);

  function shutdown(): void {
    // Flush + dispose telemetry before exit so the last buffered records reach the collector
    // (§5). Bounded by a hard deadline so a black-hole collector can never hang exit (HIGH
    // review) — the exit wins the race.
    if (telemetry) {
      void Promise.race([telemetry.dispose(), delay(SHUTDOWN_DEADLINE_MS)]).finally(() =>
        process.exit(0),
      );
    } else {
      process.exit(0);
    }
  }

  // Exit cleanly when the ACP connection closes (stdin EOF / transport error).
  // Without this, `process.stdin.resume()` keeps the event loop alive forever,
  // accumulating orphan subprocesses — a known WSL failure mode in this repo's
  // lineage (see neighbors exit-on-disconnect). serve() already disposes the
  // agent's sessions on close; this just ends the process.
  connection.closed.then(shutdown).catch(shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Keep the process alive while the connection is open.
  process.stdin.resume();
}
