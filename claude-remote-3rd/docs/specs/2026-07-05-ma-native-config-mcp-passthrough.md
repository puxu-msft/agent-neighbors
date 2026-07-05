# Spec S3 — Native config & MCP passthrough
# 规格 S3 —— 原生配置与 MCP 透传

**Status:** Accepted (implemented; [ADR-036](../decisions/2026-07-06-ma-native-s3-config-mcp.md)) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** S1 (per-session argv builder) · **Blocks:** S4/S5 (peer loads project config incl. intercom) · **Decision:** [ADR-036](../decisions/2026-07-06-ma-native-s3-config-mcp.md) · **Convention:** bilingual, English first.

> **Implementation note (2026-07-06).** Implemented in commits `bb4070f..ab60334` and recorded as [ADR-036](../decisions/2026-07-06-ma-native-s3-config-mcp.md). Billed CCM_LIVE probes (real claude 2.1.191) PASS: **A4h** — `--mcp-config` file+url target pinned (an http-MCP tool declared on the agent fires end-to-end); **M1** — `--append-system-prompt` suffices; **A4c** — a custom tool survives a narrow allowlist; and a NEW finding — real claude requires `--session-id` to be a UUID. / **实现注记（2026-07-06）。** 实现于提交 `bb4070f..ab60334`、记录为 [ADR-036](../decisions/2026-07-06-ma-native-s3-config-mcp.md)。Billed CCM_LIVE 探针（真 claude 2.1.191）通过：**A4h**——`--mcp-config` file+url 目标钉定（声明在 agent 上的 http-MCP 工具端到端触发）；**M1**——`--append-system-prompt` 充分；**A4c**——custom tool 熬过窄 allowlist；新发现——真 claude 要求 `--session-id` 是 UUID。

## 1. Goal / 目标

**One line.** Fully wire Claude Code's native configuration surface through the cloud backend — agent `model` / `system` / `tools` / `mcp_servers` (SDK **url** = http/sse, PLUS an accepted non-SDK **stdio** extension — §3.6) + `env.config` `permission_mode` / `add_dirs` / `config_dir` — with a **permissive default** (worker inherits the server's user config, exactly as `custom_tools` is already passed by default) and an **opt-in** restriction (`MA_WORKER_CONFIG_MODE`). Never a subset. (Skills are DEFERRED — §3.6.)

**一句话。** 把 Claude Code 原生的配置面充分接入 cloud 后端——agent `model` / `system` / `tools` / `mcp_servers`(SDK **url** = http/sse,外加一个接受的非-SDK **stdio** 扩展——§3.6)+ `env.config` 的 `permission_mode` / `add_dirs` / `config_dir`——采用**默认宽松**(worker 继承 server 用户配置,正如 `custom_tools` 已默认透传)+ **opt-in** 收紧(`MA_WORKER_CONFIG_MODE`)。绝不做子集。(skills 推迟——§3.6。)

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
| `--model <id>` | agent `model` snapshot (a **required** field, so `--model` is **always** emitted — see §3.6) | already on agent obj |
| `--append-system-prompt <text>` (or `--system-prompt` — pinned in the gate, see §5 note) | agent `system` snapshot | already on agent obj |
| `--mcp-config <json/path>` (+ `--strict-mcp-config` only when restricting) | agent `mcp_servers` — **SDK url-type** (`{name,type:'url',url}` = http/sse) **PLUS an accepted non-SDK stdio-shaped extension** (§3.6) | already on agent obj (`unknown[]`) |
| `--allowedTools` / `--disallowedTools` | **agent `tools` snapshot** — a union of toolset/mcp-toolset/custom-tool config objects, NOT a flat allow/deny list; resolution + the `custom_tools` reconciliation are a plan decision (§3.6, A4c/A4t) | already on agent obj |
| skills | **DEFERRED in S3** (§3.6) — `CustomSkill` needs config-dir materialization, its own design; carried on the snapshot, un-defer as a follow-up | already on agent obj |
| plugins | inherited from config dir (permissive) or explicit | `CLAUDE_CONFIG_DIR` |
| `--permission-mode` / `--dangerously-skip-permissions` | `environment.config.permission_mode?` | new, optional; permissive default may set a non-interactive mode so a headless peer isn't wedged on gates (plan decides the safe default) |
| hooks / `--settings` / `--setting-sources` | inherited from config dir (permissive); opt-in restrict | `CLAUDE_CONFIG_DIR` + optional explicit |
| `--add-dir <dir>` | `environment.config.add_dirs?` | new, optional; extends S1 cwd — a peer often needs sibling dirs |
| `CLAUDE_CONFIG_DIR` | `environment.config.config_dir?` | new, optional |

