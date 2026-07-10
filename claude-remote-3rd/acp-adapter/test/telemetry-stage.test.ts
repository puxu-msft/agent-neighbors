import { describe, expect, it } from "bun:test";
import { createTelemetryStage } from "../src/pipeline/telemetry.ts";
import type { TelemetrySink, TurnRecord } from "../src/pipeline/record.ts";
import type { TurnContext, TurnOutcome } from "../src/pipeline/types.ts";

function recordingSink(): { sink: TelemetrySink; records: TurnRecord[] } {
  const records: TurnRecord[] = [];
  return {
    sink: {
      emit(r) {
        records.push(r);
      },
      async flush() {},
    },
    records,
  };
}

function ctxWith(over: Partial<TurnContext> = {}): TurnContext {
  const startedAt = over.startedAt ?? Date.now() - 900;
  return {
    sessionId: "sess-1",
    transport: "ws",
    startedAt,
    firstChunkAt: over.firstChunkAt,
    toolCalls: over.toolCalls ?? new Map(),
    scratch: new Map(),
    ...over,
  };
}

describe("telemetry stage — builds the TurnRecord at settle", () => {
  it("a normal turn → a full record (ttft, duration, tools, usage, model, numTurns)", async () => {
    const { sink, records } = recordingSink();
    const stage = createTelemetryStage(sink);
    const startedAt = Date.now() - 1000;
    const ctx = ctxWith({
      startedAt,
      firstChunkAt: startedAt + 150,
      toolCalls: new Map([
        ["Read", 2],
        ["Bash", 1],
      ]),
    });
    const outcome: TurnOutcome = {
      stopReason: "end_turn",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cachedReadTokens: 2,
        cachedWriteTokens: 1,
        totalTokens: 18,
      },
      costUsd: 0.004,
      model: "claude-opus-4-8",
      numTurns: 3,
    };
    await stage.onTurnSettle!(ctx, outcome);
    expect(records).toHaveLength(1);
    const r = records[0]!;
    expect(r.schemaVersion).toBe(1);
    expect(r.sessionId).toBe("sess-1");
    expect(r.transport).toBe("ws");
    expect(r.model).toBe("claude-opus-4-8");
    expect(r.stopReason).toBe("end_turn");
    expect(r.numTurns).toBe(3);
    expect(r.tools).toEqual({ Read: 2, Bash: 1 });
    expect(r.timing.ttftMs).toBe(150);
    expect(r.timing.durationMs).toBeGreaterThanOrEqual(1000);
    expect(r.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      totalTokens: 18,
      costUsd: 0.004,
    });
    expect(typeof r.ts).toBe("string");
  });

  it("a cancelled turn → a record with stopReason + timing + tools, NO usage (R2-2)", async () => {
    const { sink, records } = recordingSink();
    const stage = createTelemetryStage(sink);
    await stage.onTurnSettle!(ctxWith({ toolCalls: new Map([["Write", 1]]) }), {
      stopReason: "cancelled",
    });
    const r = records[0]!;
    expect(r.stopReason).toBe("cancelled");
    expect(r.usage).toBeUndefined();
    expect(r.tools).toEqual({ Write: 1 });
    expect(r.timing.durationMs).toBeGreaterThanOrEqual(0);
    expect(r.model).toBeUndefined();
  });

  it("an error turn → stopReason error, usage absent", async () => {
    const { sink, records } = recordingSink();
    const stage = createTelemetryStage(sink);
    await stage.onTurnSettle!(ctxWith(), { stopReason: "error", errorKind: "RequestError" });
    expect(records[0]!.stopReason).toBe("error");
    expect(records[0]!.usage).toBeUndefined();
  });

  it("no ttft when the turn produced no assistant text (firstChunkAt absent)", async () => {
    const { sink, records } = recordingSink();
    const stage = createTelemetryStage(sink);
    await stage.onTurnSettle!(ctxWith({ firstChunkAt: undefined }), { stopReason: "end_turn" });
    expect(records[0]!.timing.ttftMs).toBeUndefined();
    expect(records[0]!.timing.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("is an observe stage (fail-open capability)", () => {
    const stage = createTelemetryStage(recordingSink().sink);
    expect(stage.capability).toBe("observe");
  });
});
