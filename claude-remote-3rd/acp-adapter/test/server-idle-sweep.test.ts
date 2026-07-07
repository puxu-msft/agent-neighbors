import { describe, expect, it } from "bun:test";
import { sweepIntervalMs, startIdleSweep } from "../src/server/idle-sweep.ts";

// Unit tests for the idle-eviction SWEEP SCHEDULER (plan §11 M3 — the delivery mechanism
// for idle eviction, extracted from the coverage-ignored frontend shell so its branching
// is a tested unit). The eviction LOGIC is tested in server-registry.test.ts; here we pin
// WHEN it fires: the interval clamp, the disable path, that ticks call evictIdle, that the
// stop handle halts it, and that a failing sweep is logged (not swallowed) without wedging.

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("sweepIntervalMs", () => {
  it("clamps the sweep period to [1s, 60s]", () => {
    expect(sweepIntervalMs(500)).toBe(1_000); // tiny TTL → floor (don't spin)
    expect(sweepIntervalMs(30_000)).toBe(30_000); // in range → as-is
    expect(sweepIntervalMs(60_000)).toBe(60_000);
    expect(sweepIntervalMs(30 * 60_000)).toBe(60_000); // long TTL → ceiling (don't wait a full TTL)
  });
});

describe("startIdleSweep", () => {
  /** A registry stub recording evictIdle calls; `fail` makes it reject. */
  function fakeRegistry(fail = false) {
    const calls: number[] = [];
    return {
      calls,
      evictIdle: async (ttlMs: number) => {
        calls.push(ttlMs);
        if (fail) throw new Error("boom");
      },
    };
  }

  it("ttlMs <= 0 disables the sweep: a no-op stop and evictIdle is never called", async () => {
    const reg = fakeRegistry();
    const stop = startIdleSweep(reg, 0, 5);
    await wait(30);
    expect(reg.calls).toEqual([]);
    expect(() => stop()).not.toThrow(); // no-op stop is safe
  });

  it("periodically calls registry.evictIdle(ttlMs) until stopped", async () => {
    const reg = fakeRegistry();
    const stop = startIdleSweep(reg, 12_345, 5); // injected fast interval
    await wait(35);
    stop();
    const after = reg.calls.length;
    expect(after).toBeGreaterThan(0);
    expect(reg.calls.every((t) => t === 12_345)).toBe(true); // always the TTL
    await wait(30);
    expect(reg.calls.length).toBe(after); // stop() halted further ticks
  });

  it("a failing sweep is caught (no unhandled rejection) and the timer keeps ticking", async () => {
    const reg = fakeRegistry(true); // every evictIdle rejects
    const stop = startIdleSweep(reg, 1_000, 5);
    await wait(35);
    stop();
    // The rejections were caught (this run does not crash on an unhandled rejection) and
    // a rejected tick did not wedge the next one → multiple calls accumulated.
    expect(reg.calls.length).toBeGreaterThan(1);
  });
});
