/**
 * reconcile.mjs — boot reconciliation for codex-broker.
 *
 * Mirrors managed-agents-api/core/reconcile.ts (iterate persisted rows at boot,
 * transition each), but where MA *terminates* orphaned sessions, codex-broker
 * *resumes* them: a fresh app-server process can re-attach a prior dead
 * process's rollout by threadId (verified — context survives). For each
 * persisted thread row, resume it on the shared connection and rebuild its
 * relationship.
 *
 * Robustness rules:
 *   - SEQUENTIAL `for...of await` — resume replays notifications; parallel
 *     resumes would interleave replay across threads on the one connection.
 *     Boot latency scales linearly with thread count (accepted).
 *   - per-row try/catch — a resume that fails (rollout GC'd) or TIMES OUT (a
 *     hung accept-but-never-answer, bounded inside connection.resumeThread)
 *     is dropped honestly: deleteThread + log, never crash-loop, never block
 *     the remaining rows.
 *   - CodexConnection.resumeThread pre-registers the session BEFORE issuing
 *     thread/resume, so replayed notifications are not dropped.
 *
 * Returns { resumed: [{peerId, threadId, session}], dropped: [peerId] }.
 */
export async function reconcileOnBoot({ store, connection, makeRelationship, bus, logger }) {
  const resumed = [];
  const dropped = [];

  for (const row of store.listThreads()) {
    try {
      // path/cwd are NOT forwarded by default (threadId-only is the verified,
      // more-robust re-attach path; a stale path could fail where threadId
      // succeeds). Pass them only if a future need is established.
      const session = await connection.resumeThread(row.threadId);
      const relationship = makeRelationship
        ? makeRelationship({ session, bus, logger, peerId: row.peerId, alias: row.alias })
        : null;
      resumed.push({ peerId: row.peerId, threadId: row.threadId, session, relationship });
      logger?.info?.("resumed thread", { peerId: row.peerId, threadId: row.threadId });
    } catch (error) {
      // rollout gone / hung / rejected — drop the row so it can't wedge future
      // boots, and surface honestly rather than pretending the session lives.
      store.deleteThread(row.peerId);
      dropped.push(row.peerId);
      logger?.warn?.("resume failed; dropped thread row", {
        peerId: row.peerId,
        threadId: row.threadId,
        error: String(error)
      });
    }
  }

  return { resumed, dropped };
}