### 3.6. Source-shape realities (SDK-checked, correcting the earlier draft) / 源形状实况(对 SDK 核实、修订早稿)

The earlier draft over-claimed some source shapes. Verified against `@anthropic-ai/sdk`:

早稿高估了部分源形状。对 `@anthropic-ai/sdk` 核实后:

- **`mcp_servers` is URL-only in the SDK** (`BetaManagedAgentsMCPServerURLDefinition {name; type:'url'; url}`, agents.d.ts:412; session snapshot sessions.d.ts:328) — there is **no** stdio/command shape in the SDK surface. **Decision (user, 2026-07-06):** S3 accepts the SDK **url** type (→ `--mcp-config` http/sse — this fully covers the Q5 "http mcp" goal) **AND** an **accepted non-SDK stdio-shaped extension** (a `{name,type:'stdio',command,args?}`-style element; the field is `unknown[]`, so it's physically expressible). Per the "never a subset" north star, claude's native stdio MCP is thus reachable via the agent field too. **Wire honesty:** a stdio element rides INSIDE the SDK-typed `agent.mcp_servers` array, so it surfaces in the agent + `SessionObj.agent.mcp_servers` responses — a non-SDK element inside an SDK-typed array. Unlike S1's `claude_session_id` (which lived off-wire under `metadata["ma:runtime"]`), this IS a **response-wire deviation** and the ADR records it as such (NOT as "strictly SDK-faithful"). A4 verifies url(http/sse) from the SDK path + stdio from the extension.
- **`tools` is a union of config objects**, each with TWO orthogonal axes: `enabled: boolean` (availability) and `permission_policy: AlwaysAllow | AlwaysAsk` (gate behavior — no deny). §3.6/A4t: `enabled:false → --disallowedTools`; `permission_policy` routes to the GATE axis (`can_use_tool` wire / `--permission-mode`), NOT the tools flags; `--allowedTools` (restrictive allowlist) is emitted ONLY in `allowlist` mode (so the permissive default strips nothing — preserving A5 and `custom_tools`). Plan #2b has the full resolution.
- **`skills` is DEFERRED from S3.** `Array<AnthropicSkill | CustomSkill>`; `CustomSkill` needs materialization into the config dir (its own design, interacts with §4's config_dir). Carried on the snapshot, un-defer as a dedicated follow-up. Do NOT claim skills "honored" in an A4 gate until wired.
- **`--model` is always emitted** (model is a required agent create field, server.ts:297) — so the Regression invariant is "byte-equivalent **except** the always-present `--model <agent model id>`" (§5 Regression is corrected accordingly). This is a real behavior change from S1 HEAD (which let the worker default its model); an agent model id the operator's channel can't serve is a **surfaced footgun** (alert, not blocked — S0 §6).
- **`--fallback-model`** has no SDK source field (`ModelConfig` = `{id, speed}`); dropped from S3, noted here rather than left dangling.

**Note on agent `tools`:** wiring `tools` → `--allowedTools`/`--disallowedTools` must NOT regress the existing `custom_tools`/`acp-custom` sdk-MCP path (§ A4c). Reconcile the two tool surfaces at plan time.

**关于 agent `tools`:** 把 `tools` → `--allowedTools`/`--disallowedTools` 接线**不得**回归既有 `custom_tools`/`acp-custom` sdk-MCP 路径(§ A4c)。两个工具面在 plan 时对账。

### 3.5. MCP exposure layering — PARTIALLY supersedes ADR-022's ceiling / MCP 暴露分层 —— 部分取代 ADR-022 的上限

**User decision (2026-07-06, revising ADR-022).** ADR-022 (2026-06-30) declined raw `mcpServers` passthrough entirely, treating curated named wrappers as a *hard ceiling* — because it did not account for users who genuinely need **low-level passthrough**, and feared exposing a raw, unbounded MCP surface would be unfriendly to higher-level end users. The revised principle: **different abstraction layers suit different users, so raw passthrough IS offered — but a low-level passthrough surface must live on a DIFFERENT MCP server than the high-level curated surface**, never mixed into one. So:

**用户决策(2026-07-06,修订 ADR-022)。** ADR-022(2026-06-30)整体拒绝了裸 `mcpServers` 透传、把精选具名包装定为*硬上限*——因为当时没考虑到确实需要**底层透传**的用户,怕暴露一片裸的、无界的 MCP 面对高层终端用户不友好。修订后的原则:**不同抽象层次适合不同用户,所以底层透传要做——但底层透传面必须与高层精选面分属不同的 MCP server**,绝不混在同一个 server 上。于是:

- **High-level (curated) surface** — the `acp-custom` sdk-type MCP server carrying `custom_tools` / the fs `editor_*` wrappers (ADR-021/022's pattern). **Unchanged; retained.**
- **Low-level (raw) surface** — agent `mcp_servers` forwarded to claude's native `--mcp-config` (stdio/http/sse). This is a **separate** MCP configuration face (claude itself is the MCP client; ma-api only writes the config — so ADR-022's concern (b) "ma-api becomes an MCP client + takes `@modelcontextprotocol/sdk`" does NOT apply, and is not reintroduced). The two surfaces are structurally distinct servers, satisfying the "different MCP server" principle by construction.

- **高层(精选)面** —— 承载 `custom_tools` / fs `editor_*` 包装的 `acp-custom` sdk-type MCP server(ADR-021/022 的范式)。**不变、保留。**
- **底层(裸)面** —— agent `mcp_servers` 透传给 claude 原生 `--mcp-config`(stdio/http/sse)。这是一张**独立**的 MCP 配置面(claude 自己是 MCP client、ma-api 只写配置——故 ADR-022 顾虑 (b)「ma-api 变 MCP client + 纳入 `@modelcontextprotocol/sdk`」**不适用**、不重新引入)。两面天然是不同 server,按构造满足「不同 MCP server」原则。

**S3 records this as a PARTIAL rewrite of ADR-022** (from "hard ceiling, no passthrough" → "layered exposure: curated high-level wrappers + opt-in-permissive low-level passthrough, on separate servers"). The rewrite is scoped to **ma-api's agent-declared `mcp_servers`** only (the field is operator-curated at agent-definition time — a far weaker instance of ADR-022's "a client dumps arbitrary servers via `session/new`" fear). The **acp-adapter's ACP `session/new.mcpServers` stays accepted-and-ignored** — ADR-022(a) for that surface, and (b) entirely (no `@modelcontextprotocol/sdk` client subsystem), still stand. The plan's ADR states this partial carve + the layering invariant.

**S3 以此对 ADR-022 做部分重写**(从「硬上限、不透传」→「分层暴露:高层精选包装 + 默认宽松的底层透传、分属不同 server」)。重写只限 **ma-api 的 agent 声明的 `mcp_servers`**(该字段在 agent 定义期由运维者精选——比 ADR-022 所惧的「client 经 `session/new` 倾倒任意 server」弱得多)。**acp-adapter 的 ACP `session/new.mcpServers` 仍 accepted-and-ignored**——ADR-022(a) 对那条缝、及 (b) 整体(无 `@modelcontextprotocol/sdk` client 子系统)仍成立。plan 的 ADR 陈述这个部分切分 + 分层不变量。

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

- **A4.** Agent `model` / `system` / `mcp_servers` (verify **url/http** from the SDK path **and stdio** from the non-SDK extension, §3.6) are honored by the spawned worker — assert the worker actually loads them (e.g. an http-MCP tool declared on the agent is callable in a turn). Skills are DEFERRED (§3.6), not part of A4. (maps S0 A4)
- **A4t.** Agent `tools` → `--allowedTools`/`--disallowedTools` is honored: a tool disallowed on the agent is **not** callable by the worker; an allowed one is — **and** an emitted `--allowedTools` does NOT strip the `mcp__acp-custom__*` custom tools (A4c). The `tools`-union → flag resolution is a plan decision (§3.6).
- **A4x.** Extended levers wired per the S0 inventory (`--permission-mode`, hooks/settings inheritance, `--add-dir`) are honored — at minimum, a `permission_mode` set to non-interactive lets a headless peer complete a tool-using turn without wedging on a gate.
- **A5.** With no restriction knob set, a worker inherits the server's user config (parity with today's implicit inheritance + the newly-wired agent fields); `MA_WORKER_CONFIG_MODE=allowlist` restricts to the listed set and applies `--strict-mcp-config`. Default-off is documented. **Positive probe (not a negation):** assert a specific operator-side plugin/MCP configured in the server's config dir is **visible and callable** inside a default-mode worker — a partial-inheritance bug must fail this. (maps S0 A5)
- **A4c.** `custom_tools` continues to work unchanged (no regression to the existing `acp-custom` sdk-MCP path) — guarded by a NEW test that sets agent `tools` AND `custom_tools` together (the existing `custom-tool.e2e` uses no `tools`, so it cannot catch an `--allowedTools`-strips-custom-tools regression).
- **A4h.** An **http/url-type** MCP server declared in `mcp_servers` is reachable by the worker — this is the concrete Q5 "http MCP" acceptance and the substrate S4 rides on.
- **Regression.** With no per-session/agent config beyond the required `model`, and `MA_WORKER_CONFIG_MODE` unset (`inherit`), the cloud spawn is byte-equivalent to S1 HEAD **except** the always-emitted `--model <agent model id>` (§3.6) and the inherited config (unchanged). `custom_tools`/`acp-custom` unaffected.

