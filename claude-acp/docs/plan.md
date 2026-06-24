# Multi-stage implementation plan — enhanced ACP agent/server

Drives [`spec.md`](spec.md) to a fully-featured implementation. Each stage is independently
shippable and verifiable; later stages don't block earlier value. TDD throughout (write
tests/fixtures first; ≥80% coverage), conventional commits, **per-stage commit** (pathspec-scoped —
shared repo). Golden fixtures come from real captures (`proto-sniff --jsonl`).

Legend: **D**=deliverable · **A**=approach · **X**=exit criteria · **R**=risk/gate.

---

## Stage 0 — scaffold & harness  *(foundation)*
- **D**: TS project under `claude-acp/` (`src/`, `test/`, build, lint, vitest), deps
  (`@agentclientprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `zod`); promote `poc/acp-client.mjs`
  into a reusable **test ACP client**; CI-style `npm test`.
- **A**: copy the stock adapter's tsconfig/eslint/vitest setup; vendor nothing.
- **X**: `npm run build` + a smoke test (spawn a no-op agent, ACP `initialize` handshake) green.
- **R**: none. Pure setup.

## Stage 1 — baseline enhanced agent + **fork-vs-wrap decision**
- **D**: a working ACP **agent** (stdio) that equals stock behavior, plus the
  `_meta.claudeCode.enhanced` capability block (all flags `false` initially); a **golden harness**
  that feeds recorded SDK streams → asserts ACP output.
- **A**: **Decision gate** — (a) *fork* the stock mapping (copy `acp-agent.ts` mapping, own it), or
  (b) *wrap* it as a library (`runAcp`/`toAcpNotifications`) and post-process. Recommend **wrap for
  v1** (less surface, track upstream) with a thin interception layer; revisit if upstream blocks a
  feature. Record decision in an ADR.
- **X**: neutral ACP client gets byte-equivalent-enough behavior to stock on the golden fixtures;
  enhanced caps advertised.
- **R**: wrap may not expose enough seams → fall back to fork. Decide here, not later.

## Stage 2 — fidelity: rich usage & cost  *(highest value, PoC-validated)*
- **D**: gaps **1–3** — `usage_update._meta.claudeCode.usage` with per-model, cache split,
  service_tier/inference_geo, incremental + turn-final cost (ungated).
- **A**: consume `result.modelUsage`/`result.usage`/stream usage (all confirmed in PoC view 3);
  emit `_meta` per spec §4. Keep neutral `used`/`size`/`cost` fields correct.
- **X**: golden test: a captured turn yields the full usage `_meta`; cost present even when stock
  would drop it; neutral fields unchanged.
- **R**: low — fields are PoC-confirmed.

## Stage 3 — fidelity: events, subagents, tools, rewind
- **D**: gaps **4,5,6,7,9,10,11,8** — surface dropped `system` subtypes (`_meta.claudeCode.event`
  + chunk for user-relevant), subagent transparency, `delete`/`move` ToolKinds, structured content
  blocks, `mirror_error` warning, rewind/fork-by-message.
- **A**: extend the outbound mapping/middleware; one sub-task per gap with its own fixtures.
- **X**: per-gap golden tests; subagent reasoning visible; data-loss surfaced; a neutral client
  still coherent.
- **R**: subagent nesting + content-block structuring are the fiddly ones — fixture-driven.

## Stage 4 — middleware pipeline + telemetry/audit
- **D**: an ordered, pluggable middleware over every inbound/outbound frame + control callback;
  **telemetry sink** (file/OTEL/HTTP) and **append-only audit log** (hash-chainable), gap **12**.
- **A**: generalize `proto-sniff`'s decode/observe loop into typed stages; redaction stage stubbed
  (filled in Stage 5). Per-turn telemetry record per spec §7.
- **X**: telemetry emits a correct per-turn record; audit captures prompt/tool/decision; sinks
  pluggable; overhead negligible.
- **R**: ordering correctness (audit after redaction). Lock stage order in tests.

## Stage 5 — governance: permission policy, budget, redaction
- **D**: permission policy over `request_permission` (allow/deny matchers, path sandbox, **arg/secret
  scrub via `updatedInput`**, offer **`reject_always`**, auto-decide); per-session/user **budget**
  (cost cap → `interrupt` + typed deny); **redaction/DLP** matchers feeding audit/telemetry.
- **A**: policy as data (config) + evaluator; budget from accumulated `total_cost_usd`; redaction
  stage activated in the pipeline.
- **X**: e2e — a denied tool is blocked with `reject_always` persisting; a budget breach interrupts;
  secrets never reach audit. Policy decisions visible via `_meta.claudeCode.policy`.
- **R**: must not deadlock the permission round-trip; cancellation semantics (`cancelled` outcome)
  preserved.

## Stage 6 — Form-B shim integration  *(below-SDK depth + govern stock)*
- **D**: ship the `CLAUDE_CODE_EXECUTABLE` stream-json tap (productized `proto-sniff`) wired into the
  engine (`CLAUDE_ACP_SHIM=on`); enables governing/observing even a **stock** adapter and capturing
  what the SDK abstracts.
- **A**: reuse `exp/cc-internals/tools/proto-sniff.mjs` core; add version-gated frame handling;
  fail-open passthrough on unknown frames.
- **X**: with shim on, engine sees below-SDK frames (PoC view 3); stock-adapter governance demo
  (shim under unmodified `dist/index.js`) works.
- **R**: stream-json **version drift** — gate behind detected build; passthrough on mismatch.

## Stage 7 — server mode (ACP-over-WebSocket)
- **D**: `CLAUDE_ACP_MODE=server` front-end: ACP over WS/HTTP, multi-session pool, auth/tenancy,
  per-session isolation (cwd/`CLAUDE_CONFIG_DIR`/intercom ns), centralized policy/budget/audit.
- **A**: second front-end over the same engine; session pool keyed by ACP `sessionId`; bearer auth →
  tenant scope.
- **X**: two concurrent remote sessions isolated; tenant budgets/policies enforced centrally;
  graceful shutdown drains sessions.
- **R**: concurrency/leaks (orphan SDK subprocesses) — lifecycle + caps; reuse the exit-on-disconnect
  lessons from neighbors.

## Stage 8 — hardening, compat, release
- **D**: neutral-client compat (drive under **Zed**), drift test suite (golden + PoC vs each
  `claude` build), docs (README/usage/`_meta` schema/operator guide), packaging (npm bin
  `claude-acp` + `--server`), license/NOTICE if forking.
- **A**: CI matrix; `_meta` typed client helper published for enhanced clients.
- **X**: works in Zed with zero `_meta` awareness; enhanced client demo lights up features; drift
  suite green on current build; `npx claude-acp` runs.
- **R**: upstream/protocol drift is ongoing — drift suite is the guard.

---

## Sequencing & parallelism
- Critical path: 0 → 1 → (2 ∥ 4) → 3 → 5 → 8. Stage 2 (usage/cost) ships value immediately after 1.
- 4 (pipeline) can start alongside 2; 5 depends on 4. 6 and 7 are independent add-ons (after 4);
  6 can be done anytime after Stage 1 since the shim already exists. 8 closes out.
- Each stage: tests/fixtures first → implement → review (code + a focused adversarial pass) →
  per-stage pathspec commit → update `claude-acp/docs` if behavior/`_meta` changed.

## Definition of done (whole project)
Fully ACP-compliant Claude agent **and** server that: recovers all 12 fidelity gaps; enforces
operator permission/budget/redaction policy; emits telemetry + audit; runs under neutral clients
unchanged and lights up enhanced clients via `_meta.claudeCode.*`; optionally taps below the SDK via
the shim; with golden + e2e + drift test coverage ≥80%.
