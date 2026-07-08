/**
 * Form-B shim — frame sinks. This module holds the sink CONTRACT
 * ({@link ShimFrameSink}) plus the process-local, dependency-free memory sink; the
 * secure JSONL file sink lives in {@link file://./emit.ts} so the pure in-memory path
 * carries no `node:fs` weight. Both are content-agnostic: they persist whatever
 * {@link ShimFrameRecord} the tap hands them, honoring the CAPTURE gate applied upstream
 * at record construction (§9.1).
 */

import type { ShimFrameRecord } from "./record.ts";

/**
 * A destination for tapped frame records. `emit` is synchronous and MUST NOT throw
 * (fail-open decoration, §8) — a sink swallows/counts its own failures rather than
 * letting them reach the wire. `flush` drains any buffered writes; `close` flushes then
 * releases resources (fds). Both are idempotent-safe to await more than once.
 */
export interface ShimFrameSink {
  emit(r: ShimFrameRecord): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

/** Default bound for the in-memory ring (drop-oldest) — plan-review F3. */
const DEFAULT_MEMORY_CAP = 1024;

/**
 * A BOUNDED in-memory ring of the most-recent records (drop-oldest). Never grows past
 * `cap` (default {@link DEFAULT_MEMORY_CAP}), so an unbounded stream cannot exhaust
 * memory — the oldest record is evicted once the ring is full (plan-review F3). Exposes
 * its backing `records` array (oldest→newest) for tests/introspection; `flush`/`close`
 * are no-ops that resolve (nothing to drain, no fd to release).
 */
export function createMemorySink(opts?: { cap?: number }): ShimFrameSink & {
  records: ShimFrameRecord[];
} {
  // A non-positive/non-integer/non-finite `cap` falls back to the default rather than
  // silently mis-bounding the ring.
  const cap =
    opts?.cap !== undefined && Number.isFinite(opts.cap) && opts.cap > 0
      ? Math.floor(opts.cap)
      : DEFAULT_MEMORY_CAP;
  const records: ShimFrameRecord[] = [];
  return {
    records,
    emit(r: ShimFrameRecord): void {
      records.push(r);
      if (records.length > cap) {
        // Drop-oldest: keep the ring pinned to the newest `cap` records.
        records.shift();
      }
    },
    async flush(): Promise<void> {},
    async close(): Promise<void> {},
  };
}
