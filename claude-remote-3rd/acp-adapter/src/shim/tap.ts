/**
 * Form-B shim — the wire tap (§3, §8). Wires ONE direction of the stream-json channel
 * between the claude-agent-SDK and the real `claude`: `pipeline(src → passiveTap → dst)`.
 *
 * Two invariants, decoupled by construction:
 *
 *   1. **Byte-exact passthrough.** The passive tap is a {@link Transform} that pushes each
 *      chunk to `dst` VERBATIM and SYNCHRONOUSLY — before any decode work — so the wire
 *      bytes are never rebuilt, mutated, or reordered. Decoration reads a defensive COPY of
 *      the chunk; it can never touch the forwarded buffer. Backpressure from `dst`
 *      propagates back to `src` through the Transform's own readable-side high-water mark
 *      (no flowing-mode `on('data')` tee — Arch-6).
 *   2. **Fail-open decoration (§8).** Per frame off the copy: classify → intercept (stub
 *      forwards) → buildRecord → sink.emit, plus optional classification-only trace. ANY
 *      throw anywhere in that chain is caught and counted on {@link TapStream.errorCount};
 *      it NEVER stalls or corrupts the forward. The tap must never crash the wire.
 *
 * **EOF is the graceful linchpin (§6b, plan-review F2):** when `src` ends, the pipeline
 * ends `dst` — forwarding the INPUT EOF to the child so a well-behaved `claude` self-closes.
 *
 * `trace` (when set) is CLASSIFICATION-ONLY (`dir seq type[:subtype]`) — never frame text
 * (§9.1). Content-bearing `raw` is CAPTURE-gated upstream in {@link buildRecord}.
 */

import { Transform, pipeline, type Readable, type Writable } from "node:stream";
import { FrameSplitter, classifyFrame } from "./decode.ts";
import { intercept } from "./intercept.ts";
import { buildRecord } from "./record.ts";
import type { ShimFrameSink } from "./sink.ts";

/** The passive tap stream, exposing a running count of caught decoration failures (§8)
 *  and a `done` promise that settles when the underlying pipeline has fully drained
 *  (both ends finished/closed or errored) — the host awaits it to flush before exit. */
export interface TapStream extends Readable {
  /** Number of frames whose decoration threw and was swallowed (fail-open, §8). */
  errorCount: number;
  /** Resolves when `pipeline(src, tap, dst)` completes (drain fence for the host). */
  done: Promise<void>;
}

/** Per-direction tap options. `seq` is the caller-owned monotonic sequence source so both
 *  directions can share one ordering fence or keep independent counters. */
export interface TapOpts {
  /** Attach content-bearing `raw` to records (CAPTURE gate, §9.1). */
  captureRaw: boolean;
  /** Classification-only trace sink (`dir seq type[:subtype]`); never frame text (§9.1). */
  trace?: (line: string) => void;
  /** Called once with the first `session_id` observed on this direction. */
  onSessionId?: (id: string) => void;
  /** Monotonic per-direction sequence source (caller-owned). */
  seq: () => number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/**
 * Tap one direction (`dir`) of the wire: forward `src`→`dst` byte-exact with backpressure,
 * decorating a copy of each chunk into `sink`. Returns the passive {@link TapStream} (its
 * `errorCount` is the fail-open counter). The full `pipeline(src, tap, dst)` is wired here;
 * when `src` ends, `dst` is ended (EOF forwarded to the child — the §6b linchpin).
 */
export function tapStream(
  src: Readable,
  dst: Writable,
  dir: "in" | "out",
  sink: ShimFrameSink,
  opts: TapOpts,
): TapStream {
  const splitter = new FrameSplitter();
  let sessionId: string | undefined;

  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      // Snapshot a defensive COPY for decoration BEFORE anything else — the forwarded
      // buffer and the decode buffer are now fully independent.
      const copy = Buffer.from(chunk);
      // (1) BYTE-EXACT FORWARD FIRST — synchronously, before ANY decode work. `cb(null,
      //     chunk)` is the canonical Transform idiom: it pushes the ORIGINAL `chunk`
      //     verbatim AND honors backpressure — if that push saturates the readable side the
      //     next `_transform` (hence `src`) stalls until `dst` drains (Arch-6, no flowing-
      //     mode tee). Forwarding first means the wire never waits on decode/emit — not on a
      //     blocking `fs.writeSync` in the JSONL sink, and not on a decode/framing throw.
      cb(null, chunk);
      // (2) DECORATION off the copy, AFTER the forward, under a TOP-LEVEL fail-open guard
      //     (§8): ANY throw — a per-frame decode/build/emit failure (also caught in-loop so
      //     the rest of the chunk still decorates) OR a framing-layer throw from
      //     `splitter.push` — is caught + counted here and can NEVER stall or corrupt the
      //     already-forwarded wire.
      try {
        decorate(copy);
      } catch {
        tap.errorCount++;
      }
    },
  }) as Transform & TapStream;
  tap.errorCount = 0;

  /** Decorate every complete frame carved from `copy` (never the forwarded buffer). Each
   *  FRAME is independently fail-open (a per-frame decode/build/emit throw is caught in-loop
   *  and counted, so the rest of the chunk still decorates); a FRAMING-layer throw from
   *  `splitter.push` propagates to the caller's top-level guard (which also counts it). The
   *  forward has already happened, so neither path can touch the wire. */
  function decorate(copy: Buffer): void {
    for (const { line, obj } of splitter.push(copy)) {
      void line; // carved boundary only; content is never rebuilt/emitted from it (§9.1)
      try {
        const frame = classifyFrame(obj);
        // Stage-5 seam: today the identity tap forwards every frame (observe-only).
        intercept(obj, dir);
        if (isRecord(obj)) {
          const sid = obj.session_id;
          if (typeof sid === "string" && sessionId === undefined) {
            sessionId = sid;
            opts.onSessionId?.(sid);
          }
        }
        const rec = buildRecord({
          dir,
          seq: opts.seq(),
          frame,
          obj,
          captureRaw: opts.captureRaw,
          sessionId,
        });
        sink.emit(rec);
        if (opts.trace) {
          // CLASSIFICATION-ONLY: dir seq type[:subtype]. Never `line`/frame text (§9.1).
          const label = frame.subtype ? `${frame.type}:${frame.subtype}` : frame.type;
          opts.trace(`${dir} ${rec.seq} ${label}`);
        }
      } catch {
        // Fail-open (§8): this frame's decoration failed; count it and move on. The wire is
        // already decoupled (forwarded verbatim by `cb(null, chunk)`), so nothing leaks.
        tap.errorCount++;
      }
    }
  }

  // `pipeline(src, tap, dst)` forwards data with backpressure AND ends `dst` when `src`
  // ends (the §6b EOF linchpin) while wiring error-propagation/teardown across all three.
  // Errors are swallowed into `done` (resolved, never rejected): a broken pipe must not
  // throw an unhandled rejection; the host owns process-level exit on child death (§9.5) and
  // awaits `done` only as a drain fence (e.g. to flush stdout before exit).
  tap.done = new Promise<void>((resolve) => {
    pipeline(src, tap, dst, () => resolve());
  });

  return tap;
}
