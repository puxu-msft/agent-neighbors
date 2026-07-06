import type { Store } from "./store";
import { readRuntime, markHibernated } from "./runtime";

// Boot reconciliation (spec P0-3). A cloud session's runtime (its claude child) died with the
// previous process, so a non-terminal cloud session reloaded from disk has no live handle and
// can't be driven (POST .../events would 404). Transition each orphaned cloud session to an honest
// terminal state and record a `session.status_terminated` event, so a reconnecting client observes
// closure (and POST .../events answers 409, not a bare 404). Bridge sessions are LEFT UNTOUCHED —
// the lease-reclaim queue owns their recovery (ADR-013/019). This complements the shutdown contract
// (ADR-019), which stops children but does not persist a terminal status.
//
// S2 #5 — hibernation-aware: when `hibernateEnabled` (MA_HIBERNATE≠0), a CLOUD session (env present,
// not codex) carrying a persisted resumable `ma:runtime.claude_session_id` is NOT terminated but
// PRESERVED as hibernated (wire status stays "idle"; the hibernated marker is ensured). The lazy
// reawaken path (routes/server.ts, the POST-events `reconcileResumable` branch) then `claude --resume`s
// it on the first post-restart inbound. A session with no resumable id, a bridge/codex/unknown-env
// session, or hibernate-off → terminate honestly (A3f — never fake continuity). A preserved session is
// NOT returned in the terminated list (nothing to clean up — it survives as idle).
//
// Returns the ids of the sessions it terminated, so the caller can do redis-mode cleanup (DEL ma:live +
// XADD a stream terminal) for a session another replica might be relaying — reconcile itself stays
// synchronous + redis-agnostic (it only touches this replica's own SQLite; single-owner, so no
// cross-replica hazard).
export function reconcileOnBoot(
  store: Store,
  opts: { now: () => string; idGen: (p: "sevt") => string; hibernateEnabled?: boolean },
): string[] {
  const terminated: string[] = [];
  // page 0 with an unbounded limit → every persisted session.
  for (const s of store.listSessions({ limit: Number.MAX_SAFE_INTEGER, page: 0 })) {
    if (s.status === "terminated") continue; // already closed — don't re-append a terminal event
    const env = store.getEnv(s.environment_id);
    const envType = (env?.config as { type?: string } | null)?.type;
    if (envType === "bridge") continue; // reclaim queue owns bridge sessions
    // S2 #5: a resumable cloud orphan is preserved as hibernated (idle) rather than terminated, so it
    // can be reawakened via `claude --resume` on the next inbound. Requires: hibernate on, a real env
    // (a missing/unknown env → terminate honestly), not codex, and a persisted claude_session_id.
    const rt = readRuntime(s);
    const resumableCloud = !!opts.hibernateEnabled && !!env && envType !== "codex" && !!rt.claude_session_id;
    if (resumableCloud) {
      // Ensure the hibernate marker without resetting an already-set hibernated_at (preserve the TTL
      // clock across restarts): a session hibernated before the crash keeps its original timestamp.
      const preserved = (!rt.hibernated || !rt.hibernated_at) ? markHibernated(s, opts.now()) : s;
      preserved.status = "idle"; // wire status stays idle for a hibernated session (a mid-turn "running" crash resets)
      store.putSession(preserved);
      continue; // preserved as hibernated (wire status stays idle) — not terminated
    }
    // cloud without a resumable id, codex, or a missing/unknown env → orphaned; close it honestly.
    s.status = "terminated";
    s.archived_at = opts.now();
    store.putSession(s);
    store.appendEvent(s.id, { id: opts.idGen("sevt"), type: "session.status_terminated", processed_at: opts.now() });
    terminated.push(s.id);
  }
  return terminated;
}
