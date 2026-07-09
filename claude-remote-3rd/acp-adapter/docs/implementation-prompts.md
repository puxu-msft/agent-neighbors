# Implementation prompts — claude-acp (paste into fresh sessions)

Ready-to-paste prompts to implement [`overview-plan.md`](overview-plan.md) stage by stage in **new** Claude Code
sessions (each session starts context-free). **One stage per session, sequential** (v1: 0 → 1 → 2 →
3 → 8; v2 later).

**How to use:** for each stage, paste **[COMMON PREAMBLE]** *then* the **[STAGE N]** block into a
fresh session at the repo root (`/home/xp/src/neighbors`). The preamble bootstraps the decisions +
rules; the stage block is the task. Copy the fenced blocks verbatim.

---

## [COMMON PREAMBLE] — paste before every stage prompt

```text
You are implementing the `claude-acp` subproject in /home/xp/src/neighbors (a SHARED, multi-session
git repo — other Claude sessions work here concurrently). Before doing anything, READ these, in order:

  1. claude-remote-3rd/acp-adapter/README.md, claude-remote-3rd/acp-adapter/docs/overview-plan.md  (the staged plan + the MVP cut)
  2. claude-remote-3rd/acp-adapter/docs/overview-spec.md                         (the spec; sections tagged [v1]/[v2])
  3. claude-remote-3rd/acp-adapter/docs/overview-design.md                       (architecture, forms, modularity, reducer)
  4. claude-remote-3rd/acp-adapter/docs/enrichment-encoding.md          (how rich info maps onto ACP + _meta; the 6-tier rule)
  5. claude-remote-3rd/acp-adapter/docs/official-adapter-analysis.md    (the stock adapter we FORK; its dropped classes + seams)
  6. claude-remote-3rd/acp-adapter/poc/RESULTS.md                        (validated PoC; note its control-plane caveat)
  7. exp/cc-internals/reports/agent-sdk-protocol.md and acp-relationship.md  (the stream-json wire + ACP mapping)
  Reference (local-only, git-ignored): refs/claude-agent-acp/src/*  (the stock adapter source you fork),
  refs/claude-code-2.1.175/ (binary extract). DO NOT vendor or commit anything from refs/.

LOCKED DECISIONS (do not relitigate):
  - v1 = "the faithful adapter": a FORKED, more-faithful ACP Claude AGENT (stdio). Governance,
    telemetry/audit, the Form-B shim, server mode, and Managed-Agents/Local-MA drivers are v2.
  - FORK the stock mapping core (runConsumer + toAcpNotifications + tools.ts). Do NOT wrap — wrapping
    cannot fix native fields (e.g. ungate cost). emitRawSDKMessages is only a Tier-0 raw passthrough.
  - Model the mapping core as a DETERMINISTIC STATEFUL REDUCER: (state, sdkMessage) -> (state', acpFrames[]).
    Pure (no I/O, replayable against captures) but with named per-session state (streamed-vs-consolidated
    dedup buffer, usage accumulator, messageIdToUuid, tool-use->result correlation). Per-type handlers are
    pure functions of (message, state) — NOT stateless maps.
  - _meta extension lives under ONE vendor root, object form: `_meta.claudeCode.{...}`. Never use the
    reserved keys traceparent/tracestate/baggage. Additive + versioned (enhanced.version).
  - Do NOT define a `Driver` interface in v1 (Local-SDK concrete only; abstraction is premature).

HARD RULES:
  - TDD: write tests/fixtures FIRST, then implement; target >=80% coverage. Golden fixtures come from
    `node exp/cc-internals/tools/proto-sniff.mjs --jsonl <prefix> -- <real-claude> <args>` captures.
  - Never break a neutral ACP client: standard ACP fields must be correct on their own; all extras go
    ONLY under `_meta.claudeCode`. A neutral client (e.g. Zed) must work with zero _meta awareness.
  - Build ONLY on public surfaces (@agentclientprotocol/sdk, @anthropic-ai/claude-agent-sdk, the public
    ACP spec, our documented protocol understanding). NEVER commit/vendor the extracted Anthropic source.
  - SHARED-REPO GIT DISCIPLINE (see /home/xp/src/neighbors/CLAUDE.md): stage ONLY your own paths with an
    explicit pathspec — `git add -- claude-remote-3rd/acp-adapter/...`. NEVER `git add -A` / `git add .` / `git commit -am`.
    Verify with `git diff --cached --name-status` before every commit. Conventional commits. refs/ is
    git-ignored (local-only) and must stay so.
  - COORDINATE: run the intercom `list`/`status` tools at start; if other sessions touch claude-remote-3rd/acp-adapter/,
    coordinate before editing shared files. Announce your stage.
  - BEFORE declaring the stage done: dispatch an independent adversarial subagent to review your work
    (correctness + the stage's exit criteria); reach consensus; fix findings. Then commit.
  - When done: per-stage conventional commit (pathspec-scoped), and update claude-remote-3rd/acp-adapter/docs if any
    behavior/_meta/decision changed.

Now do the STAGE task below.
```

