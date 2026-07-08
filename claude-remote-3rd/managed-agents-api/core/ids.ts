import { monotonicFactory } from "./ulid";

export type IdPrefix = "agent" | "env" | "session" | "sevt" | "replica" | "skill";

/**
 * Id generator. Production (no `salt`) mints ULID-backed ids — globally unique
 * without per-process bookkeeping, so no collision across a restart (spec P0-2).
 * When a `salt` is given, falls back to a deterministic counter (test-only:
 * resume- and order-stable, no Date.now/Math.random). ULID entropy is injectable
 * via `ulidOpts` so ULID-path tests can be deterministic too.
 */
export function makeIdGen(
  salt?: string,
  ulidOpts?: { now?: () => number; rng?: () => number },
): (prefix: IdPrefix) => string {
  if (salt !== undefined) {
    let n = 0;
    return (prefix: IdPrefix): string => {
      n += 1;
      return `${prefix}_${salt}${n.toString(36).padStart(8, "0")}`;
    };
  }
  const ulid = monotonicFactory(ulidOpts);
  return (prefix: IdPrefix): string => `${prefix}_${ulid()}`;
}
