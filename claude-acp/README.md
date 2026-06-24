# claude-acp — enhanced ACP agent/server for Claude

A fully-featured **Agent Client Protocol** agent that drives Claude Code, built to be *richer and
more faithful* than the official lossy adapter — surfacing the Claude-specific information (cost,
cache tokens, per-model usage, dropped `system` subtypes, hook lifecycle, subagent reasoning, …)
that the stock `@agentclientprotocol/claude-agent-acp` discards, while staying ACP-compatible for
neutral clients via `_meta`.

> **Status:** design + experiment phase. This directory holds the analysis, design, validating
> PoC, spec, and multi-stage plan. Implementation follows the plan in [`docs/plan.md`](docs/plan.md).

## Why

The official adapter is a *lowest-common-denominator* translator (see
[`docs/official-adapter-analysis.md`](docs/official-adapter-analysis.md)): correct ACP, but it
no-ops ~12 classes of Claude-specific richness (its own source flags several with
`// Todo: process via status api`). Our reverse-engineering of the Agent-SDK↔binary protocol tells
us *exactly* what is dropped and how to recover it. Two insertion seams the official code leaves
open make enhancement low-friction:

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
  plan.md                        multi-stage implementation plan
poc/                             validating experiment (run stock adapter via ACP + shim)
src/                             implementation (per plan; added in later stages)
```

## Legal / handling

Build only on **public** surfaces: `@agentclientprotocol/sdk`, the public Claude Agent SDK, the
public ACP spec, and our *documented understanding* of the stream-json protocol. **Do not** vendor
or ship the extracted Anthropic binary source (that stays local in `../refs/`). The official
adapter is Apache-2.0, so forking/extending it is clean; respect its license/notices if used.
