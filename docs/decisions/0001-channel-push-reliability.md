# 0001 — Channel push 是可靠主通道 / Channel push is a reliable primary channel

- 状态 / Status:**Accepted(2026-07-11)** — 用户显式决策。
- 作用域 / Scope:**仓库级(跨支柱)** — 任何使用 `notifications/claude/channel` 推送的插件:`intercom`(顶层插件)、`codex-subagent`,及未来任何 channel-push 特性。
- 关联 / Relates:
  - 落地此决策的 spec:[claude-remote-3rd/docs/spec/2026-07-10-codex-active-messaging.md](../../claude-remote-3rd/docs/spec/2026-07-10-codex-active-messaging.md)(依此翻转可靠性模型)。
  - 被此决策修订框架的旧文:[push+registry spec §2.1/§3](../../claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md)、[ADR-034 amendment](../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md)(其「channel 脆弱 / poll 才权威」表述需按本 ADR 对齐)。
  - 记忆召回钩子(权威定居于本 ADR,记忆留指针):`channels-always-available-patched`(机制事实)、`never-design-around-channel-unreliability`(铁律)。

## Context / 背景

`notifications/claude/channel` 是 CC 与 MCP server 之间由 server 主动发起的推送通道,插件用它把内容实时注入驱动会话的上下文(渲染为 `<channel source=…>`)。

此前团队(含本仓库的记忆与多份 spec)把 channel push 当作**不可靠、会丢消息**的通道来设计:据此加了「poll 才是唯一权威」「push 只是不可靠加速层」「双投去重对账」「at-most-once 丢失兜底」等一系列护栏。

这个判断被证实是**放大的误解**,根因是三重混淆(真 bundle `app.pretty.js` 实证 + 用户澄清):

1. **把接收端 no-op 当成传输丢失。** 传输层是**真 OS stdio 管道**(无界 ReadBuffer 背压拼接、绝不丢字节;写背压时缓冲、drain 后 resolve,只有 EPIPE 断连才 reject)。CC 端一旦注册了 `notifications/claude/channel` handler(经补丁 / allowlist / dev flag),收到即**确定性** schema-parse → 渲染 `<channel>` → enqueue(`priority:"next"`)进会话上下文。所谓「丢」发生在**接收端** `_onnotification`:未注册 handler(未 patch)时静默 `return`——这是「**压根没启用、没投进上下文**」,不是「投出又丢」。

2. **误读发送端 `.catch(()=>{})`。** 发送端 `server.notification({method:'notifications/claude/channel'})` 的 `assertNotificationCapability` switch **无 default 分支、对 `claude/channel` 不 throw**。故没 patch 时发送端**照常 resolve、根本不进 catch**。该 catch **只因真断连(EPIPE / `!this._transport`)触发**,与「有没有 patch」零关系。「因没启用而接收端 no-op」≠「发了但随机丢」。

3. **把用户自己不 patch 的退化选择当成系统常态。** **用户总是给 claude 二进制打 channel 补丁**,能力常驻、无需 `--dangerously-load-development-channels` flag。「最新版没 patch 会丢」是用户自招、随手可修的瞬态,**不是系统缺陷**。把这个退化态当常态、据此牺牲主通道设计,是本末倒置。

## Decision / 决策

**1. channel push 在「内联直驱 + patched + 已连接」下,视为可靠的主交付通道。** 内联场景要把内容实时送达 main 上下文,就直接 push,这就是主路径。
**In inline direct-drive on a patched, connected session, channel push is treated as a reliable primary delivery channel.**

