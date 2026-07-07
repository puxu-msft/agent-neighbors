/**
 * quota.ts — the MCP spawn-quota accounting seam.
 *
 * A global `mcpSpawned: Set<maSessionId>` of the sessions minted through `spawn_peer`,
 * plus a `pending` count of reserved-but-not-yet-committed slots. The accounting is
 * kept correct + complete NOW; the LIMIT thresholds (a global cap, a per-conn cap,
 * the reject) are DEFERRED to P4 — here `reserve()` always succeeds.
 *
 * F4 discipline (no slot leak, no TOCTOU): `spawn_peer` calls `reserve()`
 * SYNCHRONOUSLY before any await (so a concurrent spawn can't slip past a future
 * cap between the check and the mint), then `commit(id)` once the session id exists,
 * or `rollback()` if `createSessionInternal` returned `{ok:false}` / threw. The
 * terminal-release hook calls `release(id)` when a spawned session reaches terminal.
 *
 *   reserve()  → pending++          (before the await; P4: return false at the cap)
 *   commit(id) → pending--, add id  (create succeeded)
 *   rollback() → pending--          (create failed before an id existed)
 *   release(id)→ drop id            (session terminal; no-op for a non-mcp id)
 *   count()    → committed + pending (what a P4 cap check compares)
 */
export type Quota = {
  reserve(): boolean;
  commit(maSessionId: string): void;
  rollback(): void;
  release(maSessionId: string): void;
  count(): number;
  readonly mcpSpawned: Set<string>;
};

export function createQuota(): Quota {
  const mcpSpawned = new Set<string>();
  let pending = 0;
  return {
    // P2: no cap yet — always succeeds. P4 will compare count() against the limit here
    // and return false (spawn_peer then surfaces the rejection LOUDLY without minting).
    reserve() {
      pending++;
      return true;
    },
    commit(id) {
      if (pending > 0) pending--;
      mcpSpawned.add(id);
    },
    rollback() {
      if (pending > 0) pending--;
    },
    release(id) {
      mcpSpawned.delete(id); // no-op if this id was never mcp-spawned (non-mcp terminal)
    },
    count() {
      return mcpSpawned.size + pending;
    },
    mcpSpawned,
  };
}
