import { describe, expect, it, spyOn } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { once } from "node:events";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { tapStream } from "../src/shim/tap.ts";
import { FrameSplitter } from "../src/shim/decode.ts";
import { createMemorySink } from "../src/shim/sink.ts";
import type { ShimFrameRecord } from "../src/shim/record.ts";
import type { ShimFrameSink } from "../src/shim/sink.ts";

const OUT_FIXTURE = fileURLToPath(
  new URL("./fixtures/simple-turn.wire.out.jsonl", import.meta.url),
);
const OUT_BYTES = fs.readFileSync(OUT_FIXTURE);
// The recorded fixture's frame types, in order — the independent oracle for classification.
const OUT_TYPES = OUT_BYTES.toString("utf8")
  .split("\n")
  .filter((l) => l.trim() !== "")
  .map((l) => JSON.parse(l).type as string);

/** A Writable that collects every byte it receives — the byte-exact passthrough oracle. */
function collector(): Writable & { buf(): Buffer } {
  const chunks: Buffer[] = [];
  const w = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  }) as Writable & { buf(): Buffer };
  w.buf = () => Buffer.concat(chunks);
  return w;
}

/** A monotonic seq source starting at 0. */
function seqSource(): () => number {
  let s = 0;
  return () => s++;
}

describe("tapStream — byte-exact passthrough decoupled from decode", () => {
  it("forwards the wire bytes VERBATIM and decorates one record per frame", async () => {
    const src = new PassThrough();
    const dst = collector();
    const sink = createMemorySink();
    tapStream(src, dst, "out", sink, { captureRaw: false, seq: seqSource() });

    src.end(OUT_BYTES);
    await once(dst, "finish");

    // (1) INDEPENDENT ORACLE: compare buffers, not the tap's own state.
    expect(dst.buf().equals(OUT_BYTES)).toBe(true);
    // (2) one record per frame, correct dir/seq/frameType.
    expect(sink.records.length).toBe(OUT_TYPES.length);
    expect(sink.records.map((r) => r.dir)).toEqual(OUT_TYPES.map(() => "out"));
    expect(sink.records.map((r) => r.seq)).toEqual(OUT_TYPES.map((_t, i) => i));
    expect(sink.records.map((r) => r.frameType)).toEqual(OUT_TYPES);
  });

  it("is byte-exact regardless of chunk boundaries (mid-line split)", async () => {
    const src = new PassThrough();
    const dst = collector();
    const sink = createMemorySink();
    tapStream(src, dst, "out", sink, { captureRaw: false, seq: seqSource() });

    // Split the fixture mid-line so a frame straddles two chunks (partial-line framing).
    const cut = Math.floor(OUT_BYTES.length / 2);
    src.write(OUT_BYTES.subarray(0, cut));
    src.write(OUT_BYTES.subarray(cut));
    src.end();
    await once(dst, "finish");

    expect(dst.buf().equals(OUT_BYTES)).toBe(true);
    // Framing across the boundary still yields exactly one record per frame.
    expect(sink.records.length).toBe(OUT_TYPES.length);
    expect(sink.records.map((r) => r.frameType)).toEqual(OUT_TYPES);
  });

  it("threads sessionId: onSessionId fires once, records carry it", async () => {
    const src = new PassThrough();
    const dst = collector();
    const sink = createMemorySink();
    const seen: string[] = [];
    tapStream(src, dst, "out", sink, {
      captureRaw: false,
      seq: seqSource(),
      onSessionId: (id) => seen.push(id),
    });

    src.end(OUT_BYTES);
    await once(dst, "finish");

    // The fixture carries this recorded session_id; onSessionId fires exactly once.
    expect(seen).toEqual(["b8ea9a03-ba8e-4e28-ae84-8d37c90e7764"]);
    // Every record from the first sighting onward carries the sessionId.
    const withSid = sink.records.filter((r) => r.sessionId !== undefined);
    expect(withSid.length).toBeGreaterThan(0);
    for (const r of withSid) {
      expect(r.sessionId).toBe("b8ea9a03-ba8e-4e28-ae84-8d37c90e7764");
    }
  });
});

