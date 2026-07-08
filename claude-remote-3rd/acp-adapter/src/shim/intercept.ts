/**
 * Form-B shim — the intercept seam (Stage-5 mount point). PURE. Today this is the
 * IDENTITY tap: it observes live and forwards every frame verbatim — `mutate` is
 * identity, `deny` never happens. Stages 5+ (redaction, policy denial, frame rewrite)
 * hang off this one seam; keeping it a typed function from day one means the wiring is
 * already in place and the "all-seams-off == byte-identical passthrough" invariant is a
 * single, deep-equal-tested regression fence.
 */

/** The decision for one frame: the (possibly-rewritten) `frame` to forward, and whether
 *  to forward it at all. Today always `{ frame: obj, forward: true }`. */
export type Verdict = { frame: unknown; forward: boolean };

/**
 * Observe one frame flowing `dir` ("in" = toward `claude`, "out" = from `claude`) and
 * decide its fate. STUB: returns the frame unchanged and always forwards (observe-only).
 * `dir` is part of the contract now so Stage-5 policy can branch on direction without a
 * signature change.
 */
export function intercept(obj: unknown, _dir: "in" | "out"): Verdict {
  return { frame: obj, forward: true };
}