## 6. Test strategy / 测试策略

Behavior-first ([[intercom-test-discipline]]): stand up a throwaway **url(http) MCP server** exposing one tool, declare it on an agent's `mcp_servers`, run a real (`CCM_LIVE`) turn, assert the worker **calls that tool** — the oracle is the tool actually firing, not ma-api echoing config back. Unit-test the argv/env builder's config composition by **properties** (model→`--model`; system→its resolved flag — `--append-system-prompt` vs `--system-prompt` is pinned in the gate, §3.6; `mcp_servers`→the SOURCE-side invariants only, the `--mcp-config` TARGET shape being gate-pending) against an independent expectation; do not byte-pin. Test all three `MA_WORKER_CONFIG_MODE` branches. Verify `--strict-mcp-config` and `--allowedTools` present **only** in allowlist mode.

行为优先([[intercom-test-discipline]]):起一个一次性 **url(http) MCP server** 暴露一个工具、声明在 agent `mcp_servers`、跑真(`CCM_LIVE`)回合、断言 worker **调用了该工具**——oracle 是工具真触发,不是 ma-api 回显配置。argv/env builder 的配置组合按**属性**(model→`--model`;system→其解析出的 flag——`--append-system-prompt` vs `--system-prompt` 在 gate 钉定,§3.6;`mcp_servers`→只测源侧不变量,`--mcp-config` 目标形状 gate-pending)对独立预期单测,不 byte-pin。三种 `MA_WORKER_CONFIG_MODE` 分支全测。验证 `--strict-mcp-config` 与 `--allowedTools` **仅**在 allowlist 模式出现。

