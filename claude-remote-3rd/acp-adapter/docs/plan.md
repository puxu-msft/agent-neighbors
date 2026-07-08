# Multi-stage implementation plan — enhanced ACP agent (v1) → server/governance (v2)

Drives [`spec.md`](spec.md). TDD throughout (tests/fixtures first; ≥80% coverage), conventional
commits, **per-stage commit** (pathspec-scoped — shared repo). Golden fixtures from real captures
(`proto-sniff --jsonl`).

## MVP cut (decided)

**v1 = "the faithful adapter."** One crisp, low-risk, PoC-validated product: a **forked**, strictly
more-faithful ACP Claude agent (stdio) with rich usage/cost + low-risk fidelity gaps, a **reference
client helper** that *renders* the `_meta` (so the enrichment is provably consumed, not write-only),
neutral-client (Zed) graceful degradation, and packaging. **Stages 0–3 + 8.**

**v2 = "the governance gateway / server"** — a *different* product sharing the engine: middleware
telemetry/audit, governance (policy/budget/redaction), the Form-B shim, server mode (ACP-over-WS,
multi-tenant), and the Managed-Agents/Local-MA drivers. **Stages 4–7**, shipped deliberately, each
with its own design pass. Deferred because each carries production-incident risk (multi-tenancy,
orphan subprocesses, plaintext-secret audit) and none is needed for the fidelity value prop.

Decisions baked in: **fork** the mapping core (wrap cannot ungate cost); `_meta` consumer = generic +
a shipped reference helper; Driver interface **deferred until a 2nd backend is actually built** (v1 is
Local-SDK concrete only — no premature abstraction); **runtime = Bun** — v1 ships as a `bunx` package
that runs the TypeScript `bin` directly (no build step), tested with `bun test`.

Legend: **D**=deliverable · **A**=approach · **X**=exit criteria · **R**=risk/gate.

---

# v1 — the faithful adapter

