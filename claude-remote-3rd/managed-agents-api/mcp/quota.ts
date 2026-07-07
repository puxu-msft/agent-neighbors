/**
 * quota.ts — the MCP spawn-quota accounting + LAYERED ENFORCEMENT seam.
 *
 * A global `mcpSpawned: Set<maSessionId>` of the sessions minted through `spawn_peer`, a global `pending`
 * count of reserved-but-not-yet-committed slots, and a per-connection tally so each mcp-session-id's
 * concurrent spawns can be capped independently. P2 built the ACCOUNTING (correct, leak-free); P4 turns
 * `reserve()` into an ENFORCING check without changing the accounting behaviour.
 *
 * TWO layered caps (both enforced on every reserve):
 *   - GLOBAL `MA_MCP_SPAWN_QUOTA` (default 32) — reject when count() (committed + pending) ≥ cap. Keyed on
 *     server-side accounting the client can't reset, so a re-`initialize` churn (fresh mcp-session-id)
 *     evades the per-conn sub-cap but STILL hits this ceiling. Churn-proof.
 *   - PER-CONN `MA_MCP_SPAWN_QUOTA_PER_CONN` (default 8) — reject when THIS mcp-session-id already holds
 *     ≥ perConn concurrent slots (its committed + pending tally). "Its budget" — a single greedy
 *     connection can't monopolise the global pool.
 * `reserve()` returns a discriminated `{ok:false, which}` so `spawn_peer` surfaces WHICH cap was hit
 * LOUDLY as MCP text. Global is checked first (the hard backend ceiling), then the per-conn sub-cap.
 *
 * F4 discipline (no slot leak, no TOCTOU): `spawn_peer` calls `reserve(mcpSessionId)` SYNCHRONOUSLY
 * before any await — the check + tally-bump is atomic w.r.t. concurrent spawns (two in-flight spawns
 * from the same conn both count against the per-conn tally before either commits) — then `commit(id, conn)`
 * once the session id exists, or `rollback(conn)` if create returned `{ok:false}` / threw. The
 * terminal-release hook calls `release(id)` when a spawned session reaches terminal.
 *
 *   reserve(conn) → cap-check; on pass pending++ + perConn[conn]++   (before the await)
 *   commit(id,conn)→ pending--, add id, remember id→conn            (create succeeded; tally unchanged)
 *   rollback(conn) → pending--, perConn[conn]--                     (create failed before an id existed)
 *   release(id)    → drop id, perConn[owner]--                      (session terminal; no-op for a non-mcp id)
 *   count()        → committed + pending  (the global cap comparand)
 *   perConnCount(conn) → this connection's committed + pending tally
 */
export type ReserveResult = { ok: true } | { ok: false; which: "global" | "per_conn" };

export type Quota = {
  reserve(mcpSessionId?: string): ReserveResult;
  commit(maSessionId: string, mcpSessionId?: string): void;
  rollback(mcpSessionId?: string): void;
  release(maSessionId: string): void;
  count(): number;
  perConnCount(mcpSessionId: string): number;
  readonly mcpSpawned: Set<string>;
};

// The default caps. Read at reserve time (not build) so they're tunable per-decision without a rebuild.
// A malformed/negative value falls back to the default (never silently disables the cap), but an explicit
// 0 is HONORED as "forbid all spawns" (n >= 0) — symmetric with depth's resolveMaxDepth, so an operator
// who sets the cap to 0 to freeze spawning gets exactly that, not a silent fallback to the default.
function globalCap(): number {
  const n = Number(process.env.MA_MCP_SPAWN_QUOTA);
  return Number.isFinite(n) && n >= 0 ? n : 32;
}
function perConnCap(): number {
  const n = Number(process.env.MA_MCP_SPAWN_QUOTA_PER_CONN);
  return Number.isFinite(n) && n >= 0 ? n : 8;
}

export function createQuota(): Quota {
  const mcpSpawned = new Set<string>();
  let pending = 0;
  // Per-connection tally of committed + pending slots (mcp-session-id → count), so a connection's budget
  // is enforced independent of the global pool. An maSessionId→conn map lets release() find whose tally
  // to decrement when a spawned session terminates.
  const perConn = new Map<string, number>();
  const spawnedBy = new Map<string, string>();
  const inc = (conn: string) => perConn.set(conn, (perConn.get(conn) ?? 0) + 1);
  const dec = (conn: string) => {
    const v = perConn.get(conn) ?? 0;
    if (v <= 1) perConn.delete(conn);
    else perConn.set(conn, v - 1);
  };
  const count = () => mcpSpawned.size + pending;
  return {
    reserve(mcpSessionId) {
      // GLOBAL cap first (the churn-proof backend ceiling): committed + pending must be under the cap.
      if (count() >= globalCap()) return { ok: false, which: "global" };
      // PER-CONN sub-cap: this connection's own committed + pending tally must be under its budget.
      if (mcpSessionId !== undefined && (perConn.get(mcpSessionId) ?? 0) >= perConnCap()) {
        return { ok: false, which: "per_conn" };
      }
      pending++;
      if (mcpSessionId !== undefined) inc(mcpSessionId);
      return { ok: true };
    },
    commit(id, mcpSessionId) {
      if (pending > 0) pending--;
      mcpSpawned.add(id);
      // Remember which conn owns this committed slot so release() can decrement the right tally. The
      // per-conn count itself is unchanged (the reserve already counted it — pending → committed).
      if (mcpSessionId !== undefined) spawnedBy.set(id, mcpSessionId);
    },
    rollback(mcpSessionId) {
      if (pending > 0) pending--;
      if (mcpSessionId !== undefined) dec(mcpSessionId); // the reservation never became a committed slot
    },
    release(id) {
      if (mcpSpawned.delete(id)) {
        // A committed slot went terminal — free the owning connection's tally too.
        const conn = spawnedBy.get(id);
        if (conn !== undefined) { dec(conn); spawnedBy.delete(id); }
      }
      // no-op if this id was never mcp-spawned (a non-mcp terminal hits the same hook)
    },
    count,
    perConnCount(mcpSessionId) {
      return perConn.get(mcpSessionId) ?? 0;
    },
    mcpSpawned,
  };
}
