# Spec S3 — Native config & MCP passthrough
# 规格 S3 —— 原生配置与 MCP 透传

**Status:** Draft for review · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** S1 (per-session argv builder) · **Blocks:** S4/S5 (peer loads project config incl. intercom) · **Decision:** ADR TBD · **Convention:** bilingual, English first.

## 1. Goal / 目标

**One line.** Fully wire Claude Code's native configuration surface through the cloud backend — agent `model` / `system` / `mcp_servers` (stdio **and** http **and** sse) / `skills` / plugins + `CLAUDE_CONFIG_DIR` — with a **permissive default** (worker inherits the server's user config, exactly as `custom_tools` is already passed by default) and an **opt-in** restriction allowlist. Never a subset.

**一句话。** 把 Claude Code 原生的配置面充分接入 cloud 后端——agent `model` / `system` / `mcp_servers`(stdio **且** http **且** sse)/ `skills` / plugins + `CLAUDE_CONFIG_DIR`——采用**默认宽松**(worker 继承 server 用户配置,正如 `custom_tools` 已默认透传)+ **opt-in** 收紧允许清单。绝不做子集。

This answers the user's Q4/Q5 and their explicit directive: *"默认不要限制太多(用户看到你默认值传递了 custom_tools),可以添加选项来限制但默认无限制。"*

这回应用户 Q4/Q5 及明确指令:*「默认不要限制太多(用户看到你默认值传递了 custom_tools),可以添加选项来限制但默认无限制。」*

## 2. Current state (traced) / 现状(已溯源)