## Stage 0 — scaffold & harness  *(foundation)*
- **D**: TS project under `claude-remote-3rd/acp-adapter/` (`src/`, `test/`, bunfig.toml, lint, `bun test`), deps
  (`@agentclientprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `zod`); promote `poc/acp-client.mjs`
  into a reusable **test ACP client**; a **`proto-sniff --jsonl` fixture corpus** (incl. a
  **tool-using** capture — see Stage 1 R); CI-style `bun test`.
- **A**: copy the stock adapter's tsconfig/eslint conventions onto a Bun toolchain (`bun test`); vendor nothing.
- **X**: `tsc --noEmit` clean + a smoke test (spawn a no-op agent on Bun, ACP `initialize` handshake) green.
- **R**: none. Pure setup.

## Stage 1 — fork the mapping core (decided) + baseline parity
- **D**: a working ACP **agent** (stdio) that equals stock *behavior*, built by **forking** the stock
  mapping core (`runConsumer` + `toAcpNotifications` + `tools.ts` — the only part we own; the rest of
  the 4633-line adapter is not needed). Plus the `_meta`-root capability block (enhanced flags
  `false` initially). An ADR records **fork** (not "recommend wrap").
- **A**: model the core as a **deterministic reducer** `(state, sdkMessage) → (state', acpFrames[])`
  — pure (no I/O, replayable) but with **named per-session state** (streamed-vs-consolidated dedup
  buffer, usage accumulator, `messageIdToUuid`, tool-use→result correlation). Per-type handlers are
  pure functions of `(message, state)`, not stateless maps. **Capture a tool-using turn** (e.g. a
  `Read`/`Bash` prompt) so the control-plane (`can_use_tool`→`request_permission`) is in the corpus —
  the PoC never exercised it.
- **X**: golden test — recorded SDK streams (incl. the tool-using one) reproduce stock-equivalent ACP
  **frame sequence/types/key-fields** (behavioral oracle, not bytes); permission round-trip mapped.
- **R**: the reducer's dedup/correlation state is the subtle part — fixtures must cover streamed +
  consolidated + subagent + tool-result-across-messages.

## Stage 2 — fidelity: rich usage & cost  *(headline; fork-enabled)*
- **D**: gaps **1,3** (+ the streaming slice of 2) — **ungate + incrementalize cost** (only possible
  now that we fork), per-model `modelUsage`, and the *streaming* cache breakdown, via the `_meta`
  usage schema (mid-stream tokens vs turn-final vector — see [`enrichment-encoding.md`]). Keep neutral
  `used`/`size`/`cost` correct. **A reference helper renders it.**
- **A**: consume `result`/stream usage (PoC view 3 fields); emit per spec §4. Note: the *turn-total*
  cache split already reaches neutral clients via the prompt response — so target the streaming +
  per-model + cost-ungating, not the turn-total split.
- **X**: golden test asserts the usage `_meta`; cost present on turns the stock would drop;
  **the reference client renders cost/cache** (proves not write-only); neutral fields unchanged.
- **R**: low — fields PoC-confirmed; the value is real only if a consumer renders it (hence the helper).

## Stage 3 — fidelity: events, tools, data-loss  *(low-risk, additive)*
- **D**: gaps **4,6,7,10,11** — surface dropped `system` subtypes (`_meta` event + a *gated* chunk
  for user-relevant: `notification`/`mirror_error`/`rate_limit`), `delete`/`move` ToolKinds (native
  fix, fork-enabled), structured content blocks, `mirror_error` data-loss warning. **Defer** gap 5
  (subagent nesting) and gap 8 (rewind/fork-by-message) to **v1.1** (the fiddly ones); gap 9 is `[?]`
  (verify local-wire presence first).
- **A**: extend the reducer's per-type handlers; one sub-task + fixtures per gap.
- **X**: per-gap golden tests; data-loss surfaced; neutral client still coherent (no spam — chunk
  gating verified).
- **R**: content-block structuring is the fiddly part — fixture-driven.

## Stage 8 (v1 close) — compat, reference helper, release
- **D**: neutral-client compat (drive under **Zed**, zero `_meta` awareness); a **published typed
  reference client helper** that decodes `_meta` (the concrete consumer, generic per the decision);
  drift test suite (golden vs each `claude` build) + a **runtime build-version detector**; docs
  (README/usage/`_meta` schema) ; packaging (Bun bin `claude-acp`, run via `bunx`); license/NOTICE (fork of
  Apache-2.0).
- **A**: CI; the helper is a v1 deliverable, not an afterthought.
- **X**: works in Zed unchanged; the reference helper renders usage/events; drift suite green;
  `bunx claude-acp` runs.
- **R**: upstream/protocol drift is a **standing tax** of forking — the drift suite + version detector
  are the guard; budget ongoing re-verification.

---

# v2 — governance gateway / server  *(deferred; each needs its own design pass)*

> Shares the v1 engine but is a distinct operator product. **Do not start until v1 ships.** Security
> note: **redaction must land with/before any persistent sink** (audit/telemetry) — never a stage of
> plaintext-secret audit. Config must split **client-overridable** (model/effort) vs
> **operator-locked** (policy/budget/audit/redaction/shim); per-session `_meta` overrides only the
> former (else a tenant escapes its own policy).

## Stage 4 — middleware pipeline + telemetry/audit
- **D**: ordered pluggable middleware over every frame + control callback; telemetry sink
  (file/OTEL/HTTP, TLS/auth) + append-only/hash-chained audit (at-rest protection), gap 12.
- **A/X/R**: generalize `proto-sniff`'s loop into typed stages; **redaction active before audit**
  (fail-closed for audit); set an explicit per-chunk overhead budget and measure it (no "negligible"
  by assertion); debug tracing zero-cost when off. Telemetry/audit record schemas **versioned**.

## Stage 5 — governance: permission policy, budget, redaction
- **D/A/X/R**: policy over `request_permission` (matchers, path sandbox, secret-scrub via
  `updatedInput`, offer **`reject_always`**, auto-decide); per-session/user budget (cost cap →
  `interrupt` + typed deny); redaction/DLP. Must not deadlock the permission round-trip; preserve
  `cancelled` outcome. (Requires the tool-using fixtures from Stage 1.)

## Stage 6 — Form-B shim integration — SHIPPED (2026-07-08)
- **D/A/X/R**: ship the `CLAUDE_CODE_EXECUTABLE` stream-json tap (productized `proto-sniff`,
  `CLAUDE_ACP_SHIM=on`) for below-SDK depth + governing a *stock* adapter. Version-gated; fail-open
  passthrough on unknown frames (needs the Stage-8 build-version detector).
- **SHIPPED (2026-07-08)** — both wirings land: the **hybrid** in-process tap (`CLAUDE_ACP_SHIM=on`
  installs it as the SDK's `spawnClaudeCodeProcess` seam — no extra process) and the **standalone bin**
  (`bin/claude-acp-shim` via `CLAUDE_CODE_EXECUTABLE`, taps out-of-process). Byte-exact passthrough
  decoupled from decode (fail-open, tested); content capture default-OFF with a loud opt-in
  (`CLAUDE_ACP_SHIM_CAPTURE=frames`); secure `0600` JSONL sink + bounded rotation ring + in-memory
  ring; operator-locked config (strip present as a forward contract); orphan-reaping + graceful
  stdin-EOF teardown. Enforce-ready seams (`intercept.ts`) left for Stage 5. Representative commits:
  pure core `f3017c8`..`7555cde` · sinks `dac49f8`..`cc46bb4` · fake-claude `58af9b4` · tap+bin
  `85643db` `9e6448f` `3ffc53b` · Phase-0 teardown probe `e6f298f` · hybrid `be65dc0` `054cb28` ·
  E2E gate `4f298dc`. Design-of-record: [`form-b-shim-design.md`](form-b-shim-design.md) (with
  as-built banner); phased plan + as-built: [`form-b-shim-plan.md`](form-b-shim-plan.md). Live-proven:
  [`../scenarios/shim-e2e.mjs`](../scenarios/shim-e2e.mjs) (wiring + fidelity gates green on real claude).

## Stage 7 — server mode (ACP-over-WebSocket) — SHIPPED (2026-07-07)
- **D/A/X/R**: `CLAUDE_ACP_MODE=server`; ACP over WS/HTTP, session pool, auth/tenancy, isolation.
  **Underspecified as one stage** — needs its own design: concurrency/subprocess-fan-out ceiling,
  **orphan-subprocess reaping on WS disconnect** (a known WSL failure mode — see neighbors
  exit-on-disconnect), backpressure (per-tenant WS buffers), resource caps, token validation/rotation.
- **SHIPPED (2026-07-07)** — the "own design doc" was written and the feature landed in Phases 1–4 on
  `main`: stdio/ws/http transport parity + bearer auth + per-session isolation + cross-connection
  session registry (single-owner + spawn ceiling + idle eviction) + reconnect. Design-of-record:
  [`ws-http-server-design.md`](ws-http-server-design.md); authoritative as-built:
  [`ws-http-server-plan.md`](ws-http-server-plan.md) §7.

## Drivers (Managed-Agents / Local-MA) — SHIPPED (2026-06-30)
The pluggable `Driver` interface was derived from a 2nd working backend (not designed up front) and
now ships: `LocalSdkDriver` ([`../src/driver/local-sdk.ts`](../src/driver/local-sdk.ts)) +
`ManagedAgentsDriver` ([`../src/driver/managed-agents.ts`](../src/driver/managed-agents.ts)), selected
by `CLAUDE_ACP_BACKEND` ([`../src/driver/config.ts`](../src/driver/config.ts)). The Local-SDK
callback-permission vs MA async `requires_action` signature mismatch was reconciled by a shared
`ResolvePermission` (the existing `createCanUseTool`, reused — no duplicated permission mapping): the
local driver passes it to the SDK `canUseTool`; the MA driver invokes it out-of-band on
`requires_action` and replies with `user.tool_confirmation` (fail-closed when an input rewrite can't
ride MA's `user.tool_confirmation`). Custom (client-implemented) tools ride the same gate via
`agent.custom_tool_use` → a client-tool registry/executor ([`../src/driver/client-tools.ts`](../src/driver/client-tools.ts))
→ `user.custom_tool_result`. The required permission/custom-tool control plane was the part
`managed-agents-api` had descoped in its PoC and is now built there too. Form C analysis +
realized-status: [`managed-agents-and-acp.md`](managed-agents-and-acp.md). 3-deep E2E:
[`../scenarios/ma-e2e.mjs`](../scenarios/ma-e2e.mjs).

The ACP client's fs capability is wired end-to-end as curated `editor_read_file`/`editor_write_file`
tools ([`../src/driver/acp-client-tools.ts`](../src/driver/acp-client-tools.ts), live-proven). Consuming
the ACP client's raw `mcpServers` declaration is **deliberately not done** — see
[`../../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../../docs/decisions/2026-06-30-form-c-mcp-scope.md)
ADR-022 (curated capability wrappers, not raw MCP-server passthrough).

Remaining seams (documented, not blocking): full `loadSession` history replay over MA
(`getSessionMessages` returns raw MA events); `agent.thinking` text has no MA-spec carrier; the
deny-resume path is fake-verified (allow is live-proven).

---

## Sequencing
- **v1 critical path:** 0 → 1 → 2 → 3 → 8. Stage 2 ships the headline immediately after the fork.
- Each stage: tests/fixtures first → implement → review (code + a focused adversarial pass) →
  per-stage pathspec commit → update docs if behavior/`_meta` changed.
- v2 starts only after v1 ships; Stage 7 + Drivers each get a design doc first.

## Definition of done
- **v1:** a forked, strictly-more-faithful ACP Claude **agent** (stdio): ungated/incremental cost +
  per-model + streaming cache via `_meta`; events / `delete`·`move` / structured content / data-loss
  warnings; runs under neutral clients unchanged; a **shipped reference helper renders the `_meta`**;
  golden + e2e + drift coverage ≥80%; `bunx claude-acp`.
- **v2 (later):** governance (policy/budget/redaction) + telemetry/audit + shim + server + MA drivers,
  each with the security/concurrency model above.

---

## Backlog — optional follow-ups (no must-fix; revisit when prioritized)

Surfaced by adversarial review during the post-v1 fidelity work; recorded here for a future
decision rather than fixed now (each is low-stakes / a conscious trade-off):

- **`enhanced.version` bump policy — RESOLVED (2026-06-25).** Policy adopted: `enhanced.version` is
  **incremented on any additive change to the `_meta.claudeCode` schema** (per-feature flags negotiate
  individual features; `version` pins the schema as a whole). Bumped `1 → 2` to cover the `content`
  (3.1) + native ContentBlocks (3.2) + `subagent` (gap 5) accretion. (`src/meta.ts`.)
- **`subagentParents` map eviction (gap 5).** The parent-Task→{agentType,taskId} map in
  `src/reducer/state.ts` is never evicted within a session (one entry per Task spawn; tiny payload,
  bounded by spawn count). Could delete the entry when the Task `tool_result` resolves, mirroring
  `toolUseCache`. Pure hygiene — no correctness impact.
- **`assertCoherentNeutralFrame` strengthening (`test/neutral-compat.test.ts`).** The shared helper
  only positively asserts expected native fields exist; it does not assert the *absence* of unexpected
  top-level fields, so it gives weaker `_meta`-leak protection than its comment implies. The gap-5
  subagent case has an explicit no-top-level-leak assertion; the general helper could adopt the same.
  (Leaks are currently impossible by construction — the frame builders group everything under `_meta`.)
- **Multi-block Bash ```console fencing (Stage 3.2).** `resultContentBlocks` fences each Bash text
  block separately; no fixture covers a multi-block Bash result, so whether the stock wraps once is
  unverified. Disclosed in the code comment; revisit if such a capture appears.
- **Nested-subagent ancestry (gap 5).** `_meta.claudeCode.subagent.parentToolUseId` points one level
  up, not a full chain — a subagent spawning a subagent tags only its immediate parent. No nested
  fixture exists; revisit if multi-level attribution is needed.

### Future feature — stock-compatible output mode (`CLAUDE_ACP_STOCK_COMPAT`, opt-in)

An opt-in mode that makes the agent's wire output **maximally compatible with the public stock
`@agentclientprotocol/claude-agent-acp`**, for clients/tooling built against that adapter rather than
our fork's richer schema. The fork deliberately diverges in several places to be *more* faithful to
Claude; this mode trades that richness for drop-in parity with the public version. Candidate
behaviors to flip back to stock shapes when enabled:

- **`_meta.claudeCode` keys:** emit the stock's flat `parentToolUseId` and `toolResponse` instead of
  our grouped `subagent` / `content` objects (see the gap-5 decision: we chose self-contained nested
  keys; this mode would restore the stock shapes a stock-aware client reads).
- **Native blocks:** suppress the fork-only divergent blocks — web-fetch → one-line `text` (not the
  `resource` enhancement); keep image parity (the stock already emits it).
- **Tool presentation:** match stock titles/content — Task title `"Task"` (not the generic-fallback
  `"Agent"`), Bash `"Terminal"` + the `description` content block, etc.
- **Extra channels:** optionally suppress the `_claude/event` notifications + the gated event chunks
  that the stock never emits.

Open questions: per-divergence granularity vs one master toggle; whether to keep `rawOutput`/usage
fidelity (which is pure-additive and harmless) even in compat mode; how it interacts with
`enhanced.*` capability advertisement (likely advertise nothing when on). Needs its own design pass +
a parity test that asserts the compat output matches the stock golden frames byte-for-projection.

> **v1.1 feature: gap-8 rewind/fork-by-message — SHIPPED (core), 2026-06-26.** Fork-to-new (whole +
> by-message via `_meta.claudeCode.rewind` → `forkSession({upToMessageId})`) + `loadSession` history
> replay + `resumeSession` + R1 id-unification + R4 busy flag are on `main` (commits b33e890, c2d704d,
> 9dcfd70); each passed an independent adversarial review (contract tests proven non-vacuous). As-built
> reference: [`gap-8-rewind-fork.md`](gap-8-rewind-fork.md). **In-place rewind is now SHIPPED too**
> (`session/resume` + `_meta.rewind` arms a one-shot `resumeSessionAt`; the POC
> [`exp/gap-8-in-place-rewind/`](gap-8-rewind-fork.md) confirmed it genuinely truncates). **Neutral-client
> reconnect — POC DONE** ([`exp/gap-8-neutral-reconnect/`](gap-8-rewind-fork.md)): `session/load` is
> client-initiated, a neutral client is unaffected → DECISION accept, no guard. Remaining deferred:
> **file-state rewind** (`rewindFiles` — needs `enableFileCheckpointing` + a live `Query` + a
> user-message uuid the assistant-keyed map doesn't hold; Phase 4) and the **stock-parity load-replay
> golden** (our `reduce` vs stock `toAcpNotifications` — gated/maintainer capture).
>
> 中文摘要:gap-8(rewind/fork-by-message)已交付到 main —— fork-to-new(整会话 + 按消息)、loadSession 历史回放、resumeSession、in-place rewind(resumeSessionAt 截断)、R1 id 统一、R4 busy flag,各过独立对抗复审;两个 POC 已做并保存在 exp/(in-place rewind 已据此接线交付;neutral 重连决策接受、无护栏)。仅余:文件 rewind(Phase 4)、stock-parity load-replay golden(维护者捕获)。as-built 见 gap-8-rewind-fork.md。
