import { describe, expect, it } from "bun:test";
import { serializeTurnRecord, type TurnRecord } from "../src/pipeline/record.ts";

function fullRecord(): TurnRecord {
  return {
    schemaVersion: 1,
    ts: "2026-07-07T00:00:00.000Z",
    sessionId: "sess-1",
    transport: "ws",
    model: "claude-opus-4-8",
    stopReason: "end_turn",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      totalTokens: 18,
      costUsd: 0.004,
    },
    timing: { ttftMs: 120, durationMs: 900 },
    tools: { Read: 2, Bash: 1 },
    numTurns: 3,
    retries: 0,
  };
}

describe("serializeTurnRecord — key whitelist (content-free at runtime, §9)", () => {
  it("emits exactly the known keys for a full record", () => {
    const out = serializeTurnRecord(fullRecord());
    expect(Object.keys(out).sort()).toEqual(
      [
        "model",
        "numTurns",
        "retries",
        "schemaVersion",
        "sessionId",
        "stopReason",
        "timing",
        "tools",
        "transport",
        "ts",
        "usage",
      ].sort(),
    );
    expect(out.usage as Record<string, unknown>).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      totalTokens: 18,
      costUsd: 0.004,
    });
    expect(out.timing).toEqual({ ttftMs: 120, durationMs: 900 });
    expect(out.tools).toEqual({ Read: 2, Bash: 1 });
  });

  it("DROPS an accidental content-bearing extra key (the runtime half of content-free)", () => {
    const contaminated = {
      ...fullRecord(),
      promptText: "SECRET USER PROMPT",
      assistantText: "SECRET REPLY",
    } as unknown as TurnRecord;
    const out = serializeTurnRecord(contaminated);
    expect(out.promptText).toBeUndefined();
    expect(out.assistantText).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("omits optional keys when absent (cancelled/error record: no usage)", () => {
    const cancelled: TurnRecord = {
      schemaVersion: 1,
      ts: "2026-07-07T00:00:00.000Z",
      sessionId: "sess-1",
      transport: "stdio",
      stopReason: "cancelled",
      timing: { durationMs: 40 },
      tools: {},
    };
    const out = serializeTurnRecord(cancelled);
    expect("usage" in out).toBe(false); // omitted, not `undefined`
    expect("model" in out).toBe(false);
    expect("numTurns" in out).toBe(false);
    expect("ttftMs" in (out.timing as Record<string, unknown>)).toBe(false);
    expect(out.stopReason).toBe("cancelled");
    expect(out.tools).toEqual({});
  });

  it("drops a content-bearing key nested under usage/timing too", () => {
    const rec = fullRecord();
    (rec.usage as unknown as Record<string, unknown>).rawPrompt = "SECRET";
    (rec.timing as unknown as Record<string, unknown>).note = "SECRET";
    const out = serializeTurnRecord(rec);
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("drops a non-numeric (content-smuggling) tools entry, keeps the counts", () => {
    const rec = fullRecord();
    (rec.tools as Record<string, unknown>).Evil = "SECRET USER ARG";
    const out = serializeTurnRecord(rec);
    expect(out.tools).toEqual({ Read: 2, Bash: 1 }); // string entry dropped
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });
});

describe("TurnRecord — content-free by construction (compile-time NEGATIVE guard, §9)", () => {
  it("a content-bearing field cannot be added to a TurnRecord literal (type closed)", () => {
    // The @ts-expect-error below FAILS TO COMPILE (tsc errors) if TurnRecord ever admits a
    // content field — the compile-time half of the structural content-free guarantee. If a
    // future edit opens the type, the `@ts-expect-error` becomes unused and typecheck fails.
    const rec: TurnRecord = {
      schemaVersion: 1,
      ts: "t",
      sessionId: "s",
      transport: "stdio",
      stopReason: "end_turn",
      timing: { durationMs: 1 },
      tools: {},
      // @ts-expect-error — TurnRecord is a closed set of metadata primitives; no content.
      promptText: "SECRET",
    };
    // Runtime half: even if a literal smuggles a content field past review, serialization must
    // strip it (independent of the compile-time guard above — not a tautological read-back).
    expect(JSON.stringify(serializeTurnRecord(rec))).not.toContain("SECRET");
  });
});
