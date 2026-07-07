import { describe, expect, it } from "bun:test";
import { createBufferedSink, type RecordExporter } from "../src/pipeline/sink.ts";
import type { TurnRecord } from "../src/pipeline/record.ts";

function rec(id: string): TurnRecord {
  return {
    schemaVersion: 1,
    ts: "2026-07-07T00:00:00.000Z",
    sessionId: id,
    transport: "stdio",
    stopReason: "end_turn",
    timing: { durationMs: 1 },
    tools: {},
  };
}

/** A recording exporter with a controllable gate + failure toggle. */
function fakeExporter(opts: { fail?: boolean; gate?: () => Promise<void> } = {}): {
  exporter: RecordExporter;
  batches: TurnRecord[][];
  exported: TurnRecord[];
} {
  const batches: TurnRecord[][] = [];
  const exported: TurnRecord[] = [];
  const exporter: RecordExporter = {
    async export(batch) {
      if (opts.gate) await opts.gate();
      if (opts.fail) throw new Error("collector down");
      batches.push(batch);
      exported.push(...batch);
    },
    async shutdown() {},
  };
  return { exporter, batches, exported };
}

describe("buffered sink — flush drains", () => {
  it("emit buffers; flush exports everything and empties the buffer", async () => {
    const { exporter, exported } = fakeExporter();
    const sink = createBufferedSink(exporter, { bufferMax: 10 });
    sink.emit(rec("a"));
    sink.emit(rec("b"));
    await sink.flush();
    expect(exported.map((r) => r.sessionId)).toEqual(["a", "b"]);
    // A second flush with nothing buffered is a no-op (no throw).
    await sink.flush();
    expect(exported).toHaveLength(2);
  });
});

describe("buffered sink — fail-open", () => {
  it("emit never throws even when the exporter rejects", async () => {
    const { exporter } = fakeExporter({ fail: true });
    const sink = createBufferedSink(exporter, { bufferMax: 10 });
    expect(() => sink.emit(rec("a"))).not.toThrow(); // sync, non-throwing
    // flush swallows the export failure (fail-open) — resolves, does not reject.
    await sink.flush();
  });

  it("an export failure counts the lost records as dropped (stderr + counted contract)", async () => {
    const { exporter } = fakeExporter({ fail: true });
    const sink = createBufferedSink(exporter, { bufferMax: 10 });
    sink.emit(rec("a"));
    sink.emit(rec("b"));
    await sink.flush(); // export rejects → both records lost + counted
    expect(sink.droppedCount()).toBe(2);
    expect(sink.bufferedCount()).toBe(0);
  });
});

describe("buffered sink — bounded ring + drop-oldest-counted", () => {
  it("caps the buffer at bufferMax, dropping the OLDEST, and counts drops", async () => {
    const { exporter, exported } = fakeExporter();
    const sink = createBufferedSink(exporter, { bufferMax: 3 });
    for (const id of ["a", "b", "c", "d", "e"]) {
      sink.emit(rec(id));
    }
    // 2 oldest (a, b) dropped; buffer holds the 3 newest.
    expect(sink.droppedCount()).toBe(2);
    await sink.flush();
    expect(exported.map((r) => r.sessionId)).toEqual(["c", "d", "e"]);
  });

  it("stays memory-bounded under a flood with a slow exporter", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { exporter } = fakeExporter({ gate: () => held });
    const sink = createBufferedSink(exporter, { bufferMax: 5 });
    for (let i = 0; i < 1000; i++) {
      sink.emit(rec("r" + i));
    }
    // Even mid-flood the retained buffer never exceeds bufferMax.
    expect(sink.bufferedCount()).toBeLessThanOrEqual(5);
    expect(sink.droppedCount()).toBeGreaterThanOrEqual(995);
    release();
    await sink.flush();
  });
});

describe("buffered sink — flush is safe to call repeatedly / concurrently", () => {
  it("two concurrent flushes do not double-export a record", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let gateUsed = false;
    const { exporter, exported } = fakeExporter({
      gate: () => {
        if (!gateUsed) {
          gateUsed = true;
          return held;
        }
        return Promise.resolve();
      },
    });
    const sink = createBufferedSink(exporter, { bufferMax: 10 });
    sink.emit(rec("a"));
    const f1 = sink.flush();
    const f2 = sink.flush();
    release();
    await Promise.all([f1, f2]);
    expect(exported.filter((r) => r.sessionId === "a")).toHaveLength(1); // no double-export
  });
});