**2. 铁律:绝不基于「channel push 可能丢」设计功能或护栏。**(适用面 = Decision 1:内联直驱 + patched + 已连接;孤立引用本条时须回指该前提,勿泛化到未 patched / 非内联场景。)不加「怕丢」的兜底、降级、双投去重、「poll 才是唯一权威」之类护栏。**channel 的可靠性由用户通过 patch 承担并开启,不是设计要防的风险。**
**Never design features or guardrails around "channel push might drop messages" (within Decision 1's scope: inline direct-drive, patched, connected). Channel reliability is the user's responsibility (they always patch); it is not a risk this codebase guards against.**

**3. poll / ring-buffer / cursor / hook 的定位是「非 push 消费者的存储 + 架构墙兜底」,不是「因 push 会丢的权威兜底」。** 它们服务:(a) 本就不用 push 的消费者(`codex_poll` 直驱、`codex_delegate` 阻塞拉、子代理长轮询、intercom 的 hook 补投);(b) 架构墙(idle 唤醒延迟、子代理路由——push 落顶层子代理收不到);(c) 断连终态边缘与历史补取。端到端系统因这些兜底而是 **at-least-once**,但那**不**改变「push 是主、poll 是辅」的定位。

## Consequences / 影响

- **codex-subagent** 的 `codex-active-messaging` spec 依此:push 带正文直接可靠送达 main;buffer 只为非 push 消费者存储,不作「怕丢」兜底;撤回 seq 双投对账。
- **codex-subagent 活文档对齐(须改)**:`plugins/codex-subagent/docs/ARCHITECTURE.md` §push(约 lines 40-45)现有「push 是 best-effort 加速层」「规避 channel at-most-once 丢失」「CC 自更抹 flag 故 **push 永远是加速层、非可靠通道**」——**最后一句与本 ADR 标题正面冲突**(它把「自更抹 flag 的退化态」当常态,正是 §Context #3 否定的),须按本 ADR 改为「push 是可靠主通道;buffer/poll 服务非 push 消费者与路由墙」。由 codex-active-messaging spec 的收尾交付物追踪(其 §5「更新 codex ARCHITECTURE/CHANGELOG/ROADMAP 中任何『channel 脆弱/poll 才权威』旧表述」)。
- **intercom**:channel push 是实时 wake 主通道;hook + cursor 补投是**非 push 消费者/架构墙**兜底(idle 会话、断连边缘),不是「channel 不可靠」的证据。任何「channel 脆弱」措辞按本 ADR 对齐。
- **旧文对齐**:push+registry spec §2.1/§3、ADR-034 amendment 的动机表述是「push=nudge、poll=payload、best-effort accelerator NOT a replacement」——本 ADR 澄清该 best-effort 的正确理由不是「channel 会丢」,而是「push 是主通道 + buffer 服务非 push 消费者」;物理机制(nudge vs body)由 spec 另行推翻。(「poll 才是唯一权威」是 codex-active-messaging **v2** 已撤回的措辞,不挂在这两份文档上。)其配套 [push-registry plan](../../claude-remote-3rd/docs/plans/2026-07-10-codex-subagent-push-registry-plan.md) 同类「at-most-once/sticky-positive 脆弱」表述随 spec 更新一并对齐。
- **真实残留的「push 到不了」**(与「不可靠」剥离清楚):① 未 patch/未过 allowlist(用户选择,非缺陷);② 断连终态边缘(会话正在退出,投递无意义);③ 子代理路由(一进程一 stdout 绑顶层,架构性,非丢失);④ idle 唤醒延迟(条目已 enqueue、留队列待下轮,是延迟非丢失)。四者都不是稳态内联直驱要防的风险。

## Evidence / 证据(真 bundle 实测,`refs/claude-code-2.1.206/app.pretty.js`;发送端为标准 MCP SDK 行为,以该 bundle 内的 SDK 副本作 oracle——插件 server 跑的是同一份 SDK)

- 传输:`ReadBuffer`(`OAr.append`)无界 `Buffer.concat` 绝不丢字节(注:另有个 32MB 上限的 `wEr` 是**子进程输出**缓冲、与 MCP transport 无关,勿混)。StdioServerTransport `send` **无 reject 路径**(`write()` 返 true 即 resolve、否则等 `drain` resolve)。
- 接收派发 `_onnotification`:无 handler 则静默 `return`(未 patch 的唯一「丢」点,在接收端 = 压根没投进上下文)。
- 发送端 `notification()`:先 `if(!this._transport) throw "Not connected"`(同步抛),再 `assertNotificationCapability`——其 switch **无 default 分支、对 `claude/channel` 不 throw**,故没 patch 也不 reject。因此发送端 fire-and-forget 的 `.catch` **只因断连触发**(未连接 / 写入已断的流),与「有没有 patch」零关系。
- 注册:**两道独立门都须过**才注册 handler——① capability 门 `tor`(server 未声明 `capabilities.experimental["claude/channel"]` → skip;声明 → 可注册);② 独立的 allowlist / `--channels` / dev-flag 门(不在 `tor` 内)。过门后连接时自动 `setNotificationHandler` + 恒渲染 `<channel>`。
- dev flag `--dangerously-load-development-channels` 在 2.1.206 仍被接受(仅 `.hideHelp()`);用户补丁使能力常驻、与 flag 无关。

## Status note / 稳定性

首条仓库级 ADR。此决策**几乎仅随用户决策改变**,修订它须经用户明确同意。反复修订即标记该判断不稳定——目前判断有真 bundle 硬证据支撑,视为可信地基。