describe("tapStream — EOF linchpin (F2): src end forwards to dst.end", () => {
  it("calls dst.end() when src ends (forward INPUT EOF to the child)", async () => {
    const src = new PassThrough();
    const dst = collector();
    const sink = createMemorySink();

    // Spy the exact dst.end reference the pipeline will call.
    const realEnd = dst.end.bind(dst);
    let endCalls = 0;
    (dst as unknown as { end: (...a: unknown[]) => unknown }).end = (...args: unknown[]) => {
      endCalls++;
      return (realEnd as (...a: unknown[]) => unknown)(...args);
    };

    tapStream(src, dst, "in", sink, { captureRaw: false, seq: seqSource() });
    src.end(OUT_BYTES);
    await once(dst, "finish");

    expect(endCalls).toBeGreaterThan(0); // EOF was forwarded to dst
  });
});

describe("tapStream — fail-open (F4): a decoration throw never corrupts the forward", () => {
  it("keeps dst byte-identical and the stream flowing when a frame's emit throws", async () => {
    const src = new PassThrough();
    const dst = collector();

    // A decorator that THROWS on one specific frame, otherwise records — proves the throw
    // is caught+counted and neither corrupts the forward nor stops later frames.
    const kept: ShimFrameRecord[] = [];
    const THROW_ON = 2;
    const throwingSink: ShimFrameSink = {
      emit(r) {
        if (r.seq === THROW_ON) throw new Error("boom");
        kept.push(r);
      },
      async flush() {},
      async close() {},
    };

    const tap = tapStream(src, dst, "out", throwingSink, {
      captureRaw: false,
      seq: seqSource(),
    });
    src.end(OUT_BYTES);
    await once(dst, "finish");

    // (1) forward is STILL byte-identical — the throw never reached the wire.
    expect(dst.buf().equals(OUT_BYTES)).toBe(true);
    // (2) the failure was caught + counted.
    expect(tap.errorCount).toBe(1);
    // (3) the stream kept flowing: frames before AND after the throwing one were emitted.
    const seqs = kept.map((r) => r.seq);
    expect(seqs).toContain(THROW_ON - 1);
    expect(seqs).toContain(THROW_ON + 1);
    expect(seqs).not.toContain(THROW_ON); // only the throwing frame was dropped
  });

  it("keeps dst byte-identical when the FRAMING layer (splitter.push) throws", async () => {
    // The framing throw is OUTSIDE the per-frame loop — it can only be caught by the tap's
    // TOP-LEVEL guard. If the forward were coupled to decode (decorate before cb), this
    // throw would tear down the pipeline and TRUNCATE the wire. Because the tap forwards
    // FIRST, the bytes reach dst regardless.
    const spy = spyOn(FrameSplitter.prototype, "push").mockImplementation(() => {
      throw new Error("framing boom");
    });
    try {
      const src = new PassThrough();
      const dst = collector();
      const sink = createMemorySink();
      const tap = tapStream(src, dst, "out", sink, {
        captureRaw: false,
        seq: seqSource(),
      });
      // Feed in two chunks so "keeps flowing" is observable: BOTH must forward despite the
      // framing layer throwing on every chunk.
      const cut = Math.floor(OUT_BYTES.length / 2);
      src.write(OUT_BYTES.subarray(0, cut));
      src.write(OUT_BYTES.subarray(cut));
      src.end();
      await once(dst, "finish");

      // (1) forward is STILL byte-identical — a framing throw never reached the wire.
      expect(dst.buf().equals(OUT_BYTES)).toBe(true);
      // (2) every chunk's framing throw was caught + counted by the top-level guard.
      expect(tap.errorCount).toBeGreaterThanOrEqual(2);
      // (3) no records emitted (decode never ran) — but the wire was unaffected.
      expect(sink.records.length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("tapStream — backpressure (T6): dst that never drains pauses src", () => {
  it("propagates write()===false and pauses src (readableFlowing===false)", async () => {
    const src = new PassThrough({ highWaterMark: 64 });
    // A Writable whose callback is NEVER invoked → it never drains; tiny HWM so the very
    // first write saturates it and backpressure builds all the way to src.
    const stalls: Array<() => void> = [];
    const dst = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, cb) {
        stalls.push(() => cb()); // captured, never called → permanent backpressure
      },
    });
    const sink = createMemorySink();
    tapStream(src, dst, "out", sink, { captureRaw: false, seq: seqSource() });

    // Push bytes until a write is refused — generous enough to overflow every buffer
    // between src and the stalled dst (src HWM + tap's default readable+writable HWM + dst).
    const big = Buffer.alloc(4096, 0x61);
    let lastWrite = true;
    for (let i = 0; i < 256 && lastWrite; i++) {
      lastWrite = src.write(big);
    }
    // Let the pipeline pump until it wedges on the stalled dst.
    await new Promise((r) => setTimeout(r, 50));

    // (1) backpressure reached the source: a write returned false.
    expect(lastWrite).toBe(false);
    // (2) src is PAUSED (not flowing) — not a fuzzy "bounded".
    expect(src.readableFlowing).toBe(false);

    // Release so the test can tear down cleanly.
    src.destroy();
    dst.destroy();
  });
});

describe("tapStream — trace safety (§9.1): classification-only, never frame text", () => {
  it("emits `dir seq type[:subtype]` lines carrying NONE of a content sentinel", async () => {
    // A frame whose CONTENT holds a unique sentinel — the independent oracle for "no
    // frame text leaked into trace".
    const SENTINEL = "SENTINEL-9f3a-do-not-leak";
    const frames = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: SENTINEL }] },
      }),
      JSON.stringify({ type: "result", subtype: "success" }),
    ];
    const wire = Buffer.from(frames.join("\n") + "\n", "utf8");

    const src = new PassThrough();
    const dst = collector();
    const sink = createMemorySink();
    const traceLines: string[] = [];
    tapStream(src, dst, "out", sink, {
      captureRaw: false,
      seq: seqSource(),
      trace: (l) => traceLines.push(l),
    });

    src.end(wire);
    await once(dst, "finish");

    // one trace line per frame, classification-only, with NONE of the sentinel.
    expect(traceLines.length).toBe(3);
    for (const l of traceLines) {
      expect(l).not.toContain(SENTINEL);
      // shape: `out <seq> <type>[:<subtype>]`
      expect(l).toMatch(/^out \d+ [a-z_]+(:[a-z_]+)?$/);
    }
    expect(traceLines[0]).toBe("out 0 system:init");
    expect(traceLines[1]).toBe("out 1 assistant");
    expect(traceLines[2]).toBe("out 2 result:success");
  });
});

describe("tapStream — CAPTURE gate", () => {
  it("captureRaw:false → records omit raw", async () => {
    const src = new PassThrough();
    const dst = collector();
    const sink = createMemorySink();
    tapStream(src, dst, "out", sink, { captureRaw: false, seq: seqSource() });
    src.end(OUT_BYTES);
    await once(dst, "finish");
    for (const r of sink.records) {
      expect("raw" in r).toBe(false);
    }
  });

  it("captureRaw:true → records carry raw (the parsed frame object)", async () => {
    const src = new PassThrough();
    const dst = collector();
    const sink = createMemorySink();
    tapStream(src, dst, "out", sink, { captureRaw: true, seq: seqSource() });
    src.end(OUT_BYTES);
    await once(dst, "finish");
    // every parseable frame carries raw; raw.type matches the classified frameType.
    for (const r of sink.records) {
      expect("raw" in r).toBe(true);
      expect((r.raw as { type?: string }).type).toBe(r.frameType);
    }
  });
});
