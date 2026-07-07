import { createPipeline } from "./pipeline.ts";
import type { Pipeline } from "./types.ts";
import { createBufferedSink, type BufferedSink } from "./sink.ts";
import { createTelemetryStage } from "./telemetry.ts";
import { createHttpExporter } from "./http-sink.ts";
import { createOtelExporter } from "./otel-sink.ts";
import { telemetryEnabledFor, type TelemetryConfig } from "./config.ts";

/** A built telemetry pipeline + its lifecycle handles. `flush` is wired into shutdown
 *  (drains the buffer before exit, §5); `dispose` also stops the exporter's resources. */
export interface BuiltTelemetry {
  pipeline: Pipeline;
  flush: () => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Assemble the governance telemetry pipeline from config for a given transport (§5). Returns
 * `undefined` when telemetry is disabled for this transport (`off`, or `server` mode on
 * stdio) — the caller then injects NO pipeline (zero cost). Otherwise builds the exporter
 * (OTEL or HTTP) → a buffered fail-open sink → the telemetry stage → a single-stage pipeline,
 * plus a flush handle the front-end wires into shutdown.
 *
 * NB: {@link telemetryConfigError} MUST be checked at startup BEFORE this (fail-closed, §6);
 * this builder assumes a validated config and will construct an exporter for a present
 * endpoint.
 */
export function buildTelemetryPipeline(
  cfg: TelemetryConfig,
  transport: "stdio" | "ws" | "http",
): BuiltTelemetry | undefined {
  if (!telemetryEnabledFor(cfg, transport)) {
    return undefined;
  }
  const exporter = cfg.sink === "http" ? createHttpExporter(cfg) : createOtelExporter(cfg);
  const sink: BufferedSink = createBufferedSink(exporter, { bufferMax: cfg.bufferMax });
  const pipeline = createPipeline([createTelemetryStage(sink)]);
  return {
    pipeline,
    flush: () => sink.flush(),
    dispose: () => sink.shutdown(),
  };
}
