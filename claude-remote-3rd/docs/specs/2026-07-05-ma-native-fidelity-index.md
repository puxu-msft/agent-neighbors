# Spec S0 — `managed-agents-api` native-fidelity uplift (overview / index)
# 规格 S0 —— `managed-agents-api` 原生保真度提升(总览 / 索引)

**Status:** Draft for review · **Convention:** bilingual, English paragraph first then Chinese; code/trees/tables stay technical. · **Decisions:** ADRs TBD (one per module at plan time).

> **North star / 北极星:** ma-api's cloud execution backend must **never ship a minimal subset**. Where Claude Code's binary natively supports a capability (session identity, cwd/spawn-mode, resume/reawaken, plugins, MCP over stdio·http·sse, model/system overrides, config-dir), ma-api **fully wires it through** rather than hardcoding a stripped `DEFAULT_ARGV`. Defaults are **permissive** (inherit the server's user config, like `custom_tools` already does); restriction is an **opt-in** knob, never the default.
>
> **北极星:** ma-api 的 cloud 执行后端**绝不做最小子集**。凡 Claude Code 二进制**原生支持**的能力(会话身份、cwd/spawn-mode、resume/重新唤醒、plugins、stdio·http·sse 三型 MCP、model/system 覆写、config-dir),ma-api 都**充分接入透传**,而不是钉死一个裁剪过的 `DEFAULT_ARGV`。默认**宽松**(继承 server 的用户配置,一如现在的 `custom_tools`);收紧是**opt-in** 开关,绝不作默认。

This overview is the single entry point for the five module specs (S1–S5) that together lift ma-api from a minimal-subset spawner to a full-fidelity, native-backed managed-agents backend. Each module is an independent spec file with its own acceptance criteria and (at plan time) its own ADR. This file owns the **north star, the module map, the dependency graph, the cross-module acceptance table, and the non-goals** — the per-module *how/why* lives in each S-file, not here.

本总览是五份模块 spec(S1–S5)的唯一入口——它们合起来把 ma-api 从「最小子集 spawner」提升为「充分原生接入的全保真 managed-agents 后端」。每个模块是独立 spec 文件,各有验收标准、各自(在 plan 阶段)对应一条 ADR。本文件拥有**北极星、模块地图、依赖图、跨模块验收总表、非目标**——单模块的 *how/why* 定居在各 S 文件,不在这里。

---

## 1. Why now / 为什么现在做

The current cloud backend spawns `claude` with a **fixed, global, minimal** argv ([`core/argv.ts`](../../managed-agents-api/core/argv.ts) `DEFAULT_ARGV`), one shared array for every session ([`main.ts:28`](../../managed-agents-api/main.ts#L28) → [`routes/server.ts:469`](../../managed-agents-api/routes/server.ts#L469)), spawned with **no cwd** and **`env: {...process.env}`** only ([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42)). Consequences, all traced to code:

当前 cloud 后端用**固定、全局、最小**的 argv 拉起 `claude`([`core/argv.ts`](../../managed-agents-api/core/argv.ts) 的 `DEFAULT_ARGV`),每个会话共享同一个数组([`main.ts:28`](../../managed-agents-api/main.ts#L28) → [`routes/server.ts:469`](../../managed-agents-api/routes/server.ts#L469)),spawn 时**不带 cwd**、env 仅 **`{...process.env}`**([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42))。后果(均可溯源到代码):

- **No session identity.** No `--session-id`; the claude worker's session id is self-generated and opaque to the caller. The native `CLAUDE_CODE_REMOTE_SESSION_ID` signal ([report 05](../../rc-bridge/reports/05-redirect-feasibility.md#L107)) is never injected. → **S1**
- **No cwd / spawn-mode.** All cloud sessions inherit the server's cwd; the native `["session","same-dir","worktree"]` spawn model ([report 01 §Spawn modes](../../rc-bridge/reports/01-architecture.md#L54)) is unavailable per-session. → **S1**
- **Kill, not reawaken.** Idle sessions past `MA_IDLE_MS` are `stop()`-killed; a restart's orphans are closed honestly ([`core/reconcile.ts`](../../managed-agents-api/core/reconcile.ts)). Native `claude --resume <id>` + RC seq-reattach ([report 03 §3](../../rc-bridge/reports/03-transport.md#L65)) are unused. → **S2**
- **Agent config ignored.** The MA agent object carries `model` / `system` / `mcp_servers` / `skills` / `tools` ([`routes/server.ts:305`](../../managed-agents-api/routes/server.ts#L305), L377) but the cloud argv has **no** `--model` / `--append-system-prompt` / `--mcp-config` / `--allowedTools`. Only `custom_tools` is honored ([`cloud-driver/session.ts:49`](../../managed-agents-api/cloud-driver/session.ts#L49)). (Plugins *do* load today — from the inherited config dir via `env:{...process.env}`; the real gap is per-agent *selection* of model/mcp/tools/plugins, not that plugins are unavailable.) → **S3**
- **No programmatic peer creation.** No HTTP MCP face; a running Claude (or a worker) cannot create+drive a peer without an external operator/SDK client. → **S4**
- **Workers are anonymous & mute.** A worker can't learn who spawned it, can't call back into ma-api, and doesn't join the project's intercom mesh. → **S5**

The unifying fix is not five patches — it is one posture: **stop subsetting, start wiring the native surface through, permissively by default.**

统一的修法不是五个补丁,而是一个姿态:**停止做子集,开始把原生面充分接入、默认宽松地透传。**

## 2. Module map / 模块地图

| Spec | Module | One-line scope |
|---|---|---|
| **[S1](2026-07-05-ma-native-session-identity-spawn.md)** | Session identity & native argv | Per-session `--session-id` (caller-minted), `cwd`, native spawn-mode (`same-dir`/`worktree`), per-session argv builder replacing the global constant. |
| **[S2](2026-07-05-ma-native-reawaken-lifecycle.md)** | Reawaken / resume lifecycle | Idle-reclaim becomes **hibernate + on-demand reawaken** (`claude --resume`); reconcile re-spawns instead of closing; stable persisted session id. |
| **[S3](2026-07-05-ma-native-config-mcp-passthrough.md)** | Native config & MCP passthrough | Wire agent `model`/`system`/`mcp_servers`(stdio·http·sse)/`skills`/plugins + `CLAUDE_CONFIG_DIR`; **permissive default**, opt-in restriction allowlist. |
| **[S4](2026-07-05-ma-native-http-mcp-face.md)** | HTTP MCP server face | Co-mounted Streamable-HTTP `/mcp` exposing `spawn_peer`/`send`/`send_and_wait`/`tail_events`/… over the existing engine. |
| **[S5](2026-07-05-ma-native-worker-identity-peer-comms.md)** | Worker identity & peer comms | Worker learns its identity + caller, gets peer-comms tools (callback into ma-api / intercom mesh), enabling same-project peer协作. |

## 2.5. Native-lever inventory (the "never a subset" ledger) / 原生杠杆清单(「绝不做子集」账本)

The north star forbids shipping *a* subset silently. This ledger enumerates **every** Claude Code native lever we are aware of and assigns each a disposition: **WIRE** (in-scope, owned by a module), or **DEFER** (explicitly out-of-scope now, with a reason). A lever that is neither is a bug in this spec set. Update this table as levers are discovered.

北极星禁止静默交付*某个*子集。本账本枚举我们已知的**每一个** Claude Code 原生杠杆并给出处置:**WIRE**(in-scope、有模块 own)或 **DEFER**(现在明确域外、附理由)。既不 WIRE 也不 DEFER 的杠杆即本 spec 集的缺陷。发现新杠杆即更新本表。

| Native lever | Disposition | Owner / reason |
|---|---|---|
| `--session-id` (identity) | **WIRE** | S1 |
| `cwd` / spawn-mode (`same-dir`/`worktree`) | **WIRE** | S1 |
| `CLAUDE_CODE_REMOTE_*` identity env | **WIRE** | S1 (effect-check owed — see S1 A1i; behavioral effect not yet characterized) |
| `--resume` / `--continue` (reawaken) | **WIRE** (gated) | S2 §0 |
| agent `model` → `--model`, `--fallback-model` | **WIRE** | S3 |
| agent `system` → `--append-system-prompt` | **WIRE** | S3 |
| agent `mcp_servers` → `--mcp-config` (stdio·http·sse), `--strict-mcp-config` | **WIRE** | S3 |
| agent `skills` | **DONE** ([ADR-040](../decisions/2026-07-08-ma-native-a-skills-materialization.md)) | A (config-dir materialization + `/v1/skills` Skills API; was deferred by S3/ADR-036) |
| plugins (`CLAUDE_CONFIG_DIR` inheritance + explicit) | **WIRE** | S3 |
| **agent `tools`** (carried at [`server.ts:377`](../../managed-agents-api/routes/server.ts#L377), ignored today) → `--allowedTools` / `--disallowedTools` | **WIRE** | **S3** (was missing — same "carried-but-ignored" class as model/system) |
| `--permission-mode` / `--dangerously-skip-permissions` | **WIRE** | **S3** (permissive-default posture makes this natural; today only `--permission-prompt-tool stdio` gate wire exists) |
| hooks / `--settings` / `--setting-sources` (settings.json passthrough) | **WIRE** | **S3** (permissive: inherit server settings; opt-in restrict) |
| `--add-dir` (additional dirs) | **WIRE** | **S3** (extends S1 cwd — a peer often needs sibling dirs) |
| `multiagent` (snapshot **discarded** at [`server.ts:380`](../../managed-agents-api/routes/server.ts#L380) `multiagent: null`) | **DEFER** | Native `Task`/subagent orchestration is a large surface; S4/S5 give recursive `spawn_peer` as the ma-api-native multiagent path. Revisit as its own spec if `multiagent` passthrough is wanted. |
| output styles / `--output-style` | **DEFER** | Cosmetic for a headless worker; no acceptance-visible behavior. Wire if a use case appears. |
| thinking budget / `--include-partial-messages` | **DEFER** | Streaming-granularity tuning; the `/v1/*` event surface already carries `agent.thinking` ([`cloud-driver/translate.ts`](../../managed-agents-api/cloud-driver/translate.ts)). Revisit if partial-message streaming is needed. |

**Rule:** anything marked DEFER must say *why* and *what would un-defer it*. "Not needed for now" alone is banned (violates the no-YAGNI-on-feature directive).

**规则:** 凡 DEFER 必说明*为何*及*何事解除*。仅「暂时用不上」被禁(违反 no-YAGNI-on-feature 指令)。

```mermaid
graph TD
  S1[S1 identity & native argv<br/>per-session argv builder] --> S2[S2 reawaken lifecycle<br/>needs stable session-id]
  S1 --> S3[S3 config & MCP passthrough<br/>extends the same argv builder]
  S1 --> S4[S4 HTTP MCP face<br/>spawn_peer needs cwd/spawn-mode]
  S3 --> S4
  S3 -.config-dir decision first.-> S2
  S2 -.durable send_and_wait.-> S4
  S4 --> S5[S5 worker identity & peer comms<br/>worker calls the /mcp face]
  S3 --> S5
```

**Read:** S1 is the foundation (the per-session argv builder every other module extends). **S3's config-dir/transcript-persistence decision must land before S2** (S2 reawaken depends on the transcript surviving — they are *not* freely parallel; dashed edge). S4 depends on S1+S3 (spawn_peer 透传) and **benefits from** S2 (a basic `send_and_wait` works without S2; only durability across a long idle gap needs S2 reawaken — soft/dashed edge). S5 sits on top of S4+S3.

**读法:** S1 是地基(其余模块都扩展这个 per-session argv builder)。**S3 的 config-dir/transcript 持久化决策须先于 S2 落地**(S2 唤醒依赖 transcript 存活——二者*非*自由并行;虚线边)。S4 依赖 S1+S3(spawn_peer 透传)、并**受益于** S2(基础 `send_and_wait` 无 S2 也能跑,仅跨长 idle 的耐久性需 S2 唤醒——软/虚线边)。S5 坐在 S4+S3 之上。

**Suggested implementation order / 建议实施顺序:** S1 → S3 (incl. the config-dir decision S2 needs) → S2 → S4 → S5. S1 must land first; S3's config-dir decision gates S2, so S2 is sequenced after S3's relevant part rather than freely parallel.

## 4. Cross-module acceptance table / 跨模块验收总表

Each module owns its detailed criteria; this table is the merged-state checklist the final closeout review (spec-plan-exec §4) verifies against.

每个模块拥有各自的详细标准;本表是最终合并态收尾复审(spec-plan-exec §4)据以核对的清单。

| # | Acceptance (merged state) | Owner |
|---|---|---|
| A1 | A caller can mint a session id, pass it, and the worker spawns with `--session-id <that id>`; the id appears in the session's `system/init`. | S1 |
| A2 | A session's `cwd` and spawn-mode (`same-dir`/`worktree`) are settable per `environment.config`; a `worktree` session lands in its own git worktree of the target repo. | S1 |
| A3 | An idle-reclaimed or restart-orphaned session, on a new inbound event, **reawakens** (native `--resume` if the S2 §0 gate passes, else the S2 Plan-B event-replay) instead of 409/terminated. | S2 |
| A4 | Agent `model` / `system` / `mcp_servers` (stdio **and** http **and** sse) / `skills` / `tools` / plugins + the extended levers (permission-mode, settings, add-dir) are honored per the §2.5 inventory. | S3 |
| A5 | Default is **permissive** (worker inherits server user config, positively probed); an opt-in allowlist knob can restrict, and is documented as off-by-default. | S3 |
| A6 | A co-mounted `/mcp` Streamable-HTTP endpoint exposes `spawn_peer`/`send`/`send_and_wait`/`tail_events`; an independent MCP client drives a full peer turn through it, and a per-client/per-tree spawn quota bounds recursion. | S4 |
| A7 | A spawned worker knows its own session id + who spawned it, can call back into ma-api's `/mcp`, and (cwd→project) auto-joins the intercom mesh (`list`/`send`). | S5 |
| A8 | Every module updates the living docs (ARCHITECTURE / module README / this index) — no mechanism lives only in a commit message. | all |

## 5. Non-goals / 非目标

- **(1) Forging the model/inference channel.** The model channel stays user-owned (`CCM_CLAUDE_ARGV` operator-supplied) — sealed per the roles boundary ([spec 2026-06-27 §1](2026-06-27-restructure-and-maturation.md)). We wire *flags* through, we don't proxy inference.
- **(2) Breaking Role-4 wire fidelity.** The `/v1/*` surface stays SDK-faithful (the `@anthropic-ai/sdk` oracle, [`managed-agents-api/README.md`](../../managed-agents-api/README.md)); native uplift is additive, never a wire divergence.
- **(3) Multi-tenant credential isolation.** Permissive-default means each worker gets the operator's full `~/.claude`; the loopback perimeter (`MA_BIND=127.0.0.1`, [ADR-018](../decisions/2026-06-29-production-hardening.md)) is the boundary. Per-tenant credential scoping is out of scope here (a later spec if needed) — but the opt-in restriction knob (A5) is the hook it would extend.
- **(4) Replacing intercom.** S5 makes workers *join* the existing intercom mesh; it does not reimplement peer coordination.

- **(1) 伪造 model/推理渠道** —— 模型渠道保持用户自管(`CCM_CLAUDE_ARGV` operator 提供),按角色边界封死。我们透传*标志位*,不代理推理。
- **(2) 破坏 Role-4 wire 保真** —— `/v1/*` 面保持对 SDK 忠实(`@anthropic-ai/sdk` oracle);原生提升是增量的,绝不制造 wire 分歧。
- **(3) 多租户凭据隔离** —— 默认宽松意味着每个 worker 拿到 operator 全份 `~/.claude`;loopback 周界(`MA_BIND=127.0.0.1`,[ADR-018](../decisions/2026-06-29-production-hardening.md))是边界。逐租户凭据隔离属域外(需要时另立 spec)——但 opt-in 收紧开关(A5)正是它未来的扩展挂点。
- **(4) 取代 intercom** —— S5 让 worker *加入*既有 intercom mesh,不重造 peer 协调。

## 6. Security note (permissive default) / 安全提示(默认宽松)

Per user decision, defaults are unrestricted (mirroring how `custom_tools` is already passed through by default). This means a worker inherits the operator's credentials/config wholesale. This is acceptable **only** behind the loopback perimeter; do **not** set `MA_BIND=0.0.0.0` without a trusted boundary. The opt-in allowlist (S3 A5) is the mitigation offered — surfaced to the user, not auto-applied.

依用户决定,默认无限制(与 `custom_tools` 已默认透传一致)。这意味着 worker 整份继承 operator 凭据/配置。**仅**在 loopback 周界后可接受;没有可信边界时**绝不**设 `MA_BIND=0.0.0.0`。opt-in 允许清单(S3 A5)是提供的缓解——向用户呈现、不自动施加。

**Footguns beyond the inbound loopback (surfaced, not auto-mitigated — `alert-on-suspicious`):** the loopback perimeter only guards *inbound* connections; the permissive posture opens three *outbound/privilege* footguns the operator must weigh:

**inbound loopback 之外的 footgun(呈现、不自动缓解——`alert-on-suspicious`):** loopback 周界只挡*入站*连接;宽松姿态另开三个*出站/权限* footgun,operator 须自行权衡:

1. **Arbitrary cwd + full credentials (S1+S3).** A caller can point a worker's `cwd` at any host directory and it runs a full-tool `claude` there with the operator's entire `~/.claude`. Mitigation hook: S3 `isolated`/`allowlist` mode + a cwd allowlist (plan-time option).
2. **Outbound MCP URL ≈ SSRF (S3).** An agent's declared **http/sse MCP server URL** is permissive by default — the worker makes outbound requests to an attacker-influenced URL; loopback does not constrain egress. Mitigation hook: `--strict-mcp-config` + an MCP-origin allowlist in restrict mode.
3. **`MA_MCP_TOKEN` inside a model-driven worker (S4+S5).** Injecting the `/mcp` token into a worker grants it full lifecycle control (spawn/drive/interrupt any session) and the token can be exfiltrated via prompt injection. Mitigation hook: per-worker scoped/rotating tokens (S5 open-Q), and the A6q quota to bound blast radius.

These are **not blockers** (the user chose permissive-by-default consciously); they are recorded so the operator sees them and the restriction knobs know what they must be able to close.

这些**不是阻断项**(用户有意识选择默认宽松);记录于此,使 operator 看得见、且收紧开关知道自己必须能关掉什么。