- **User config is inherited implicitly, undifferentiated.** Cloud spawn uses `env: {...process.env}` with **no `CLAUDE_CONFIG_DIR` override** ([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42)) → the worker reads the ma-api server process's `~/.claude` (operator plugins/mcp/settings). All sessions share it; there is no per-caller selection.
- **Project config follows server cwd** (see S1): the worker reads whatever `.claude/` / `.mcp.json` sit in the server's cwd — not a per-session project.
- **Agent-declared config is stored but ignored.** The agent object carries `model` / `system` / `mcp_servers` / `skills` ([`routes/server.ts:300-306`](../../managed-agents-api/routes/server.ts#L300), snapshot at L369-380) but the cloud argv (`DEFAULT_ARGV`) has **no** `--model` / `--append-system-prompt` / `--mcp-config` / `--plugin`. Repo-wide grep for these flags in ma-api `.ts` (excluding tests) is **empty**.
- **Only `custom_tools` is honored** — registered as an sdk-type MCP server `acp-custom` over the stdin control channel ([`cloud-driver/session.ts:17`](../../managed-agents-api/cloud-driver/session.ts#L17), L49-55). This is the existing precedent for "passed through by default" that the user cited.

## 3. What "full native, permissive default" means / 「充分原生、默认宽松」指什么

Wire **all** native config levers into the per-session argv/env builder (extends S1), and honor the agent snapshot's declared config:

把**全部**原生配置杠杆接入 per-session argv/env builder(扩展 S1),并兑现 agent 快照声明的配置:

| Native lever | Wire | Source |
|---|---|---|
| `--model <id>` (+ `--fallback-model`) | agent `model` snapshot | already on agent obj |
| `--append-system-prompt <text>` | agent `system` snapshot | already on agent obj |
| `--mcp-config <json/path>` (+ `--strict-mcp-config` only when restricting) | agent `mcp_servers` — **stdio, http, sse all supported natively** | already on agent obj |
| `--allowedTools` / `--disallowedTools` | **agent `tools` snapshot** ([`server.ts:377`](../../managed-agents-api/routes/server.ts#L377)) — carried today but ignored, same class as model/system | already on agent obj |
| skills | agent `skills` snapshot | already on agent obj |
| plugins | inherited from config dir (permissive) or explicit | `CLAUDE_CONFIG_DIR` |
| `--permission-mode` / `--dangerously-skip-permissions` | `environment.config.permission_mode?` | new, optional; permissive default may set a non-interactive mode so a headless peer isn't wedged on gates (plan decides the safe default) |
| hooks / `--settings` / `--setting-sources` | inherited from config dir (permissive); opt-in restrict | `CLAUDE_CONFIG_DIR` + optional explicit |
| `--add-dir <dir>` | `environment.config.add_dirs?` | new, optional; extends S1 cwd — a peer often needs sibling dirs |
| `CLAUDE_CONFIG_DIR` | `environment.config.config_dir?` | new, optional |

**Note on agent `tools`:** wiring `tools` → `--allowedTools`/`--disallowedTools` must NOT regress the existing `custom_tools`/`acp-custom` sdk-MCP path (§ A4c). Reconcile the two tool surfaces at plan time.

**关于 agent `tools`:** 把 `tools` → `--allowedTools`/`--disallowedTools` 接线**不得**回归既有 `custom_tools`/`acp-custom` sdk-MCP 路径(§ A4c)。两个工具面在 plan 时对账。

**Default = permissive.** When a field is unset, the worker inherits the server's config (current behavior) — nothing is stripped. `--strict-mcp-config` is applied **only** in restrict mode (see §4), never by default.

**默认 = 宽松。** 字段未设时,worker 继承 server 配置(现行为)——不裁剪。`--strict-mcp-config` **仅**在收紧模式(见 §4)施加,绝不作默认。

## 4. Opt-in restriction / opt-in 收紧

An operator MAY restrict — off by default, surfaced not auto-applied (S0 §6). Proposed knob (final name at plan time):

operator **可**收紧——默认关、呈现而非自动施加(S0 §6)。拟定开关(名称在 plan 定):

- `MA_WORKER_CONFIG_MODE = inherit | isolated | allowlist` (default `inherit`).
  - `inherit` (default) — worker gets the server's full `~/.claude` + env; permissive.
  - `isolated` — worker gets a dedicated `CLAUDE_CONFIG_DIR` (no operator plugins/mcp unless explicitly seeded); note the S2 interplay (transcript must persist for reawaken).
  - `allowlist` — only explicitly-listed mcp servers/plugins/tools pass; applies `--strict-mcp-config`.

This is the hook the (out-of-scope, S0 non-goal 3) per-tenant credential scoping would later extend.

这正是(域外、S0 非目标 3)逐租户凭据隔离未来的扩展挂点。

## 5. Acceptance criteria / 验收标准

- **A4.** Agent `model` / `system` / `mcp_servers` (verify **all three** transports: stdio, http, sse) / `skills` / plugins are honored by the spawned worker — assert the worker actually loads them (e.g. an http-MCP tool declared on the agent is callable in a turn). (maps S0 A4)
- **A4t.** Agent `tools` → `--allowedTools`/`--disallowedTools` is honored: a tool disallowed on the agent is **not** callable by the worker; an allowed one is — without regressing `custom_tools` (A4c).
- **A4x.** Extended levers wired per the S0 inventory (`--permission-mode`, hooks/settings inheritance, `--add-dir`) are honored — at minimum, a `permission_mode` set to non-interactive lets a headless peer complete a tool-using turn without wedging on a gate.
- **A5.** With no restriction knob set, a worker inherits the server's user config (parity with today's implicit inheritance + the newly-wired agent fields); `MA_WORKER_CONFIG_MODE=allowlist` restricts to the listed set and applies `--strict-mcp-config`. Default-off is documented. **Positive probe (not a negation):** assert a specific operator-side plugin/MCP configured in the server's config dir is **visible and callable** inside a default-mode worker — a partial-inheritance bug must fail this. (maps S0 A5)
- **A4c.** `custom_tools` continues to work unchanged (no regression to the existing `acp-custom` sdk-MCP path).
- **A4h.** An **http-type** MCP server declared in `mcp_servers` is reachable by the worker — this is the concrete Q5 "http MCP" acceptance and the substrate S4 rides on.

## 6. Test strategy / 测试策略

Behavior-first ([[intercom-test-discipline]]): stand up a throwaway **http MCP server** exposing one tool, declare it on an agent's `mcp_servers`, run a real (`CCM_LIVE`) turn, assert the worker **calls that tool** — the oracle is the tool actually firing, not ma-api echoing config back. Unit-test the argv/env builder's config composition by **properties** (model→`--model`, system→`--append-system-prompt`, each mcp transport→correct `--mcp-config` shape) against an independent expectation; do not byte-pin. Test all three `MA_WORKER_CONFIG_MODE` branches. Verify `--strict-mcp-config` present **only** in allowlist mode.

行为优先([[intercom-test-discipline]]):起一个一次性 **http MCP server** 暴露一个工具、声明在 agent `mcp_servers`、跑真(`CCM_LIVE`)回合、断言 worker **调用了该工具**——oracle 是工具真触发,不是 ma-api 回显配置。argv/env builder 的配置组合按**属性**(model→`--model`、system→`--append-system-prompt`、每种 mcp 传输→正确 `--mcp-config` 形状)对独立预期单测,不 byte-pin。三种 `MA_WORKER_CONFIG_MODE` 分支全测。验证 `--strict-mcp-config` **仅**在 allowlist 模式出现。

## 7. Open questions (for plan) / 待定(留给 plan)

- `mcp_servers` format bridging: MA agent's `mcp_servers` field shape → claude's `--mcp-config` json shape (may need translation; verify against the oracle `.d.ts` and real claude).
- `CLAUDE_CONFIG_DIR` per-session vs per-environment; interplay with S2 (reawaken needs the transcript dir to persist).
- Restriction knob granularity: single `MA_WORKER_CONFIG_MODE` vs separate per-surface knobs (mcp / plugins / tools). Leaning one coarse mode first, per-surface later.
- Model channel boundary (S0 non-goal 1): `--model` selects among the operator's own channel — confirm it doesn't leak into forging inference.

## 8. Living-doc touch on completion / 完成时活文档回写

Update [`managed-agents-api/README.md`](../../managed-agents-api/README.md) (new `MA_WORKER_CONFIG_MODE` env row + agent-config-honored note) + [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md). New ADR records "honor agent config + permissive default + opt-in restriction". Cross-reference [ADR-030 form-c-mcp-scope](../decisions/2026-06-30-form-c-mcp-scope.md) if the `custom_tools`/`mcp_servers` scope boundary shifts.
