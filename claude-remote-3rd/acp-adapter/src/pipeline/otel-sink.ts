import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import type { Counter } from "@opentelemetry/api";
import { LoggerProvider, BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { SeverityNumber, type Logger, type AnyValueMap } from "@opentelemetry/api-logs";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import type { RecordExporter } from "./sink.ts";
import { serializeTurnRecord, type TurnRecord } from "./record.ts";
import type { TelemetryConfig } from "./config.ts";

/**
 * The OTEL telemetry exporter (§5) — battle-tested-over-hand-rolled (uses the OTEL JS SDK
 * OTLP/HTTP exporters, NOT a hand-rolled wire). Emits the per-turn COUNTERS as OTEL metrics
 * with the binary's names (spec §7: `claude_code.token.usage`, `claude_code.cost.usage`,
 * `claude_code.active_time`) + attributes (model/transport/stopReason), and the per-turn
 * EVENT (ttft/duration/tools) as an OTLP log record whose body is the content-free
 * serialized record (§9). Network I/O shell (coverage-excluded); driven by the fake-
 * collector integration test. HTTPS-required is enforced at config validation.
 */
export function createOtelExporter(cfg: TelemetryConfig): RecordExporter {
  const url = cfg.otlpEndpoint;
  if (!url) {
    throw new Error("createOtelExporter requires CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT");
  }
  const headers = cfg.headers;

  const metricExporter = new OTLPMetricExporter({ url, headers });
  const metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 10_000,
  });
  const meterProvider = new MeterProvider({ readers: [metricReader] });
  const meter = meterProvider.getMeter("claude-acp-telemetry");

  const tokenCounter: Counter = meter.createCounter("claude_code.token.usage", {
    description: "Tokens used per turn (by kind attribute).",
  });
  const costCounter: Counter = meter.createCounter("claude_code.cost.usage", {
    description: "Ungated turn cost in USD.",
  });
  const activeTimeCounter: Counter = meter.createCounter("claude_code.active_time", {
    description: "Turn active (wall-clock) time in ms.",
  });

  const logExporter = new OTLPLogExporter({ url, headers });
  const logProcessor = new BatchLogRecordProcessor({ exporter: logExporter });
  const loggerProvider = new LoggerProvider({ processors: [logProcessor] });
  const logger: Logger = loggerProvider.getLogger("claude-acp-telemetry");

  return {
    async export(batch: TurnRecord[]): Promise<void> {
      for (const record of batch) {
        recordMetrics(record, { tokenCounter, costCounter, activeTimeCounter });
        emitLog(logger, record);
      }
      // Push metrics + logs now (the buffered sink drives batch cadence; force so a dead
      // collector surfaces as a rejected export the sink fail-opens on).
      await Promise.all([meterProvider.forceFlush(), loggerProvider.forceFlush()]);
    },
    async shutdown(): Promise<void> {
      await Promise.allSettled([meterProvider.shutdown(), loggerProvider.shutdown()]);
    },
  };
}

function recordMetrics(
  record: TurnRecord,
  counters: { tokenCounter: Counter; costCounter: Counter; activeTimeCounter: Counter },
): void {
  const attrs = {
    transport: record.transport,
    stopReason: record.stopReason,
    ...(record.model !== undefined ? { model: record.model } : {}),
  };
  if (record.usage) {
    counters.tokenCounter.add(record.usage.inputTokens, { ...attrs, kind: "input" });
    counters.tokenCounter.add(record.usage.outputTokens, { ...attrs, kind: "output" });
    counters.tokenCounter.add(record.usage.cacheReadTokens, { ...attrs, kind: "cacheRead" });
    counters.tokenCounter.add(record.usage.cacheWriteTokens, { ...attrs, kind: "cacheWrite" });
    if (record.usage.costUsd !== undefined) {
      counters.costCounter.add(record.usage.costUsd, attrs);
    }
  }
  counters.activeTimeCounter.add(record.timing.durationMs, attrs);
}

function emitLog(logger: Logger, record: TurnRecord): void {
  logger.emit({
    severityNumber: SeverityNumber.INFO,
    severityText: "INFO",
    // The content-free serialized record as the log body (§9 whitelist boundary). The OTLP
    // LogBody is an AnyValue (a kvlist here); the serializer already dropped any non-known
    // key, so the whole object is a safe metadata map.
    body: serializeTurnRecord(record) as AnyValueMap,
    attributes: {
      "claude_code.session_id": record.sessionId,
      "claude_code.transport": record.transport,
      "claude_code.stop_reason": record.stopReason,
      ...(record.model !== undefined ? { "claude_code.model": record.model } : {}),
    },
  });
}
