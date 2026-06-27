# Round-2 adversarial review — long-lived per-session query + id index

Verdict-bearing review of `/home/xp/.claude/plans/parsed-chasing-planet.md` against:
- stock `refs/claude-agent-acp/src/acp-agent.ts`
- `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`
- our `src/session.ts`, `src/turn.ts`, `src/reducer/{reduce,state}.ts`
- `test/{session,connection,smoke}.test.ts`
- POC `exp/gap-8-in-place-rewind/RESULTS.md`

---

## The 6 round-1 MUST-FIX items

**1. Replay correlation reads the RAW SDK message — RESOLVED.**
The plan's "Consumer correctness" section is explicit and correct: activation matches
`rawMsg.type==="user" && rawMsg.uuid===turn.promptUuid` in the consumer, before/around `reduce()`.
Verified against our reducer: `handleUser` returns `NONE` for `msg.isReplay` (reduce.ts:480-483),
so routing correlation through reduce()'s frames WOULD silently never fire — the plan names this exact
trap. The stock does the same (acp-agent.ts:1846-1875 matches on `message.uuid` against the queued
turn's `promptUuid`, off the raw message, before any reduce-equivalent). Evidence is consistent.

**2. resetTurnScratch is an explicit ALLOWLIST — RESOLVED.**
Plan C3 is now a field-level allowlist with the two opposite footguns named. Cross-checked every field
against our `SessionState` (state.ts:26-52):
- MUST reset: `accumulated` (else reduce.ts:573 `addUsage` double-counts into every later
  `PromptResponse.usage` — exactly right), `lastAssistant`, `lastAssistantTotal`, `lastAssistantModel`,
  `stopReason`. All present in our state and all per-turn. Correct.
- MUST NOT reset: `streamedBlocks`, `currentStreamMessageId` — confirmed bounded already by
  `handleAssistant` `state.streamedBlocks=[]` (reduce.ts:455) + `message_start` clear gated `if(topLevel)`
  (reduce.ts:131). The stock's own `resetTurnScratch` (acp-agent.ts:1063-1085) carries the identical
  comment and the identical exclusion (it even references #785 leaving the `stopReason` line). Correct.
- NEVER reset: `messageIdToUuid`, `toolUseCache`, `subagentParents`, `contextWindowSize`, `cwd`. All
  present and genuinely cross-turn. Correct.
The plan's line references (455, 573, 131, 480-483) all match our actual code. This is the strongest of
the six.

**3. Adversarial fake + in-process integration test — RESOLVED (with one caveat under hole #6).**
The "Test seam" section now mandates the four adversarial interleavings (echo-after-result, mid-message
echo, trailing-idle-after-next-activation, post-cancel orphan result) and explicitly calls the happy-path
fake "self-consistent, not an oracle." It also adds the in-process `connection.test.ts`-style test through
real `serve()` + `ClientSideConnection`. Verified the seam EXISTS: `connection.test.ts` already links two
`TransformStream` pipes to a `ClientSideConnection` and `serve()` (connection.test.ts:12-18, 37-61); its
current comment literally says "prompt() drives the live SDK query() ... not in-process here" (line 60) —
so the plan is correctly identifying the gap it must close (driving `prompt()` with an injected fake
`query`). RESOLVED.

**4. C1 recreation at the NEXT prompt's START — RESOLVED as specified, but see holes A/B for the load-bearing assumption.**
Plan C1 + D2 specify it cleanly: `resumeSession`+rewind arms a one-shot `session.resumeAt`; the next
`prompt()` at its very start (nothing in flight, by R4) tears down + recreates with `{resume, resumeSessionAt}`,
clears `resumeAt`, then pushes. This matches our CURRENT armed-flag substrate exactly (session.ts:50
`resumeAt`, 232-234 read-and-clear, 242 `resumeSessionAt: resumeAt`) and the shipped test
(session.test.ts:161-179). The MECHANISM is resolved; whether the teardown is truly clean depends on the
consumer-lifecycle question in holes A and B below — which the plan asserts but does not fully prove.

**5. Smoke-test claim corrected — RESOLVED.**
Plan Verification now says "smoke.test.ts only does initialize+newSession (it never prompts) — it is NOT
end-to-end coverage." Verified: smoke.test.ts has exactly three cases (initialize handshake, no-stdout-
pollution, creates a session) and never calls `prompt` (smoke.test.ts:33-48). The correction is accurate.

**6. Every stream-ending path settles/REJECTS; dispose()→teardown-all REQUIRED — RESOLVED.**
The plan now lists done/abort/catch each draining all in-flight+queued turns, the `processDied` heuristic
(acp-agent.ts:2108-2114) deciding evict-vs-husk, deferreds REJECT (not hang) on death, and `dispose()`→
teardown-all as REQUIRED (not optional) for the multi-connection v2 goal. The stock implements all of this
(failAllTurns 1167-1183; done-path settle+reject+closeQueryStream 1223-1254; catch 2102-2135; dispose
2263-2265). The plan's "REQUIRED not optional" framing for dispose is justified: stock's stdio `index.ts`
uses `process.exit`, which the plan correctly flags as wrong for a multi-connection server. RESOLVED.

---

## Remaining / newly-surfaced holes

### A. (DEEPEST) Recreation-at-prompt-start: does `resume` re-stream prior turns to the consumer? — LARGELY RESOLVED by evidence the plan does not cite; one residual gap.

The plan asserts recreation is "a clean between-turns recreation" but does NOT answer the duplicate-
notification-storm question the round-1 reviewer raised. The evidence resolves it in the plan's favour, but
the plan should state it rather than leaving it implicit:

- **`resumeSessionAt` truncates (not a read-window):** proven empirically in `exp/gap-8-in-place-rewind/
  RESULTS.md` (T3 resumed at T1's assistant uuid knew BANANA but not ELEPHANT). sdk.d.ts:1722-1727
  confirms it keys on `SDKAssistantMessage.uuid` and is used WITH `resume`. So the new query starts the
  model's context at the truncation point — good.
- **Does `query({resume})` RE-STREAM the prior (kept) turns as live SDK messages → a notification flood?**
  Two independent pieces of evidence say NO:
  1. Our CURRENT model already calls `sdk.query({resume: session.sdkSessionId})` on EVERY non-first prompt
     (session.ts:235-250, 241) and `driveTurn` (turn.ts:32-52) folds every yielded message into frames —
     yet there is no history-flood in production or tests. If resume re-streamed kept turns as live
     `assistant`/`user` SDK messages, the current adapter would already double-emit all prior turns on the
     2nd prompt. It does not.
  2. The POC drove the RAW SDK `query()` for three resumed turns and logged exactly one answer per turn
     (`RESULTS.md` lines 39-42) — no replayed prior-turn output.
  sdk.d.ts:1713-1715 ("Loads the conversation history from the specified session") describes loading into
  the model's context, not re-emitting it on the message stream. `--replay-user-messages` (acp-agent.ts:
  3117-3119) only echoes messages PUSHED to the input Pushable, not resumed history — which is why the
  consumer can safely correlate on `promptUuid`.

  **Residual gap (genuine, low-risk):** all of the above evidence is the CURRENT per-prompt model or the
  raw-query POC. NEITHER exercised the NEW shape: a single long-lived consumer draining a streaming
  `Pushable` across a teardown+recreate, where the recreated query is `{resume, resumeSessionAt}` AND the
  `--replay-user-messages` flag is on. The flag means the recreated query WILL echo each newly-pushed
  prompt — that is expected and the correlation handles it. What is unproven is that the recreated query
  does not additionally replay the kept user messages from before the truncation point as `isReplay` user
  messages. If it did, the reducer drops them (`isReplay`→NONE, reduce.ts:480-483) so there is no FRAME
  flood, but the consumer's correlation loop would see `user` messages whose `promptUuid` matches no
  queued turn — which the stock already tolerates (acp-agent.ts:1871-1874 "Unrelated replay ... break").
  So even the worst case is benign. **This is not a blocker, but the plan should add one sentence stating
  the conclusion ("resume loads history into model context; it does not re-emit kept turns as live frames —
  confirmed by the current per-prompt model and the gap-8 POC; replayed user echoes that match no turn are
  dropped") so an implementer does not re-derive it or, worse, assume a flood and add a wrong suppression.**

### B. The "between turns" consumer model — UNDERSPECIFIED; the plan's "nothing in flight" claim needs one guard the plan does not name.

The plan leans entirely on "R4 serialization ⇒ nothing in flight when the next prompt starts." But R4
(`busy`) in our current code is a per-OP reject (session.ts:118-125), and the plan's D3 migrates `busy`
from "loop in flight" to "a turn's deferred unsettled." The consumer, however, is LONG-LIVED and keeps
draining AFTER a turn's deferred settles (the plan itself says "settle at result ... keep draining,
absorbing the later idle"). So between turns there is a real window where:
- the active turn's deferred is already settled (so `busy` is clear, so a `resumeSession` is ALLOWED to arm
  `resumeAt`, and the next `prompt()` is allowed to start), BUT
- the consumer is still draining the previous turn's TAIL (trailing idle, background task-notification
  results, prompt_suggestion which sdk.d.ts:1692-1694 says arrives AFTER `result`).

If the next `prompt()` fires in that window and `resumeAt` is armed, it will `closeQueryStream` the query
the consumer is mid-`query.next()` on. Tearing the stream down under a live `query.next()` is exactly the
"settle/reject every unsettled deferred + swallow the abandoned next()" dance the stock does for cancel
(acp-agent.ts:1206-1219) — but the plan's C1 describes teardown as if the consumer were quiescent ("no
in-flight turn to reject"). **No in-flight TURN is not the same as no in-flight CONSUMER.** The plan must
specify: recreation at prompt-start must (a) signal the old consumer to stop (the `cancelController`/abort
wake, not just `closeQueryStream`), (b) await or abandon-and-swallow the old consumer's in-flight
`query.next()` so its later rejection can't surface unhandled, and (c) only then create the new query +
consumer. This is a NEW correctness obligation that R4-serialization alone does not discharge, because R4
gates TURNS, not the background-drain tail. **STILL-OPEN as written; resolvable by one explicit
"quiesce-old-consumer-before-recreate" step in C1.**

### C. `resolveRewindUuid` "thin ReadonlyMap view" — MISLEADING as stated; minor but real.

`resolveRewindUuid` takes `ReadonlyMap<string, string>` (rewind.ts:12-17). The new index is
`MessageIndex.byAcpId: Map<string, MessageIndexEntry>` (plan C4) — value type `MessageIndexEntry`, not
`string`. A `ReadonlyMap<string,string>` is NOT structurally assignable from a `Map<string,
MessageIndexEntry>` (the value types differ), so there is no zero-cost "view": you must either (a) build a
projected `Map<string,string>` on each rewind call (O(n), but rewind is rare so fine), or (b) maintain a
parallel `Map<string,string>` incrementally alongside the index, or (c) change `resolveRewindUuid`'s
signature to accept the richer map and read `.uuid`. The plan's phrase "thin ReadonlyMap view ... so its
unit test survives" implies a free cast that does not type-check. **NEW-ISSUE (minor): the plan should say
which of (a)/(b)/(c) it intends. (a) is simplest and keeps the unit test (session.test.ts:88-94) literally
unchanged; (c) is cleanest but edits the test. Not a blocker, but "view" is the wrong word and will mislead
the implementer into a non-compiling cast.**

### D. Phasing A/B honesty — B as written is busywork; stronger phasing recommended.

The plan keeps A (index alongside the old model) + B (`Pushable`+`createSessionQuery`+consumer skeleton,
UNUSED) + C (big-bang cutover + rewrite all tests). The round-1 critique stands: an UNUSED consumer
skeleton in B reduces zero risk, because the consumer's hard code (the races, settle-at-result, husk/
process-death reaping) is never EXERCISED until C wires it in. The de-risking value of B is realized only
if B BUILDS AND TESTS the consumer in isolation against the programmable fake — i.e. move the entire
"Test seam" contract-test suite (turn-correlation, the four adversarial interleavings, cancel, husk,
process-death, usage-non-accretion) into B, so that by the time C flips `prompt`/`cancel` over, the
consumer is already green and C is reduced to the switch + the in-process integration test + the R4/test
rewrites. **Recommendation (not a blocker): redefine B as "build the consumer AND its full fake-query
contract suite, consumer reachable only from tests"; then C is just the cutover.** This is the stronger
phasing the round-1 reviewer asked for and the plan still hasn't adopted.

