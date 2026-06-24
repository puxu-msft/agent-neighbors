export type IdPrefix = "agent" | "env" | "session" | "sevt";

/** Deterministic per-salt id generator. No Date.now/Math.random (resume- and test-safe). */
export function makeIdGen(salt: string) {
  let n = 0;
  return (prefix: IdPrefix): string => {
    n += 1;
    return `${prefix}_${salt}${n.toString(36).padStart(8, "0")}`;
  };
}
