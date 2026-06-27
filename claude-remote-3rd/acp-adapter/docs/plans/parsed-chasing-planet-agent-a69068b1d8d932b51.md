# Round-3 Consensus Review — gap-8 rewind/fork-by-message

## Verification against sources (all confirmed)

- **F (user_message_chunk):** `src/reducer/reduce.ts handleUser` (479+) returns `NONE` for string/array
  user content — only emits `tool_call_update` for tool_result blocks. Verified our reducer NEVER emits
  `user_message_chunk` (sole repo hit is `test/golden.ts:84`, which is the `project()` switch arm, not an
  assertion). Stock `refs/claude-agent-acp/src/acp-agent.ts:4104/4133/4142` emits `user_message_chunk` for
  `role!=="assistant"` history via `toAcpNotifications`, folded by `replaySessionHistory` (2411/2434).
  Divergence is real and correctly characterized.
- **G (lazy path has no upToMessageId):** `grep upToMessageId` in `sdk.d.ts` → 3 hits, ALL in
  `ForkSessionOptions` (the standalone `forkSession()` fn, 638/645). The `Options` interface has
  `forkSession?:boolean` (1412), `sessionId?` (1719), `resume?`, `resumeSessionAt?` (1727) — but NO
  `upToMessageId`. Claim is correct: standalone `forkSession({upToMessageId})` is the ONLY by-message lever.
- **Golden-break risk:** live `.sdk.jsonl` fixtures contain 1–4 `"type":"user"` msgs each; ZERO `.acp.json`
  goldens contain `user_message_chunk`; goldens assert exact `toEqual`. So a global `handleUser` change
  WOULD break them → replay-scoping is genuinely *necessary*, not cosmetic. Plan says exactly this.
- **resumeSessionAt:** doc text (1727) confirms "only resume messages up to and including" — truncation/branch
  semantics undocumented, matching R3's gating.