### E. Does the reducer emit settle only at result? — VERIFIED YES; no early-settle risk.

`handleResult` (reduce.ts:572-587) is the ONLY producer of `ReduceResult.settle` in the entire reducer
(grep across `src/reducer/*.ts` returns exactly one assignment, reduce.ts:586). Cancel/abort do NOT flow
through reduce() — they are handled by the driver/consumer (current `cancel` just aborts the controller,
session.ts:267-269; the consumer settles "cancelled" out-of-band). So the plan's "settle ⇒ resolve the
turn at result" is safe: there is no non-result path through the reducer that emits settle and could
resolve a turn early. **CONFIRMED — no change needed.** (One forward note: the plan's consumer must NOT
treat the reducer's settle as the cancelled-turn settle; cancelled turns settle via the idle/abort path,
not via a reducer settle — the stock keeps these strictly separate, acp-agent.ts:1352-1368 + 1702-1704.
The plan's Consumer-correctness section already says this; just flagging it stays true under the rewrite.)

### F. canUseTool built once per session — VERIFIED SAFE.

`createCanUseTool` (turn.ts:73-97) closes over only `connection`, `sessionId`, `cwd` — all session-
invariant in a long-lived session. Every per-invocation input (`toolName`, `input`, `options.toolUseID`,
`options.signal`, `options.suggestions`) arrives as a CALL ARGUMENT, not closure state (turn.ts:82-96).
The permission round-trip is stateless per call: it builds a request, awaits `connection.requestPermission`,
maps the outcome. There is no per-turn mutable state in the permission path that sharing across turns would
corrupt. Building it once per session is correct. **CONFIRMED — no change needed.** (Caveat for the
implementer: the current `createCanUseTool` does NOT thread `options.signal` into `requestPermission` —
turn.ts:91-93 ignores it — whereas the stock DOES wire the signal so a cancelled turn dismisses an open
permission dialog (acp-agent.ts:641-644, 671-678). That is a pre-existing gap, not introduced by this
plan, but a long-lived session makes a stuck permission dialog outlive its turn more visibly. Worth a note
in the plan as a known limitation or a small add.)

### G. New contradictions introduced by the round-1 edits.

- **G1 (real, see B):** "Phasing" (B = unused skeleton) contradicts "Test seam" + "Verification," which
  put the entire load-bearing contract suite against the consumer. If B's skeleton is unused, those tests
  cannot run until C — so either B is not really unused (it's test-reachable) or the suite slips to C. The
  plan should reconcile: make the contract suite part of B (per hole D).
- **G2 (minor):** The plan says C1 teardown has "no in-flight turn to reject" while the Consumer-
  correctness section says the consumer "keeps draining" after settle. These are consistent on TURNS but
  the plan never reconciles them on the CONSUMER (hole B). Reconcile by naming the quiesce step.
- **G3 (terminology, see C):** "thin ReadonlyMap view" contradicts the actual `Map<string,
  MessageIndexEntry>` value type. Pick a concrete projection strategy.
- No other contradiction found. The six fixes are otherwise mutually consistent and consistent with our
  actual code (every line reference in the plan checks out against the files).

---

## Verdict

**NOT-YET — two items must be closed before consensus, both small and well-scoped:**

1. **MUST-FIX (hole B / G2): Specify the "quiesce the long-lived consumer before recreate" step in C1.**
   R4-serializes TURNS, but the consumer drains the previous turn's background tail AFTER its deferred
   settles, so "nothing in flight" is false at the consumer level. The recreation must explicitly stop +
   abandon-and-swallow the old consumer's in-flight `query.next()` (the abort/cancelController wake the
   stock uses, not bare `closeQueryStream`) before building the new query. As written, the plan can leave
   an orphaned `query.next()` rejection and/or a consumer racing a torn-down stream.

2. **SHOULD-FIX before implementing (hole A): Add one sentence stating the resume-does-not-re-emit-kept-
   turns conclusion** (evidence: current per-prompt model already resumes every turn without a flood;
   gap-8 POC; reducer drops `isReplay`). Cheap, prevents an implementer from either re-deriving it or
   adding a wrong suppression for a flood that does not occur.

**Recommended (not blocking):**
- Hole D/G1: redefine Phase B as "build the consumer + its full fake-query contract suite (test-reachable),"
  so C is just the cutover. This is the de-risking the round-1 reviewer asked for.
- Hole C/G3: replace "thin ReadonlyMap view" with a concrete projection choice (O(n) projected
  `Map<string,string>` at rewind time keeps the existing unit test unchanged).
- Hole F caveat: note the pre-existing `options.signal`-not-threaded-into-requestPermission gap, since a
  long-lived session makes a stranded permission dialog more visible.

**Human decisions to confirm:**
- D (phasing): accept the stronger B (consumer + contract suite in B) or keep the decorative B?
- C (rewind-uuid view): projected map (test unchanged) vs. signature change (cleaner, test edited)?
- Accept the residual A gap (resume-replay behavior under the NEW long-lived+`resumeSessionAt`+replay-flag
  shape is inferred, not directly POC'd) as low-risk, or require a 10-line POC driving the recreation path
  through the fake before C?

Items 1-6 are otherwise genuinely RESOLVED, and the plan's code-level claims (every reduce.ts /
state.ts / acp-agent.ts line reference) verify against the actual sources.
