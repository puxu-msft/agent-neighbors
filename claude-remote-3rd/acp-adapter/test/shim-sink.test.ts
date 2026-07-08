import { describe, expect, it } from "bun:test";
import { createMemorySink } from "../src/shim/sink.ts";
import type { ShimFrameRecord } from "../src/shim/record.ts";

function rec(seq: number): ShimFrameRecord {
  return {
    schemaVersion: 1,
    ts: "2026-07-08T00:00:00.000Z",
    dir: "out",
    seq,
    frameType: "system",
  };
}

describe("createMemorySink — in-order collection", () => {
  it("collects emitted records in order", () => {
    const sink = createMemorySink();
    sink.emit(rec(0));
    sink.emit(rec(1));
    sink.emit(rec(2));
    expect(sink.records.map((r) => r.seq)).toEqual([0, 1, 2]);
  });

  it("flush and close resolve", async () => {
    const sink = createMemorySink();
    sink.emit(rec(0));
    await expect(sink.flush()).resolves.toBeUndefined();
    await expect(sink.close()).resolves.toBeUndefined();
  });
});

describe("createMemorySink — BOUNDED ring (drop-oldest, plan-review F3)", () => {
  it("defaults to cap 1024", () => {
    const sink = createMemorySink();
    const total = 1024 + 5;
    for (let i = 0; i < total; i++) sink.emit(rec(i));
    expect(sink.records.length).toBe(1024);
    // holds the NEWEST 1024 (drop-oldest): first kept is total-1024, last is total-1
    expect(sink.records[0]?.seq).toBe(total - 1024);
    expect(sink.records[sink.records.length - 1]?.seq).toBe(total - 1);
  });

  it("honors an explicit cap, keeping the newest (drop-oldest)", () => {
    const cap = 16;
    const sink = createMemorySink({ cap });
    const total = cap + 10;
    for (let i = 0; i < total; i++) sink.emit(rec(i));
    expect(sink.records.length).toBe(cap);
    expect(sink.records[0]?.seq).toBe(total - cap); // oldest surviving
    expect(sink.records[cap - 1]?.seq).toBe(total - 1); // newest
  });
});
