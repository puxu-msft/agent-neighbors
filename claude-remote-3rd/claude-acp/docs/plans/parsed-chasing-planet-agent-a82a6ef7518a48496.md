# Round-3 consensus review — parsed-chasing-planet.md

Verdict: **NOT-YET** — one remaining MUST-FIX in the C1 quiesce primitive (item A). Items B, C, D, E are RESOLVED. The gap is small and local but is a real correctness blocker as written.

## A. Quiesce fix — STILL-OPEN (the crux)

The plan's C1 step (1) says: "abort `cancelController` to wake it off a mid-`query.next()` AND `await session.consumer` to confirm exit." Against the stock's actual model this **does not terminate the consumer**, so `await session.consumer` would HANG.

Stock evidence (acp-agent.ts:1206-1219), the abort branch of `runConsumer`'s `while(true)`:
```js
if (raced === "abort") {
  void nextMessage.catch(() => {});
  settleActive({ stopReason: "cancelled" });
  if (!this.sessions[params.sessionId]) {   // EXIT only if session removed from registry
    return;
  }
  cancelController = new AbortController();   // otherwise RE-ARM
  session.cancelController = cancelController;
  continue;                                  // and KEEP LOOPING (back to query.next())
}
```
The loop comment at line 2100 is explicit: "`while (true)` only exits via the `done` return above or the catch below." Aborting `cancelController` only WAKES the consumer; it then settles the active turn and loops again. The single teardown exit predicate is `!this.sessions[sessionId]`. That is exactly why the stock's own `teardownSession` (2235-2259) does BOTH `session.cancelController?.abort()` (2252) AND `delete this.sessions[sessionId]` (2259) — abort alone is insufficient; the registry-removal is what flips the predicate so the woken consumer returns.

Consequence for the plan: in C1's in-place-rewind path we are NOT tearing the session down — we want to recreate the query and keep the same session live. So we must NOT `delete` the session from the registry to force the exit (that would also make the husk-guard reject the very prompt driving the rewind). With the stock's predicate unchanged, `cancelController.abort()` → consumer settles + re-arms + loops → `await session.consumer` never resolves → **deadlock**.

This is the recurring failure mode the prior rounds flagged ("no in-flight TURN ≠ no in-flight CONSUMER") resurfacing one level deeper: the plan correctly diagnosed that the consumer keeps draining the background tail, but the proposed quiesce primitive (abort + await) does not actually make a non-torn-down consumer RETURN.

Required fix (design-level, must be in the plan before implement): introduce an explicit teardown/quiesce flag the consumer's abort branch checks, in ADDITION to (or instead of) the registry predicate. Concretely, one of:
- a `session.tearingDown`/`session.quiescing` boolean: set it true, `cancelController.abort()`, and in the abort branch `if (session.quiescing || !this.sessions[id]) return;` — then `await session.consumer` resolves; then clear the flag, `closeQueryStream`, recreate. This keeps the session in the registry (husk-guard stays happy for the in-flight rewind prompt) while still terminating the old consumer.
- or have the rewind path call a dedicated quiesce that ends the input stream / closes the query so `query.next()` returns `done`, taking the loop's `done` exit (1223-1254) — but that path runs `closeQueryStream` + `return` and marks `queryClosed`, which the plan then must clear/recreate around; messier and risks the husk-guard. The flag is cleaner.

The plan's prose ("abort `cancelController` ... to confirm exit") asserts the abort terminates the consumer; that is the misleading claim. Wording it as "abort + await" without the teardown-flag predicate is an implement-blocker because an implementer following it literally builds a hang. The SDK background-tail fact it cites (sdk.d.ts:1685-1697: `prompt_suggestion` arrives after `result`, "Consumers must keep iterating the stream after `result`") is correct and actually REINFORCES why abort-alone-loops is wrong — the consumer is mid-drain and will re-arm.

