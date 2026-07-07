import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import { serve } from "../serve.ts";
import { createAgent } from "../agent.ts";
import { defaultAgentSdk, type ServerHooks } from "../session.ts";
import { readTelemetryConfig, telemetryConfigError, telemetryEnabledFor } from "../pipeline/config.ts";
import { buildTelemetryPipeline } from "../pipeline/index.ts";

/** Hard ceiling on the shutdown flush so a wedged collector can't block `process.exit`. */
const SHUTDOWN_DEADLINE_MS = 5_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as unknown as { unref?: () => void }).unref?.();
  });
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

  const output = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const makeAgent = telemetry
    ? (conn: AgentSideConnection) => {
        const hooks: ServerHooks = { pipeline: telemetry.pipeline, transport: "stdio" };
        return createAgent(conn, defaultAgentSdk, hooks);
      }
    : undefined;
  const { connection } = serve(ndJsonStream(output, input), makeAgent);

  function shutdown(): void {
    // Flush + dispose telemetry before exit so the last buffered records reach the collector
    // (§5). Bounded by a hard deadline so a black-hole collector can never hang exit (HIGH
    // review) — the exit wins the race.
    if (telemetry) {
      void Promise.race([telemetry.dispose(), delay(SHUTDOWN_DEADLINE_MS)]).finally(() => process.exit(0));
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
