import type { Store } from "./store";

// Boot reconciliation (spec P0-3). A cloud session's runtime (its claude child) died with the
// previous process, so a non-terminal cloud session reloaded from disk has no live handle and
// can't be driven (POST .../events would 404). Transition each orphaned cloud session to an honest
// terminal state and record a `session.status_terminated` event, so a reconnecting client observes
// closure (and POST .../events answers 409, not a bare 404). Bridge sessions are LEFT UNTOUCHED —
// the lease-reclaim queue owns their recovery (ADR-013/019). This complements the shutdown contract
// (ADR-019), which stops children but does not persist a terminal status.
//
// Returns the ids of the sessions it terminated, so the caller can do redis-mode cleanup (DEL ma:live +
// XADD a stream terminal) for a session another replica might be relaying — reconcile itself stays
// synchronous + redis-agnostic (it only touches this replica's own SQLite; single-owner, so no
// cross-replica hazard).
export function reconcileOnBoot(
  store: Store,
  opts: { now: () => string; idGen: (p: "sevt") => string },
): string[] {
  const terminated: string[] = [];
  // page 0 with an unbounded limit → every persisted session.
  for (const s of store.listSessions({ limit: Number.MAX_SAFE_INTEGER, page: 0 })) {
    if (s.status === "terminated") continue; // already closed — don't re-append a terminal event
    const env = store.getEnv(s.environment_id);
    const envType = (env?.config as { type?: string } | null)?.type;
    if (envType === "bridge") continue; // reclaim queue owns bridge sessions
    // cloud, or a missing/unknown env → orphaned; close it honestly (safe default, never throws).
    s.status = "terminated";
    s.archived_at = opts.now();
    store.putSession(s);
    store.appendEvent(s.id, { id: opts.idGen("sevt"), type: "session.status_terminated", processed_at: opts.now() });
    terminated.push(s.id);
  }
  return terminated;
}
