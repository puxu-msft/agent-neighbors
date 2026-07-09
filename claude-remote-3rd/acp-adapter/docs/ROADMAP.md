# Roadmap — claude-acp / 路线图

Where the product is and what's next, in present tense. This is the **milestone view**: what has shipped, what's in flight, what's deferred. The three sibling docs carry the other axes — [`CHANGELOG.md`](CHANGELOG.md) is the **dated history** (when each landed, with commit anchors), [`overview-plan.md`](overview-plan.md) is the **per-stage implementation plan** (how each is built), and [`deferred-backlog.md`](deferred-backlog.md) is the **registry of optional follow-ups + future features**.

产品当前处于哪里、下一步做什么，用现在时描述。这是**里程碑视图**：什么已交付、什么在途、什么被推迟。三份姊妹文档承载其它维度——[`CHANGELOG.md`](CHANGELOG.md) 是**带日期的历史**（各项何时落地，附 commit 锚点），[`overview-plan.md`](overview-plan.md) 是**per-stage 实现计划**（各项怎么造），[`deferred-backlog.md`](deferred-backlog.md) 是**可选跟进项 + 未来特性的登记处**。

## Shipped / 已交付

**v1 — the faithful adapter** is feature-complete: a forked, deterministic SDK-message→ACP reducer with the Claude-specific `_meta` enrichment the stock adapter drops, a typed reference client helper, neutral-client compatibility, a build-version drift guard, and `bunx` packaging.

**v1——忠实适配器**功能完备：一个 fork 出来的、确定性的 SDK-message→ACP reducer，带官方丢弃的 Claude 专有 `_meta` 增强信息、一个带类型的参考客户端辅助库、中立客户端兼容、构建版本漂移守护，以及 `bunx` 打包。

**v2 surfaces** — the operator/governance product sharing the v1 engine — are in, save the deeper governance tiers (see *Next*).

**v2 的各个面**——与 v1 引擎共享的运维/治理产品——除更深的治理层外均已具备（见*下一步*）。

| Milestone | What it delivers | Stage | Since | Detail |
|---|---|---|---|---|
| Faithful adapter (v1) | forked reducer + `_meta` enrichment + reference helper + drift guard + `bunx` | 0–3, 8 | 2026-06 | [`overview-plan.md`](overview-plan.md), [`enrichment-encoding.md`](enrichment-encoding.md) |
| Structured content | per-tool `tool_use_result` under `_meta` + native ACP ContentBlocks (image/resource/console) | 3.1/3.2 | 2026-06→07 | [`structured-content/as-built.md`](structured-content/as-built.md) |
| Subagent transparency | Task subagent inner-call tagging + `task_notification` | gap-5 | 2026-06 | [`CHANGELOG.md`](CHANGELOG.md) |
| Rewind / fork-by-message | `session/fork`, fork-at-message, `session/load` replay, in-place rewind | gap-8 | 2026-06-26 | [`rewind-fork/as-built.md`](rewind-fork/as-built.md) |
| Managed-Agents backend (Form C) | execute via self-hosted `/v1/sessions` behind a `Driver` seam | drivers | 2026-06-30 | [`managed-agents-and-acp.md`](managed-agents-and-acp.md) |
| Long-lived per-session query | one long-lived `query()` per session (the v2 server foundation) | — | 2026-06→07 | [`long-lived-query/plan.md`](long-lived-query/plan.md) |
| Steering / setModel / interrupt | in-flight steer/queue, mid-session model switch, forced interrupt | Phase E | 2026-07-07 | [`steering-setmodel/as-built.md`](steering-setmodel/as-built.md) |
| Server mode (WS / HTTP) | multi-connection listener at transport parity + bearer auth + isolation | 7 | 2026-07-07 | [`ws-http-server/plan.md`](ws-http-server/plan.md) §7 |
| Governance telemetry (slice 1) | async capability-tiered pipeline + content-free per-turn telemetry sink | 4 (slice) | 2026-07-07 | [`governance/design.md`](governance/design.md) |
| Built-in web search | in-process `web_search` tool + `external` MCP passthrough | — | 2026-07-08 | [`web-search/design.md`](web-search/design.md) |
| Form-B stream-json shim | below-SDK tap (`CLAUDE_CODE_EXECUTABLE` + in-process), enforce-ready seams | 6 | 2026-07-08 | [`form-b-shim/design.md`](form-b-shim/design.md) |

## Next / 下一步

The remaining v2 work is the **deeper governance tiers** — the enforcement that the telemetry pipeline and the Form-B tap left enforce-ready seams for:

v2 尚余的是**更深的治理层**——遥测流水线与 Form-B 抓取已为其留出 enforce-ready 接缝的那部分强制执行能力：

- **Governance: permission policy, budget, redaction (Stage 5).** Policy over `request_permission` (matchers, path sandbox, secret-scrub, `reject_always`, auto-decide) + per-session/user budget caps + redaction/DLP. Redaction must land with/before any persistent audit sink (never a stage of plaintext-secret audit).
- **Append-only / hash-chained audit (Stage 4 remainder).** The telemetry sink shipped; the tamper-evident at-rest audit log did not.

- **治理：权限策略、预算、脱敏（Stage 5）。** 对 `request_permission` 的策略（matcher、路径沙箱、密钥擦除、`reject_always`、自动裁决）+ 按会话/用户的预算上限 + 脱敏/DLP。脱敏必须与任何持久化审计汇聚同时或更早落地（绝不搞明文密钥审计这种阶段）。
- **append-only/哈希链审计（Stage 4 余量）。** 遥测汇聚已交付；防篡改的落盘审计日志尚未。

Optional follow-ups (test hardening, hygiene, a stock-compatible output mode, and per-feature deferred sub-items) live in [`deferred-backlog.md`](deferred-backlog.md) — none blocks the above.

可选跟进项（测试加固、清洁化、一个 stock-compatible 输出模式，以及各特性的推迟子项）都在 [`deferred-backlog.md`](deferred-backlog.md)——都不阻塞上述工作。