---

## [STAGE 0] — scaffold & test harness

```text
STAGE 0 — scaffold the claude-acp TypeScript project + test harness. No product logic yet.

Deliverables:
  - A TS project under claude-remote-3rd/acp-adapter/ (src/, test/, package.json, tsconfig.json, bunfig.toml,
    eslint). Copy the stock adapter's tsconfig/eslint conventions (refs/claude-agent-acp) onto a Bun
    toolchain — but
    vendor NOTHING from refs/. Deps: @agentclientprotocol/sdk, @anthropic-ai/claude-agent-sdk, zod.
  - Promote claude-remote-3rd/acp-adapter/poc/acp-client.mjs into a reusable in-repo TEST ACP CLIENT (src/test or test/):
    initialize -> session/new -> session/prompt -> collect session/update + response; able to answer
    request_permission. Keep it dependency-light/transparent.
  - A FIXTURE CORPUS: capture real SDK streams with proto-sniff --jsonl, INCLUDING at least one
    TOOL-USING turn (e.g. a "read package.json" or "run echo hi" prompt) so the control plane
    (can_use_tool) is represented — the PoC never exercised it. Store fixtures under test/fixtures/
    (these are derived captures of YOUR session; keep them small; do not include secrets).
  - `bun test`, `tsc --noEmit` (type-check), `bun run lint` wired; a smoke test that boots a no-op agent and
    completes an ACP `initialize` handshake.

Exit criteria: type-check (tsc --noEmit) + lint + the handshake smoke test green; fixture corpus (incl. a tool-using
capture) committed; test ACP client usable by later stages.

Isolate any live `claude` you spawn with `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-acp-<something>`
to avoid polluting the real neighbors namespace.

Review (adversarial subagent) -> fix -> commit: `git add -- claude-remote-3rd/acp-adapter/` then
`git commit -m "feat(claude-acp): stage 0 scaffold + test harness + fixture corpus" -- claude-remote-3rd/acp-adapter/`.
```

---

## [STAGE 1] — fork the mapping core as a deterministic reducer (baseline parity)

