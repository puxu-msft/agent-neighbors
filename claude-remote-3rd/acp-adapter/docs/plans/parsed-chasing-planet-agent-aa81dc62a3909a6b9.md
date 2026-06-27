# Second-round adversarial review — gap-8 rewind/fork-by-message

Verdict: NOT YET consensus. One MUST-FIX (user_message_chunk replay gap), two SHOULD-FIX, plus
the eager-forkSession-vs-stock divergence needs an explicit decision. Prior MUST-FIX items 1-4 + R1
are RESOLVED against sources.

## Prior findings
1. resumeSessionAt rewind-in-place — RESOLVED (fork-to-new core, R3 gated).
2. load-replay not a free oracle — RESOLVED in framing, but NEW capture-harness/login gap (#3 below).
3. bidirectional busy flag — RESOLVED (R4).
4. rewindFiles needs user-uuid — RESOLVED (R6, Phase 4).
R1 identity unification — RESOLVED (stock acp-agent.ts:3198-3201 does exactly this).

## Holes
A. Fork round-trip — OK. forkSession()→{sessionId} resumable (sdk.d.ts:654). Plan stores it as new
   Session.sdkSessionId so next prompt resumes. Sound.
B. Source persistence — OK. persistSession defaults true (sdk.d.ts:1498); our query never sets false.
C. dir — OK-ish. dir=project dir (cwd-keyed); optional→omit searches all. Stock omits it. LOW.
D. uuid space — RESOLVED. map value=SDKAssistantMessage.uuid (reduce.ts:418); == on-disk
   SessionMessage.uuid (stock backfills same map from on-disk, acp-agent.ts:2420-2423).
E. ENHANCED_VERSION — OK per adopted policy (request-side _meta is additive _meta change). LOW.
F. **MUST-FIX**: our reducer NEVER emits user_message_chunk; stock toAcpNotifications does
   (acp-agent.ts:4104). On load-replay all USER turns vanish → real parity divergence, not flagged.
   Settle-discard itself is fine (LoadSessionResponse carries none).
   **SHOULD-FIX**: load-replay golden needs NEW capture code + live login (capture.ts only drives
   prompt) → gated/manual, not CI. Plan implies it's capturable.
G. **SHOULD-FIX**: eager standalone forkSession() DIVERGES from stock (forkSession:true+resume on a
   query). Both plausibly work but plan's path is unproven-by-reference; smoke-verify or adopt stock
   path. supersedes (sdk.d.ts:2658) refusal-fallback can leave stale uuids in map — note.