(Note: the plan's line ref "sdk.d.ts:1692" lands inside the prompt-suggestion delivery-semantics block at 1685-1697 — accurate enough; the cited fact is real.)

## B. Internal contradiction (C1 quiesce vs "every stream-ending path rejects deferreds" vs teardown) — RESOLVED

No contradiction. When C1 quiesces+recreates, the in-flight rewind `prompt()` has NOT yet stamped/pushed/enqueued its Turn — the plan's step ordering is (1) quiesce, (2) closeQueryStream, (3) recreate, (4) clear resumeAt, **(5) stamp+push+ensureConsumer**. So at quiesce time there is no Turn for the rewind prompt in `turnQueue`/`activeTurn`; the "settle/reject all unsettled deferreds" sweep on the OLD consumer's exit only touches the prior turns (already settled at their `result`) — it cannot reject the rewind prompt's deferred because that deferred doesn't exist yet. Ordering makes it safe, exactly as the review's hint suspected. This holds REGARDLESS of which quiesce primitive fixes item A, since both candidate fixes terminate the old consumer before step (5). Caveat: the husk-guard at `prompt`'s entry must run AFTER (not before) the recreation, or be tolerant of the transient closed state — but since recreation happens inside the same `prompt()` before the guard matters for enqueue, and the session is never removed from the registry under the flag-based fix, this is consistent.

## C. Phasing coherence (B test-reachable before cutover) — RESOLVED

Genuinely test-reachable, no hidden big-bang dependency. `driveTurn` (turn.ts:32-52) is already a pure `messages: AsyncIterable → reduce→frames→events→settle` loop with zero coupling to `prompt`/session lifecycle; its per-message core extracts cleanly into `applyReduceResult(connection, sessionId, state, msg)`. A standalone `runConsumer` fed the programmable `fakeLongLivedQuery()` + a `SessionState` + a turn-queue can be unit-tested in full isolation (correlation, races, cancel, teardown, usage-non-accretion) without being wired into `prompt`. The "unused skeleton de-risks nothing → build the FULL consumer + complete contract suite in B, cutover is just the switch in C" framing is sound and matches what the code allows.

## D. Scope-honesty + D1-D6 consistency — RESOLVED

Consistent with the body. Spot-checks: D2 (in-place rewind = recreation; `forkSession({upToMessageId})` branches — confirmed sdk.d.ts:1718-1724 + current forkSession usage at session.ts:318); D3 (R4 `busy` migrates from "loop in flight" to "deferred unsettled"; shipped R4 test rewritten — current `busy` mechanism at session.ts:118-125,263 is exactly what's being replaced); D6 (lazy query on first prompt preserves R1 `sessionId`-only-on-first — matches session.ts:229,239-242). The scope-honesty section's central honest claim (immediate payoff is the FOUNDATION, not user-visible capability; id-index + in-place rewind are back-portable; control methods deferred) is accurate and not overstated. C3's reset/no-reset/never-reset allowlist is EXHAUSTIVE and correct against the real `SessionState` (state.ts:26-52, all 12 fields classified); the `accumulated` accretion hazard is real (reduce.ts:573 `state.accumulated = addUsage(...)`, settle at result reduce.ts:586). C4's incremental `assistantUuid: Map` projection preserving `resolveRewindUuid`'s signature is consistent with current usage (session.ts:143,148).

## E. Asserted-as-fact but unproven — RESOLVED (honestly flagged)

The plan IS honest about the one genuinely-unverified combination. C1 explicitly states: "The EXACT new shape (long-lived consumer + `{resume,resumeSessionAt}` + replay flag) is not yet POC'd — verify at implementation," and the scope/verification sections reiterate it. The supporting evidence for "resume doesn't re-stream prior turns as notifications" (current model resumes every non-first prompt with no flood; gap-8 POC drove 3 resumed turns) is real and load-bearing for the no-storm claim, while the plan stops short of asserting the un-POC'd combination as proven. This is the correct calibration — the recurring "self-consistent-not-oracle" failure mode is avoided here.

## No new blockers

Swept for additional issues (process-death reaping classification acp-agent.ts:2108-2114, husk-guard on every entry, `cancelController` vs `abortController` distinction at 1185-1188/2211-2215, settle-at-result-not-idle, raw-message correlation bypassing the replay-dropping reducer at reduce.ts:479-483): all correctly described and grounded in the stock. No invented nitpicks.

## Final verdict

**NOT-YET — remaining MUST-FIX:** C1's quiesce primitive. Replace "abort `cancelController` + `await session.consumer` to confirm exit" with an explicit teardown/quiesce FLAG the consumer's abort branch checks (e.g. `if (session.quiescing || !this.sessions[id]) return;`). As written, aborting `cancelController` on a session that stays in the registry only WAKES + RE-ARMS the consumer (stock acp-agent.ts:1206-1219; loop exits only via `done` or `!this.sessions[id]`), so `await session.consumer` deadlocks. Everything else (B, C, D, E, the C3 allowlist, C4 projection, phasing, scope-honesty) is RESOLVED and implementable. Once C1 names the flag-based quiesce, this reaches consensus.