```text
STAGE 1 — fork the stock mapping core into a deterministic stateful reducer; reach behavioral parity
with the stock adapter; advertise the _meta capability block (flags off).

Read closely: refs/claude-agent-acp/src/acp-agent.ts (runConsumer switch ~line 1020+, toAcpNotifications
~4078, streamEventToAcpNotifications), src/tools.ts (toolInfoFromToolUse), and the SDK message catalog
in exp/cc-internals/reports/agent-sdk-protocol.md.

Deliverables:
  - A working ACP AGENT (stdio) that drives @anthropic-ai/claude-agent-sdk and maps its stream to ACP,
    built by FORKING the stock mapping core (own runConsumer + toAcpNotifications + tools mapping; you do
    NOT need the other ~4000 lines). Wire stdout=ACP, everything else->stderr (as the stock index.ts does).
  - The mapping core is a DETERMINISTIC REDUCER `(state, sdkMessage) -> (state', acpFrames[])`. Make the
    per-session STATE a first-class, named, tested type: dedup buffer (streamed stream_event deltas vs the
    later consolidated assistant/user message), usage accumulator, messageIdToUuid, tool_use->tool_result
    correlation. Per-type handlers = pure functions of (message, state). No I/O in the core.
  - Advertise agentCapabilities._meta.claudeCode.enhanced = { version, usage:false, events:false, ... }
    (all enhancement flags FALSE at this stage).
  - An ADR (claude-remote-3rd/acp-adapter/docs/adr/0001-fork-mapping-core.md) recording the FORK decision (not "wrap").

Exit criteria: GOLDEN TESTS — feed the Stage-0 fixtures (incl. the tool-using one) through the reducer
and assert the ACP output matches stock BEHAVIOR: same frame sequence / types / key fields (a behavioral
oracle — NOT byte-equality; see the project's tests-behavior-not-template-text discipline). The
can_use_tool -> session/request_permission round-trip must map correctly (the stock offers
allow_once/allow_always/reject_once). Neutral-client path works.

Watch out: the reducer's dedup/correlation state is the subtle part — cover streamed+consolidated,
subagent (parent_tool_use_id != null), and tool-result-across-messages in fixtures.

Review -> fix -> commit `feat(claude-acp): stage 1 forked reducer mapping core + baseline parity`.
```

---

## [STAGE 2] — fidelity: rich usage & cost (the headline; fork-enabled)

```text
STAGE 2 — recover usage/cost fidelity that the stock adapter drops, AND ship a reference helper that
renders it (so the enrichment is provably consumed, not write-only).

Read closely: enrichment-encoding.md (the usage Tier-2 mapping + mid-stream/turn-final split),
spec.md section 4 (the _meta.claudeCode.usage shape), poc/RESULTS.md view 3 (the real field set:
total_cost_usd, input/output/cache_creation/cache_read, service_tier, inference_geo, per-model modelUsage).

Deliverables:
  - In the reducer's result/stream-usage handling: emit `usage_update._meta.claudeCode.usage` SPLIT by
    availability — mid-stream usage_update carries ONLY token counts (`final:false`); the turn-final
    usage_update / prompt response carries the full vector (`final:true`: total_cost_usd, service_tier,
    inference_geo, per-model). UNGATE cost (the stock suppresses it when lastAssistantTotalUsage===null —
    forking is what lets you fix this) and emit it. Keep the NEUTRAL native fields (used/size/cost) correct.
  - NOTE: the turn-TOTAL cache split already reaches neutral clients via the session/prompt response
    `usage` — so target the streaming breakdown + per-model + cost-ungating, NOT the turn-total split.
  - A typed REFERENCE CLIENT HELPER (src/helper/) that decodes `_meta.claudeCode.*` and a tiny demo
    (extend the test client) that RENDERS cost + cache + per-model from a live/replayed turn.
  - Flip agentCapabilities._meta.claudeCode.enhanced.usage = true.

Exit criteria: golden test asserts the usage _meta (both mid-stream and turn-final shapes); cost present
on a turn the stock would drop; the reference helper RENDERS cost/cache (proves consumption); neutral
fields unchanged; neutral client still correct.

Review -> fix -> commit `feat(claude-acp): stage 2 rich usage/cost _meta + reference helper`.
```

---

## [STAGE 3] — fidelity: events, tool kinds, structured content, data-loss (low-risk, additive)

```text
STAGE 3 — surface the low-risk dropped classes. DEFER subagent-nesting (gap 5) and rewind/fork-by-
message (gap 8) to v1.1; gap 9 (prompt_suggestion/auth_status) is unverified on the local wire — skip
unless you confirm its presence first.

Read: official-adapter-analysis.md (the re-derived dropped list with [L]/[MA]/[?] tags), enrichment-
encoding.md (Tier 3 _meta-only event vs Tier 4 dual event), spec.md section 4 (event/_meta shapes).

Deliverables (each a sub-task with its own fixture + golden test):
  - Surface dropped `system` subtypes as `_meta.claudeCode.event = {kind, data}`. For USER-relevant ones
    (notification, mirror_error, rate_limit) ALSO emit a GATED agent_message_chunk so neutral clients see
    them; everything else is _meta-only (no neutral spam — verify the gating).
  - mirror_error -> a client-visible DATA-LOSS warning (currently swallowed by the stock).
  - delete/move ToolKinds: map rm/mv/delete-style tool uses to ACP `delete`/`move` (native fix, fork-
    enabled; the stock never emits these).
  - Structured content blocks for search_result/document/web-search results instead of one-line text.
  - Flip enhanced.events = true.

Exit criteria: per-gap golden tests; data-loss surfaced; NEUTRAL client coherent and NOT spammed
(chunk-gating verified). Subagent-nesting + rewind explicitly left as v1.1 TODOs in the code/docs.

Review -> fix -> commit `feat(claude-acp): stage 3 event/tool/content fidelity (additive)`.
```

---

## [STAGE 8] — v1 close: compat, published reference helper, drift suite, packaging

```text
STAGE 8 — finalize v1 for release.

Deliverables:
  - NEUTRAL-CLIENT COMPAT: verify the agent works under a real neutral ACP client (Zed) with ZERO _meta
    awareness — standard ACP behavior intact. Document the setup.
  - PUBLISHED TYPED REFERENCE HELPER: finalize the src/helper/ package that decodes _meta.claudeCode.*
    (the concrete consumer; generic so any client can adopt it). Ship a small demo.
  - DRIFT SUITE + a runtime `claude` BUILD-VERSION DETECTOR: golden tests re-runnable against each claude
    build; the detector gates version-fragile behavior (and is needed by the v2 shim). Document the
    standing upstream-tracking tax of forking.
  - Docs: README/usage + the _meta.claudeCode SCHEMA reference; LICENSE/NOTICE for the Apache-2.0 fork.
  - Packaging: a Bun bin `claude-acp` (`bunx claude-acp` boots the stdio agent).

Exit criteria: works in Zed unchanged; reference helper renders usage/events; drift suite green on the
current build; `bunx claude-acp` runs.

Review -> fix -> commit `feat(claude-acp): stage 8 v1 release — compat, helper, drift suite, packaging`.
This closes v1.
```

---

## Post-v1 fidelity follow-ups (Stages 3.1 / 3.2)

Stage 3.1 (structured tool content via `_meta.claudeCode.content`, design A) is **shipped**.
Stage 3.2 (native ACP ContentBlocks — image parity + web-fetch `resource` + Bash fencing) is
**shipped** too; its design doc records the as-built result + where it deviated from the original plan:

> [`structured-content/as-built.md`](structured-content/as-built.md) — see the "What shipped"
> banner (PoC-grounded; the PoC is preserved + re-runnable under `../exp/stage-3.2-structured-content/`).

**v1.1 gaps:** gap-5 (subagent transparency) + gap-8 (rewind/fork-by-message, incl. in-place rewind)
are **shipped** — as-built reference [`rewind-fork/as-built.md`](rewind-fork/as-built.md). The **long-lived
per-session query refactor** (extend `query()` to session granularity + record all ids; the v2
server-mode foundation) is **shipped through Phase D** (commit `dcb2912`): the local backend runs one
long-lived `query()` + streaming consumer, Managed-Agents keeps a per-turn model behind an
`ExecutionBackend` seam, in-place rewind via quiesce+recreation, `dispose()`→teardown-all. Only
**Phase E** (FIFO prompt-queueing + `setModel`/`interrupt`/`rewindFiles` surface + checkpointing)
remains deferred. Plan-of-record [`long-lived-query/plan.md`](long-lived-query/plan.md); as-built
[`long-lived-query/phase-c-cutover.md`](long-lived-query/phase-c-cutover.md).

---

## v2 stages (later — each needs its own design pass first; do NOT start until v1 ships)

```text
v2 OVERVIEW — these form the "governance gateway / server" product, sharing the v1 engine. Before
implementing any: (a) v1 must be shipped; (b) write a focused design doc for the stage; (c) honor the
security rules — REDACTION must run before any persistent sink (fail-closed for audit); config splits
into client-overridable (model/effort) vs operator-locked (policy/budget/audit/redaction/shim), and
per-session _meta.claudeCode.options may touch ONLY the former (else a tenant escapes its own policy).

  STAGE 4 — middleware pipeline + telemetry sink (file/OTEL/HTTP, TLS/auth) + append-only/hash-chained
            audit (at-rest protection). Set + measure an explicit per-chunk overhead budget (no
            "negligible" by assertion). Version the telemetry/audit record schemas.
  STAGE 5 — governance: permission policy over request_permission (matchers, path sandbox, secret-scrub
            via updatedInput, offer the missing reject_always, auto-decide); per-session/user budget
            (cost cap -> interrupt + typed deny); redaction/DLP. Uses the Stage-1 tool-using fixtures.
            Must not deadlock the permission round-trip; preserve the `cancelled` outcome.
  STAGE 6 — Form-B shim: productize exp/cc-internals/tools/proto-sniff.mjs as a CLAUDE_CODE_EXECUTABLE
            stream-json tap (CLAUDE_ACP_SHIM=on); version-gated; fail-open passthrough on unknown frames.
  STAGE 7 — server mode (ACP-over-WebSocket). REQUIRES ITS OWN DESIGN DOC: concurrency/subprocess fan-out
            ceiling, ORPHAN-SUBPROCESS REAPING on WS disconnect (a known WSL failure — see neighbors
            exit-on-disconnect), per-tenant backpressure, resource caps, auth token validation/rotation,
            session isolation (cwd/CLAUDE_CONFIG_DIR/intercom ns).
  DRIVERS — Managed-Agents (Form C) / Local-MA: derive the `Driver` interface from a 2nd WORKING backend,
            do NOT design it up front (Local-SDK callback-permission vs MA async requires_action differ).
            See managed-agents-and-acp.md.
```

---

## Notes for the orchestrator (the human pasting these)

- One stage per fresh session; let each finish (review + commit) before starting the next.
- If a stage's adversarial review surfaces a design problem (not just a bug), pause and update the
  docs/decisions before continuing — don't push through a contradiction.
- These prompts assume a logged-in `claude` and the built stock adapter (`cd refs/claude-agent-acp &&
  npm ci && npm run build`) available locally for fixtures/compat.
