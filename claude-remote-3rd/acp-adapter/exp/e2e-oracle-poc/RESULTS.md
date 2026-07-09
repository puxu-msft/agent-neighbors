# e2e-oracle-poc — fake-claude-query oracle feasibility (2026-07-09)

**Question:** can a deterministic fake stand in for the LOCAL Agent-SDK `query()` claude
subprocess, so the primary path — spawn `src/index.ts` over real ACP stdio + default Local-SDK
backend + a full turn — runs end-to-end **for free** (closing coverage gap G1 without billing)?

**Answer: YES.** `fake-claude-query.mjs` (interactive: answers the SDK's `control_request{subtype:
initialize}` with a matching `request_id`, emits `system:init`, then on the user prompt emits
`assistant` + `result{end_turn}`) driven through the real `index.ts` via the `CLAUDE_CODE_EXECUTABLE`
escape hatch (`src/driver/local-sdk.ts`) resolved a full turn to `end_turn` with a streamed
`agent_message_chunk`, deterministic text, and zero stdout pollution. See `drive.mjs`; result was
`ORACLE-POC-OK`.

**Key protocol facts (from `test/fixtures/simple-turn.wire.{in,out}.jsonl`):**
- The SDK BLOCKS in `initializationResult()` until it receives `control_response` whose `request_id`
  matches the init `control_request` it sent — so the fake must be **interactive** (read the dynamic
  id, echo it), not a blind replay of `wire.out.jsonl` (whose recorded id would never match).
- Minimal init response `{subtype:"success", request_id, response:{commands:[], models:[]}}` suffices.

**Outcome:** promoted to `test/support/fake-claude-query.mjs` (the reusable oracle) + used as the free
deterministic stages of the staged Gate A (`test/smoke.test.ts` grown into a tiered E2E). This PoC dir
is the preserved experiment/conclusion; the shipped oracle lives in `test/support/`.
