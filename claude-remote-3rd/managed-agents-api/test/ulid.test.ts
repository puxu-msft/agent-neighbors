import { test, expect } from "bun:test";
import { ulid, monotonicFactory } from "../core/ulid";

// Crockford base32 alphabet: 0-9 A-Z minus I, L, O, U.
const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// Small seeded LCG → [0,1); lets us prove determinism under injected entropy.
function makeSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test("ulid is 26 Crockford-base32 chars", () => {
  expect(ulid()).toMatch(CROCKFORD);
});

test("ulids are unique across many rapid calls", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 10000; i++) seen.add(ulid());
  expect(seen.size).toBe(10000);
});

test("ulids are strictly monotonic within the same millisecond", () => {
  const gen = monotonicFactory({ now: () => 1_700_000_000_000 }); // frozen clock
  let prev = gen();
  for (let i = 0; i < 1000; i++) {
    const next = gen();
    expect(next > prev).toBe(true); // lexicographic increase
    prev = next;
  }
});

test("ulids sort lexicographically by time", () => {
  const early = monotonicFactory({ now: () => 1000 })();
  const late = monotonicFactory({ now: () => 2000 })();
  expect(early < late).toBe(true);
});

test("deterministic under injected now + rng (test-safe)", () => {
  const a = monotonicFactory({ now: () => 1_700_000_000_000, rng: makeSeededRng(42) })();
  const b = monotonicFactory({ now: () => 1_700_000_000_000, rng: makeSeededRng(42) })();
  expect(a).toBe(b);
});

test("rejects out-of-range time", () => {
  expect(() => monotonicFactory({ now: () => -1 })()).toThrow();
  expect(() => monotonicFactory({ now: () => 2 ** 48 })()).toThrow();
});
