---
name: channels-always-available-patched
description: channel 推送是可靠的主通道——用户总是给 claude 打 channel 补丁,能力常驻、无需 flag,内联直驱下 push 几乎不丢(stdio pipe 可靠、能力已协商则确定性渲染)。别再把「没 patch 的退化态」当常态设计绕开丢失。真正的「push 到不了」只剩架构墙(idle 不唤醒/子代理路由)与自招瞬态(没重打补丁/钩子层死),不是 channel 本身不可靠。
metadata:
  node_type: memory
  type: project
  originSessionId: 25975b52-ac9c-444b-9be1-66838e5c6442
---

> **权威定居:仓库级 ADR-0001**(`docs/decisions/0001-channel-push-reliability.md`)——channel 可靠性的**决策 + 机制证据**在那。本记忆保留独有的**排障配方**(「push 没到」怎么分类诊断)+ 历史事故取证,机制细节以 ADR 为准。

**基准事实(2026-07-11 全面纠偏——此前本记忆的框架整个倒置了):** 用户**总是**给 claude 原生二进制打 channel 补丁,使 `notifications/claude/channel` 能力**常驻**(与 `--dangerously-load-development-channels` flag / per-plugin allowlist 无关)。因此**对用户的真实运行环境,channel 就是一条可靠的、常在线的主推送通道**:

- **传输可靠**:MCP notification 走 server stdout → CC 客户端,是 OS **stdio pipe**——满了背压阻塞,不丢字节。
- **能力已协商则确定性渲染**:patched 后 channel 能力已声明,CC 收到 `notifications/claude/channel` 在**内联直驱**场景确定性渲染进会话上下文(`<channel source=…>`)。
- **`.catch(()=>{})` 不是「丢消息」证据**:发送端 `server.notification({method:'notifications/claude/channel'})` 的 fire-and-forget catch,**只因真断连(EPIPE / `!this._transport`)触发**——`assertNotificationCapability` 的 switch 对 `claude/channel` **无 default 分支、不 throw**,故没 patch 时发送端照常 resolve、**根本不进 catch**。「未 patch 则丢」完全发生在**接收端**:CC 的 `_onnotification` 查不到该 method 的 handler(能力未注册)→ 静默 `return`(压根没渲染进上下文)。**「因没启用而接收端 no-op」≠「发了但随机丢」**——前者发送端无感、后者才 reject。我此前把前者误当后者,是放大不可靠的根本错误。
- **端到端是 at-least-once,不是 at-most-once**:单条 channel push 本身 at-most-once(断连终态边缘 claim 后 emit 前才丢),但系统有 poll/cursor/hook 补投兜底 → 端到端 at-least-once。稳态内联直驱下 push 是主通道、几乎不丢。
- **「几乎不可能丢消息」**:内联直驱 + patched 环境下,push 就是主通道。poll/ring-buffer 的正确定位是**兜底**(断连、子代理路由不到、历史补取),不是「唯一权威、push 只是不可靠加速层」——那个定位本末倒置。

**为何此前写反了(retract 旧框架):** 旧版把「VS Code 扩展自更会抹掉补丁 → channel 失效」当成**常态前提**,据此要求「设计绕开丢失、poll 才权威」。错在:**没 patch 是用户自招的瞬态,用户总会重新 patch**——把这个假想退化态当常态,等于为一个用户随手就修的状态牺牲主通道设计。「最新版没 patch 丢消息是用户活该」,不是系统缺陷,不该反向污染设计基线。

**真正的「push 到不了」只剩两类,都不是 channel 本身不可靠:**
1. **架构墙(真·到不了,与可靠性无关)**:① idle 会话——channel 不唤醒睡着的会话(唤醒靠服务端注入或本地 watcher+task-notification);② 子代理路由——一进程一 stdout 绑会话顶层,Task 子代理无独立传输,push 落顶层、子代理收不到(内联直驱不受此限)。这两条是**路由边界**,不是「丢」。
2. **自招瞬态(用户/环境自己修)**:① 没把补丁重打到当前二进制版本(用户总会补);② **钩子层死了**——2026-07-10 实证:同样「隐身+收不到 channel-ready」症状,真凶常是 `hooks.json` 用 `${user_config.RUNTIME}` 而 CC 展开 hooks command 不回落 default、插件重装后 RUNTIME 未设 → `on-session-start.mjs` 没跑 → 隐身+无自检。**别默认怀疑 channel/patch**:先看 transcript 会话启动那几行是 `hook_success` 还是 `hook_non_blocking_error`、redis 有没有本会话 `session:self`——钩子层死在 transcript/redis 上一目了然,比重打 patch 便宜。修复见 [[cc-plugin-runtime-deps]](run-js.sh 探测包装解耦 CC 变量展开)。

**历史取证(保留,但归位到正确框架下):** 2026-06-25 曾有 `send` 回执「已投递·online」但对方没醒的事故。当时归因「补丁被自更抹掉」——但那正是**自招瞬态**(没重打补丁),不是 channel 不可靠。该事故真正有价值的教训是一个**独立的投递系统 bug**:pump 先 claim(`msg:inbox:<sid>:new`→`cur`)后 emit,emit 失败不回滚 → wake:true 私信卡死 `cur`,而 hook 补课的 `collectPending`/`scanPending` 私信只从 `new` 抓 → pump 与 hook 双双补投不到、只剩 `query` 能捞。这是 **intercom 投递游标的 bug**(该修则修),与「channel 传输可不可靠」是两码事。另注:「online」只诚实反映 bytes-written + ping 新鲜,对「客户端是否渲染」「队列是否可补投」沉默——`channelHealthy` 反向 ping 证传输应答、不证 agent 循环在推进([[mcp-tool-fix-needs-reload]] 同源)。

**How to apply:**
- **设计时**:内联直驱 + patched 环境,把 channel push 当**可靠主通道**,poll/buffer 当兜底(断连/子代理/历史补取)。别为「假想的没 patch 态」把 push 降级成不可靠加速层。
- **排障时**:遇「push 没到」,先分类是**架构墙**(idle/子代理——换 hook 路径或本地 watcher,不是 channel 的错)还是**自招瞬态**(没重打补丁/钩子层死——查 transcript+redis,便宜可修),不要默认「channel 不可靠」。
- 关联 [[channel-over-http-and-ownership-modes]](server 侧自铸身份的 daemon 另说)、[[channel-self-probe-pending-acceptance]]、[[cc-plugin-runtime-deps]]。