## 7. Open questions (for plan) / 待定(留给 plan)

- `mcp_servers` format bridging: MA agent's `mcp_servers` field shape → claude's `--mcp-config` json shape (may need translation; verify against the oracle `.d.ts` and real claude).
- `CLAUDE_CONFIG_DIR` per-session vs per-environment; interplay with S2 (reawaken needs the transcript dir to persist).
- Restriction knob granularity: single `MA_WORKER_CONFIG_MODE` vs separate per-surface knobs (mcp / plugins / tools). Leaning one coarse mode first, per-surface later.
- Model channel boundary (S0 non-goal 1): `--model` selects among the operator's own channel — confirm it doesn't leak into forging inference.

## 8. Living-doc touch on completion / 完成时活文档回写

Update [`managed-agents-api/README.md`](../../managed-agents-api/README.md) (new `MA_WORKER_CONFIG_MODE` env row + agent-config-honored note). New ADR records "honor agent config + permissive default + opt-in restriction" **and PARTIALLY rewrites [ADR-022 form-c-mcp-scope](../decisions/2026-06-30-form-c-mcp-scope.md)** — lifting the "no raw MCP passthrough" ceiling ONLY for ma-api's agent-declared `mcp_servers` (the §3.5 layered exposure), while the acp-adapter's ACP `session/new.mcpServers` stays accepted-and-ignored. The new ADR annotates ADR-022 per the repo's supersede discipline (per-ADR: strike only the now-misleading "deliberate scope ceiling" sentence, preserve the body, keep ADR-021 Accepted, point forward — NOT a whole-file banner), not silently contradict it. (No `docs/ARCHITECTURE.md` exists — README is the living doc.)
