/**
 * depth.ts — spawn-depth enforcement + resolution scaffolding (F15, honestly INERT in S4).
 *
 * A peer spawned via `spawn_peer` may itself run `spawn_peer` (S5 wires the MCP server INTO the peer's
 * worker), so an unbounded chain could fork the backend to death. The bound is a max spawn DEPTH: each
 * spawn carries an incoming depth, rejects beyond MA_MCP_MAX_DEPTH, and injects `MA_MCP_SPAWN_DEPTH =
 * incoming+1` into the child's worker ENV — the value S5's in-worker callback will read back and forward
 * as ITS incoming depth.
 *
 * INERT IN S4: there is NO callback yet that threads a parent's depth into an external `spawn_peer` call,
 * so an external client's incoming depth is ALWAYS 0 → the check never rejects (0 < default 3) and the
 * injected value is always 1. This lands the enforcement point + the env seam now; S5 makes it live by
 * supplying a non-zero incoming depth from the in-worker callback. The depth rides ONLY in the worker ENV
 * (F15) — never a top-level SessionObj field.
 */
export function resolveMaxDepth(): number {
  const n = Number(process.env.MA_MCP_MAX_DEPTH);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

export type DepthDecision = { ok: true; childDepth: number } | { ok: false; max: number };

/** Reject a spawn whose incoming depth is at/beyond the max; else return the child's depth (incoming+1).
 *  Pure + synthetic-input testable (S5 will feed a real non-zero incoming depth). */
export function depthCheck(incomingDepth: number, maxDepth: number): DepthDecision {
  if (incomingDepth >= maxDepth) return { ok: false, max: maxDepth };
  return { ok: true, childDepth: incomingDepth + 1 };
}
