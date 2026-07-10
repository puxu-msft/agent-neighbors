import type { MiddlewareStage, TurnContext, TurnOutcome } from "./types.ts";
import type { TelemetrySink, TurnRecord, TurnRecordUsage } from "./record.ts";

/**
 * The telemetry stage (§4): an `observe` persister that builds ONE content-free
 * {@link TurnRecord} per turn at `onTurnSettle` and hands it to the {@link TelemetrySink}.
 * The sink's `emit` never throws/awaits (fail-open, buffered — P4), and the pipeline runs
 * `observe` hooks fail-open, so a telemetry failure never blocks a turn.
 *
 * A cancelled/error turn carries no usage (R2-2) → the record omits `usage` (schema-valid,
 * `usage` is optional). ttft is present only when the turn produced assistant text
 * (`ctx.firstChunkAt` set by the Seam-A decorator). Tool counts + ttft come from the egress
 * tally on the context; cost/model/numTurns ride the settle outcome.
 */
export function createTelemetryStage(sink: TelemetrySink): MiddlewareStage {
  return {
    name: "telemetry",
    capability: "observe",
    async onTurnSettle(ctx: TurnContext, outcome: TurnOutcome): Promise<void> {
      sink.emit(buildRecord(ctx, outcome));
    },
  };
}

function buildRecord(ctx: TurnContext, outcome: TurnOutcome): TurnRecord {
  const now = Date.now();
  const record: TurnRecord = {
    schemaVersion: 1,
    ts: new Date(now).toISOString(),
    sessionId: ctx.sessionId,
    transport: ctx.transport,
    stopReason: outcome.stopReason,
    timing: {
      durationMs: Math.max(0, now - ctx.startedAt),
      ...(ctx.firstChunkAt !== undefined
        ? { ttftMs: Math.max(0, ctx.firstChunkAt - ctx.startedAt) }
        : {}),
    },
    tools: Object.fromEntries(ctx.toolCalls),
  };
  if (outcome.model !== undefined) {
    record.model = outcome.model;
  }
  if (outcome.numTurns !== undefined) {
    record.numTurns = outcome.numTurns;
  }
  if (outcome.retries !== undefined) {
    record.retries = outcome.retries;
  }
  if (outcome.usage !== undefined) {
    record.usage = mapUsage(outcome.usage, outcome.costUsd);
  }
  return record;
}

/** Map the neutral {@link ResponseUsage} (cachedRead/WriteTokens) to the record's usage
 *  vector (cacheRead/WriteTokens) + the ungated cost. */
function mapUsage(
  usage: NonNullable<TurnOutcome["usage"]>,
  costUsd: number | undefined,
): TurnRecordUsage {
  const out: TurnRecordUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cachedReadTokens,
    cacheWriteTokens: usage.cachedWriteTokens,
    totalTokens: usage.totalTokens,
  };
  if (costUsd !== undefined) {
    out.costUsd = costUsd;
  }
  return out;
}
