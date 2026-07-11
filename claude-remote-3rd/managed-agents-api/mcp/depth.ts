/**
 * depth.ts — spawn-depth enforcement + resolution scaffolding (F15, honestly INERT in S4).
 *
 * A peer spawned via `spawn_peer` may itself run `spawn_peer` (S5 wires the MCP server INTO the peer's
 * worker), so an unbounded chain could fork the backend to death. The bound is a max spawn DEPTH: each
 * spawn carries an incoming depth (derived server-side from the caller's identity) and is rejected beyond
 * MA_MCP_MAX_DEPTH. The derived depth is persisted in the peer's `ma:runtime` (NOT a child env — the old
 * MA_MCP_SPAWN_DEPTH env was write-only and is retired); a callback worker's own depth is re-derived
 * server-side from its transparent-id on the next hop.
 *
 * S5-LIVE + transparent-id: a callback worker's incoming depth is derived server-side from its identity's
 * persisted `ma:runtime.depth` (the ceiling rejects childDepth > MA_MCP_MAX_DEPTH). The derived depth is
 * persisted in the peer's `ma:runtime` — never a child env (the old MA_MCP_SPAWN_DEPTH is retired) and never
 * a top-level SessionObj field. Per ADR-040 the ceiling is caller-selectable against a malicious worker
 * (present a shallower same-tree sid → reset derived depth); the hard fork bound is quota, not depth.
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
