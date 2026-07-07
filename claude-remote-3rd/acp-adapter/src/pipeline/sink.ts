import type { TelemetrySink, TurnRecord } from "./record.ts";

/** The network exporter the buffered sink drives. Implemented by the OTEL + HTTP sinks
 *  (P4.4). `export` sends one batch; a rejection is treated as fail-open (swallowed +
 *  counted). `shutdown` releases the exporter's own resources (providers/keep-alive). */
export interface RecordExporter {
  export(batch: TurnRecord[]): Promise<void>;
  shutdown(): Promise<void>;
}

export interface BufferedSinkOpts {
  /** Max records retained before dropping the OLDEST (drop-oldest-counted). */
  bufferMax: number;
  /** Background flush cadence (ms). A timer batches the buffer to the exporter. Default
   *  5000. The timer is `unref`'d so it never keeps the process alive. */
  batchIntervalMs?: number;
}

/** The buffered sink plus test-observable counters. */
export interface BufferedSink extends TelemetrySink {
  droppedCount(): number;
  bufferedCount(): number;
  /** Stop the background flusher + release the exporter. Idempotent. */
  shutdown(): Promise<void>;
}

const DEFAULT_BATCH_INTERVAL_MS = 5_000;

/**
 * A fail-open, bounded, drop-oldest-counted sink over a {@link RecordExporter} (§5).
 * `emit` is SYNCHRONOUS and never throws/awaits the network — it appends to a ring buffer
 * (dropping the oldest + counting when full). A background flusher (unref'd interval)
 * batches the buffer to the exporter; an export failure is swallowed to stderr (fail-open)
 * — a dead collector degrades telemetry only, never a turn. `flush()` drains synchronously-
 * pending records (wired into shutdown). Concurrent flushes are serialized (no double-export).
 */
export function createBufferedSink(exporter: RecordExporter, opts: BufferedSinkOpts): BufferedSink {
  const bufferMax = Math.max(1, opts.bufferMax);
  const intervalMs = opts.batchIntervalMs ?? DEFAULT_BATCH_INTERVAL_MS;

  let buffer: TurnRecord[] = [];
  let dropped = 0;
  let closed = false;
  /** Serializes flushes: the tail of the in-flight flush, so a concurrent flush chains
   *  after it rather than draining the same records twice. */
  let flushing: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;

  function ensureTimer(): void {
    if (timer !== undefined || closed) {
      return;
    }
    timer = setInterval(() => {
      void flush();
    }, intervalMs);
    // Never keep the event loop alive for telemetry (Bun/Node both support unref).
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  function emit(record: TurnRecord): void {
    if (closed) {
      return;
    }
    buffer.push(record);
    while (buffer.length > bufferMax) {
      buffer.shift(); // drop OLDEST
      dropped++;
    }
    ensureTimer();
  }

  async function drainOnce(): Promise<void> {
    if (buffer.length === 0) {
      return;
    }
    const batch = buffer;
    buffer = [];
    try {
      await exporter.export(batch);
    } catch (err) {
      // Fail-open: a dead/erroring collector degrades telemetry only. Count the loss
      // (surfaced via droppedCount) and log to stderr — never rethrow, never block a turn.
      dropped += batch.length;
      console.error(`[claude-acp] telemetry export failed (${batch.length} records dropped):`, err);
    }
  }

  function flush(): Promise<void> {
    // Chain after any in-flight flush so two callers never drain the same records.
    flushing = flushing.then(drainOnce, drainOnce);
    return flushing;
  }

  async function shutdown(): Promise<void> {
    if (closed) {
      await flushing;
      return;
    }
    closed = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    await flush(); // drain the remainder
    try {
      await exporter.shutdown();
    } catch (err) {
      console.error("[claude-acp] telemetry exporter shutdown failed:", err);
    }
  }

  return {
    emit,
    flush,
    shutdown,
    droppedCount: () => dropped,
    bufferedCount: () => buffer.length,
  };
}
