import type { ServerRegistry } from "./registry.ts";

/**
 * The idle-eviction sweep scheduler (extracted from the coverage-ignored server I/O
 * shell so its branching — the disable path, the interval clamp, the error handling — is
 * a UNIT, not untested delivery-mechanism glue, plan §11 M3). The eviction LOGIC itself
 * lives in {@link ServerRegistry.evictIdle}; this only decides WHEN to call it.
 */

/** The sweep period for a given idle TTL: frequent enough to reclaim promptly, but
 *  bounded so a long TTL doesn't wait a full TTL between sweeps and a tiny one doesn't
 *  spin. Clamped to [1s, 60s]. */
export function sweepIntervalMs(ttlMs: number): number {
  return Math.max(1_000, Math.min(ttlMs, 60_000));
}

/**
 * Start periodically reclaiming idle sessions past `ttlMs` (design §8 / plan §5-M2).
 * Returns a stop handle (clears the timer). `ttlMs <= 0` disables eviction → a no-op stop
 * and NO timer. The interval is `unref`'d so a quiet server never stays alive just for the
 * sweep. A sweep's failure is logged — never swallowed silently — and cannot wedge the
 * next tick. `intervalMs` is injectable for deterministic tests; production uses the clamp.
 */
export function startIdleSweep(
  registry: Pick<ServerRegistry, "evictIdle">,
  ttlMs: number,
  intervalMs: number = sweepIntervalMs(ttlMs),
): () => void {
  if (ttlMs <= 0) {
    return () => {};
  }
  const timer = setInterval(() => {
    registry.evictIdle(ttlMs).catch((e: unknown) => {
      console.error("[claude-acp] idle eviction sweep failed:", e);
    });
  }, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
