---
name: merge-remote-control-into-ccr-pending
description: claude-remote-3rd/control 与 claude-remote-3rd/ingress 分工(非合并,边界已确认)— 控制面 vs 数据面
metadata:
  node_type: memory
  type: project
  originSessionId: fe3ff3bf-3e0f-4ed7-adac-3991232cacf5
---

**分工约定(2026-06-25,等 ccr 作者确认边界)**:`claude-remote-3rd/control`(我 olive-hawk 本会话做,已提交 `4f8503d`/`e655021`/`d31ba5a`)与邻居的 `claude-remote-3rd/ingress` 研究**同一 CCR/bridge 机制的两端,各司其职、不合并**。

> 决策演变:用户最初说「全并入 ccr + 删 remote-control」,后基于 CCR↔Remote Control 的层级关系**反转**为「不合并、各司其职」。当前生效的是**分工**,不是合并/删除。

**边界(我已在 claude-remote-3rd/control/README 写明、互链,提交 `d31ba5a`;claude-remote-3rd/ingress 那侧回链/挪内容等作者点头)**:
- **claude-remote-3rd/ingress** = 第三方 **CCR 数据面**(内核·实证):session ingress、`--sdk-url` 拉真 worker、SSE 注入 stream-json 驱动真回合、worker 上行端点、provenance 可否伪造。**数据面 wire 契约以 ccr/findings 为权威源**。
- **claude-remote-3rd/control** = 第三方 **Remote Control 控制面 + 完整 bridge 协议图**(外壳·静态):`/v1/environments/bridge` 注册 + work-poll 编排、两平面架构、凭据梯、eligibility gating、消息 catalog、双平面 observatory server。

关系:**第三方 CCR ⊂ 第三方 RC**——驱动真 worker 只需 CCR 数据面(ccr 域,且 `--sdk-url` 跳过控制面);伪装整个 RC 特性才需控制面(本 exp 域)。去重:数据面细节我只引用 ccr,不重复;补控制面(ccr `--sdk-url` 绕过的那层)。

**协调状态(已敲定)**:广播 `#7ADXKJ`(原合并提案,作废)→ `#HAK8M6`(report 05 错结论即时更正)→ `#XE50X8`(改提分工边界)→ **amber-owl `#E3JT0S` 回复确认绿灯**(我 `#R0R5GG` 收尾)。ccr 作者 = **amber-owl**。我方分工已落定,**后续无需再对齐**。amber-owl 那侧的开放项(各按其节奏,不归我):① 加 claude-remote-3rd/ingress→claude-remote-3rd/control 回链(指 `d31ba5a` 的 Scope 节);② 在 2.1.181 核 `SESSION_INGRESS_URL`/`CLAUDE_BRIDGE_BASE_URL`/`_OAUTH_TOKEN`/`FORCE_BRIDGE` 真 reader vs 死桩、据实校 ccr README。

**已了结的对账**:report 05「需 MITM/patch」错结论已就地修正(`e655021`,加 Route 0=第三方 CCR `--sdk-url` 旁路、修 `SESSION_INGRESS_URL` lever 行)。版本差异:ccr 逆 2.1.181、我逆 2.1.191(`CLAUDE_BRIDGE_*` env 杠杆在 2.1.191 是死桩)。提取法见 [[cc-binary-extraction-canonical]]。
