# codex-broker — 实现计划（已完成，时点快照）

> ⚠️ **已完成的时点快照，仅供溯源。** 本 plan 描述的机制**已全部实现并真机验证**（transport/bus/relationship 三轴、subagent 双向 SendMessage、`turn/steer` mid-turn 注入）。当前"如何/为什么"的权威是常驻活文档：
> - [ADR-027 — 传输为 app-server 非 ACP](../decisions/2026-07-04-codex-broker-transport.md)
> - [codex-broker/README.md](../../codex-broker/README.md)（三正交轴 + 布局 + 运行验证）
> - [CHANGELOG](../../CHANGELOG.md) 2026-07-04 条目
>
> 提交链 e212ef3→96fa798；58 checks selfcheck 绿；billed E2E 通过；收尾对抗复审两轮双边闭环。
> **"未做"一节列的多 session 池化 / thread/resume / peer 模式是后续增强目标**，见新的增强 plan。

---

# codex-broker — 计划

## Context（为什么做、要什么结果）

用户要在本仓内实现一个 **Codex broker**，让 Claude 能像对待 subagent 那样驾驭 Codex，**双方运行中可互相 SendMessage**（父子式双向 steering）。这是 intercom（Claude↔Claude peer 协作）在跨 runtime 方向的延伸，但**必须自成一体、不与 intercom/neighbors 绑死**。

关键决策（四轮探查 + source-verified 实测锁定）：落点 `claude-remote-3rd/codex-broker/`（独立 Bun 模块）；传输直连 `codex app-server` JSON-RPC（ACP 经实测丢 15 类事件+降 7 类+无 turn/steer 被淘汰）；三条正交轴（transport driver / bus adapter / relationship mode）；第一场景 subagent-SendMessage 住 relationship 层、不污染核心。

## 三条正交轴
- **transport driver** `src/codex/`：直连 app-server（本期）/ ACP、别的 runtime（未来）
- **bus adapter** `src/bus/`：intercom-Redis（本期）/ managed-agents、直连父通道（未来）
- **relationship mode** `src/relationship/`：subagent（本期）/ peer 对等、群聊、managed-agents driver（未来）

## 分阶段（每阶段落绿即 pathspec 提交）
- **Phase 0** 传输真值探针（免费）：generate-schema 拿 turn/steer + 5 类 server-request 精确契约；两个 go/no-go 门全过。
- **Phase 1** CORE：transport（vendored app-server client + experimentalApi + server-request 应答 + turn/steer）+ protocol + events（agent-neutral requires-action）+ session（held-gate + timeout + reject-all）。
- **Phase 2** bus：port + InMemoryBus + intercom adapter（合成 codex-<ulid> sid、同 namespace、逐条 claim = at-least-once）。
- **Phase 3** relationship：subagent（单父绑定 + gate 往返 expects_reply）+ broker + bin（auth/namespace fail-fast）+ billed e2e。
- **Phase 4** 文档：README + ADR-027 + docs/decisions 索引 + 顶层 README 模块表 + CHANGELOG。

## 验证
无计费 selfcheck（协议/session/bus/relationship 四层）+ billed e2e（真 codex turn + mid-turn steer）+ Redis-gated intercom roundtrip。

## 已实现状态（归档时补记）
全部落地并真机验证：billed E2E 通过（父 SendMessage→turn/start、运行中 turn/steer、输出经 bus 回流）；58 checks selfcheck 绿；收尾对抗复审两轮双边闭环（C1 gate 关联真 wire 修复等 5+2 findings 全闭）。提交链 e212ef3→96fa798。

## 未做（留接缝，见后续增强 plan）
- ACP driver（被丢失判据淘汰，接口预留）
- managed-agents-api 第三种 driver
- **多 session 池化 + thread/resume + peer 对等模式**（下一步增强目标）
- 人类共驾（remote-control --remote）
