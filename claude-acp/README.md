# claude-acp — enhanced ACP agent/server for Claude

A fully-featured **Agent Client Protocol** agent that drives Claude Code, built to be *richer and
more faithful* than the official lossy adapter — surfacing the Claude-specific information (cost,
cache tokens, per-model usage, dropped `system` subtypes, hook lifecycle, subagent reasoning, …)
that the stock `@agentclientprotocol/claude-agent-acp` discards, while staying ACP-compatible for
neutral clients via `_meta`.

> **Status:** docs finalized post-review (2 adversarial reviewers); ready to implement. **Decided:**
> v1 = "the faithful adapter" — a **forked**, more-faithful stdio agent (rich usage/cost + low-risk
> fidelity gaps) with a **reference client helper** that renders the `_meta` (so the enrichment has a
> concrete consumer). Governance / telemetry-audit / shim / server / Managed-Agents driver are **v2**.
> Implementation follows [`docs/plan.md`](docs/plan.md#mvp-cut-decided).

## Why

The official adapter is a *lowest-common-denominator* translator (see
[`docs/official-adapter-analysis.md`](docs/official-adapter-analysis.md)): correct ACP, but it
no-ops a set of Claude-specific richness classes (one `// Todo: process via status api` comment
covers 5 of them; others are uncommented no-ops). Our reverse-engineering of the Agent-SDK↔binary
protocol tells us *exactly* what is dropped, which parts are recoverable from the local wire, and how
to encode them. The fix is a **fork of the stock mapping core** (wrapping can't fix native fields
like the gated cost). Two seams the official code leaves open also enable the v2 directions:

- it spawns the binary via `pathToClaudeCodeExecutable: $CLAUDE_CODE_EXECUTABLE ?? claudeCliPath()`
  → a **stream-json shim** can sit underneath it;
- it exports its internals as a library (`runAcp`, `ClaudeAcpAgent`, `toAcpNotifications`) and has
  an `emitRawSDKMessages` escape hatch + `_meta.claudeCode.options` passthrough → a **fork/extend**
  path is clean.

See [`docs/design.md`](docs/design.md) for the two delivery forms (A: drop-in enriched agent /
B: invisible `CLAUDE_CODE_EXECUTABLE` shim) and the recommended hybrid.

## Foundations (referenced, not duplicated)

The reverse-engineering this builds on lives in [`../exp/cc-internals/`](../exp/cc-internals/) (the
RE archive — kept there, per separation of "research" vs "product"):

- [`../exp/cc-internals/reports/agent-sdk-protocol.md`](../exp/cc-internals/reports/agent-sdk-protocol.md)
  — the complete Agent-SDK↔binary stream-json wire protocol (data + control plane).
- [`../exp/cc-internals/reports/acp-relationship.md`](../exp/cc-internals/reports/acp-relationship.md)
  — how ACP relates to that protocol (concept mapping, the stacking architecture).
- [`../exp/cc-internals/tools/proto-sniff.mjs`](../exp/cc-internals/tools/proto-sniff.mjs),
  [`cli-proxy.mjs`](../exp/cc-internals/tools/cli-proxy.mjs) — the stdio-tee/sniffer tools the
  shim form reuses.

Reference material (local-only, git-ignored): the official adapter source in
`../refs/claude-agent-acp/` and the binary extract in `../refs/claude-code-2.1.175/`.

## Layout

```
docs/
  official-adapter-analysis.md   what the stock adapter maps & drops (the baseline we beat)
  design.md                      forms A/B + recommended architecture
  managed-agents-and-acp.md      ACP ↔ Managed Agents (hosted backend) + the 3-layer stack (Form C)
  enrichment-encoding.md         how rich Claude info maps onto ACP + _meta (the scheme & its losses)
  spec.md                        detailed spec of the enhanced agent/server
  plan.md                        multi-stage implementation plan (v1 = faithful adapter; v2 deferred)
  implementation-prompts.md      paste-ready per-stage prompts for fresh sessions
poc/                             validating experiment (run stock adapter via ACP + shim)
src/                             implementation: index.ts (stdio entry) · serve.ts (ACP wiring) ·
                                 agent.ts (drives the SDK query() through the reducer) ·
                                 turn.ts (turn driver + canUseTool→request_permission) ·
                                 capabilities.ts (_meta.claudeCode.enhanced) · meta-schema.ts (the
                                 _meta.claudeCode payload contract) · reducer/ (the forked,
                                 deterministic SDK-message→ACP mapping core) · helper/ (typed
                                 reference client helper that decodes/renders the _meta) ·
                                 lib.ts (library barrel)
test/                            bun:test suite + the reusable TestAcpClient; test/fixtures/ golden corpus
docs/adr/                        architecture decision records (0001 = fork the mapping core)
```

## Development

Targets **Bun** — the product ships as a `bunx` package: `bunx claude-acp` executes the TypeScript
`bin` (`src/index.ts`) directly under Bun, no build step. The stdio smoke test spawns the agent on
Bun (the ship runtime); `tsc --noEmit` is type-check only.

```sh
bun install
bun test             # handshake smoke test (subprocess on Bun) + in-process unit/connection tests
bun run typecheck    # tsc --noEmit (also type-checks the test sources)
bun run lint
bun test/fixtures/capture.ts   # regenerate the golden fixture corpus (needs a logged-in claude)
```

Implementation status follows [`docs/plan.md`](docs/plan.md): **Stage 0 (scaffold + harness)**,
**Stage 1 (forked reducer mapping core + baseline parity)**, and **Stage 2 (rich usage/cost via
`_meta.claudeCode.usage` + a reference helper that renders it)** are in — the deterministic reducer
reproduces the stock adapter's ACP behavior on the golden fixtures, recovers the per-model /
streaming-cache / ungated-cost the stock drops (under `_meta`, neutral fields unchanged), and a
shipped typed helper decodes+renders it (`enhanced.usage` is advertised on). Stages 3 + 8 add
events/tool/content fidelity and release.

> Stage-1 scope notes (carried forward): the leading `available_commands_update` (a session-setup
> frame whose descriptions aren't on the SDK wire) and the PostToolUse hook-diff `tool_call_update`
> are not reproduced; SDK `stop_reason` values pass through un-mapped (fixtures settle `end_turn`).
> Known stock-parity deltas for tools NOT in the golden fixtures (the fork's `toolInfoFromToolUse`
> covers the common built-ins + a generic fallback): `Bash` empty-command title is `Bash` not
> `Terminal`; `Grep`/`Task`/`Agent` route through the generic fallback rather than their bespoke
> stock titles; `TodoWrite`/`Task*` emit a `think` tool_call instead of being folded into a `plan`.
> The permission-request **interleave ordering** (request fires between the consolidated
> `tool_call_update` and the `tool_result` update) is driven by the live SDK callback, not the pure
> reducer, and is not asserted by a test. Subagent-nesting fidelity, richer `stop_reason` mapping, the
> remaining tool titles, and `plan` surfacing are Stage 1.1 / Stage 3 follow-ups.

## Legal / handling

Build only on **public** surfaces: `@agentclientprotocol/sdk`, the public Claude Agent SDK, the
public ACP spec, and our *documented understanding* of the stream-json protocol. **Do not** vendor
or ship the extracted Anthropic binary source (that stays local in `../refs/`). The official
adapter is Apache-2.0, so forking/extending it is clean; respect its license/notices if used.
