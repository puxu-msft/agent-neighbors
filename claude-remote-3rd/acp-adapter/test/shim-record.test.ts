import { describe, expect, it } from "bun:test";
import {
  buildRecord,
  redactForLog,
  serializeRecord,
  type ShimFrameRecord,
} from "../src/shim/record.ts";
import type { DecodedFrame } from "../src/shim/decode.ts";

const initFrame: DecodedFrame = {
  type: "system",
  subtype: "init",
  correlationId: "c1",
  build: "2.1.9",
};

describe("buildRecord — CAPTURE-gated raw at construction (§9.1)", () => {
  it("omits `raw` when captureRaw is false (metadata-only default)", () => {
    const r = buildRecord({
      dir: "out",
      seq: 3,
      frame: initFrame,
      obj: { type: "system", subtype: "init", secret: "PROMPT" },
      captureRaw: false,
      sessionId: "sess-1",
    });
    expect("raw" in r).toBe(false);
    expect(r.schemaVersion).toBe(1);
    expect(r.dir).toBe("out");
    expect(r.seq).toBe(3);
    expect(r.sessionId).toBe("sess-1");
    expect(r.frameType).toBe("system");
    expect(r.frameSubtype).toBe("init");
    expect(r.correlationId).toBe("c1");
    expect(r.build).toBe("2.1.9");
    expect(typeof r.ts).toBe("string");
    expect(new Date(r.ts).toISOString()).toBe(r.ts); // valid ISO-8601
  });

  it("includes `raw` (the parsed obj) when captureRaw is true", () => {
    const obj = { type: "system", subtype: "init", detail: 1 };
    const r = buildRecord({ dir: "in", seq: 0, frame: initFrame, obj, captureRaw: true });
    expect(r.raw).toEqual(obj);
    expect("sessionId" in r).toBe(false); // omitted, not undefined
  });

  it("omits optional metadata absent on the frame", () => {
    const r = buildRecord({
      dir: "in",
      seq: 1,
      frame: { type: "unknown" },
      obj: "garbage",
      captureRaw: false,
    });
    expect(r.frameType).toBe("unknown");
    expect("frameSubtype" in r).toBe(false);
    expect("correlationId" in r).toBe(false);
    expect("build" in r).toBe(false);
  });
});

function fullRecord(): ShimFrameRecord {
  return {
    schemaVersion: 1,
    ts: "2026-07-08T00:00:00.000Z",
    dir: "out",
    seq: 5,
    sessionId: "sess-1",
    frameType: "system",
    frameSubtype: "init",
    correlationId: "c1",
    build: "2.1.9",
    raw: { type: "system", subtype: "init" },
  };
}

describe("serializeRecord — key whitelist at the sink (mirrors pipeline/record.ts)", () => {
  it("round-trips via JSON.parse with keys ⊆ whitelist", () => {
    const line = serializeRecord(fullRecord());
    expect(line).not.toContain("\n"); // one JSONL line, writer appends the newline
    const parsed = JSON.parse(line);
    const whitelist = [
      "schemaVersion",
      "ts",
      "dir",
      "seq",
      "sessionId",
      "frameType",
      "frameSubtype",
      "correlationId",
      "build",
      "raw",
    ];
    for (const k of Object.keys(parsed)) {
      expect(whitelist).toContain(k);
    }
    expect(parsed).toEqual(fullRecord());
  });

  it("DROPS an injected extra field (whitelist enforced at the serializer)", () => {
    const contaminated = {
      ...fullRecord(),
      leaked: "SECRET SMUGGLED FIELD",
    } as unknown as ShimFrameRecord;
    const line = serializeRecord(contaminated);
    expect(line).not.toContain("SECRET");
    expect(JSON.parse(line).leaked).toBeUndefined();
  });

  it("omits absent optional keys (no `undefined` serialized)", () => {
    const min: ShimFrameRecord = {
      schemaVersion: 1,
      ts: "2026-07-08T00:00:00.000Z",
      dir: "in",
      seq: 0,
      frameType: "unknown",
    };
    const parsed = JSON.parse(serializeRecord(min));
    expect("sessionId" in parsed).toBe(false);
    expect("raw" in parsed).toBe(false);
    expect("frameSubtype" in parsed).toBe(false);
  });
});

describe("redactForLog — §9.8/N2: metadata-only, NEVER raw", () => {
  it("emits ONLY the five metadata keys, never raw/build/sessionId/ts", () => {
    const r = fullRecord();
    r.raw = { secret: "PROMPT TEXT SHOULD NEVER BE LOGGED" };
    const red = redactForLog(r) as Record<string, unknown>;
    expect(Object.keys(red).sort()).toEqual(
      ["correlationId", "dir", "frameSubtype", "frameType", "seq"].sort(),
    );
    expect("raw" in red).toBe(false);
    expect("build" in red).toBe(false);
    expect("sessionId" in red).toBe(false);
    expect("ts" in red).toBe(false);
    expect(JSON.stringify(red)).not.toContain("PROMPT TEXT");
    expect(red.seq).toBe(5);
    expect(red.dir).toBe("out");
    expect(red.frameType).toBe("system");
    expect(red.frameSubtype).toBe("init");
    expect(red.correlationId).toBe("c1");
  });

  it("omits optional metadata absent on the record", () => {
    const red = redactForLog({
      schemaVersion: 1,
      ts: "2026-07-08T00:00:00.000Z",
      dir: "in",
      seq: 2,
      frameType: "assistant",
    }) as Record<string, unknown>;
    expect(Object.keys(red).sort()).toEqual(["dir", "frameType", "seq"].sort());
  });
});
