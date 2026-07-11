> **⚠️ ARCHIVED (2026-07-10) — 历史文档,已被完全兑现。**
> 现状分类:**已兑现**。这份外部审查(对标官方 codex 插件)提出的 P1–P6 + §5 driver-face 建议**已全部实现并交付**——进程组回收、孤儿清扫、容量旋钮、stale-handle 看门狗、auth TTL、codex-PATH 错误、三张委派面(codex-driver 子代理 + codex_delegate + codex_resume),均已 shipped + 对抗复审(见 [CHANGELOG](../../CHANGELOG.md) 的对应里程碑与 [ADR-034](../../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md) 的加固节)。
> **本文不再是「当前如何/为什么」的权威**——现状看 [CHANGELOG](../../CHANGELOG.md)、[ADR-034](../../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md)、以及 [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)(常驻活文档)。正文原样保留,作「当时怎么审的」史料;文中「仍有短板/未覆盖」类判断按发表时点读,多数已不成立。归档流程见 [archive/README.md](README.md)。

---

# REVIEW — codex-subagent

> 一份外部审查意见（送给 codex-subagent / codex-broker 维护者）。
> 审查对象：`plugins/codex-subagent`（vendored from `claude-remote-3rd/codex-broker`）。
> 审查基线：OpenAI 官方 `codex` 插件 `codex@1.0.5`（slash-command + hook + 一次性转发 subagent 架构）。
> 方法：通读本插件全部运行时源码（`codex/*.mjs`、`mcp/*.mjs`、`.mcp.json`、`hooks/hooks.json`、`.claude-plugin/plugin.json`），并与官方插件的 `scripts/lib/{process,job-control,tracked-jobs,broker-lifecycle}.mjs`、`session-lifecycle-hook.mjs`、`commands/cancel.md`、`agents/codex-rescue.md` 逐点对照。
> 结论未采纳项、争议项均在文末「未采纳 / 待定」列出，供你们判断。

---

## 0. TL;DR

这是一次**范式级重写**，不是官方插件的增量改良。它把「让 Claude 用 Codex」从「一次性转发 + slash 命令轮询」重构为「一个 session 级 MCP server，暴露 6 个工具（`codex_start/send/poll/answer/interrupt/stop`）驱动持续、task-scoped、运行中可 steer 的 codex 线程」。

- **它把我们在官方插件里指出的两大结构性问题都正面解决了**：subagent 利用不足（决定性解决）、kill/生命周期缺口（逐条补齐，且修了官方没有的 SIGKILL 兜底与 post-death hang）。
- **工程质量高**：死进程检测、gate 结构化与不悬挂、bounded ring、SIGTERM→SIGKILL 有界升级、vendored drift-guard，都体现了对边界条件的认真处理。
- **仍有可迭代的短板**，最重要的是**进程组回收缺失**（只杀直接子进程，不杀 codex app-server 的孙进程）与**MCP server 被硬杀时的孤儿窄窗口**。
- **一个高价值的架构拓展**：当前只暴露 MCP 工具、在主会话上下文里直驱；若再补一个「driver agent 定义」把这些工具藏到 subagent 后面，可额外拿到**上下文隔离**——这是当前设计唯一没覆盖的使用面。见 §5。

---

## 1. 架构总览 / Architecture

**一张图的心智模型**（三层生命周期，spec §5）：

- **MCP host 进程 = session。** Claude Code 按会话 spawn `mcp/codex-server.mjs`（stdio）。
- **`codex app-server` 子进程 = 共享 plumbing。** 首次 `codex_start` 懒启动，跨 `codex_stop` 存活，仅在 teardown 时回收。
- **一个 handle 的 thread = task-scoped。** `codex_start` 开、`codex_stop` 关；`maxHandles=8` 并发。

**六个工具**（[`mcp/tools.mjs`](mcp/tools.mjs)）驱动 [`mcp/manager.mjs`](mcp/manager.mjs) → [`mcp/handle.mjs`](mcp/handle.mjs) → [`codex/session.mjs`](codex/session.mjs) → [`codex/connection.mjs`](codex/connection.mjs) → [`codex/transport.mjs`](codex/transport.mjs)（spawn 的 JSONL stdio 客户端）。

- `codex_start` — 开线程，返回 `handle` + `thread_id`。
- `codex_send` — idle→`turn/start`，running→mid-turn `turn/steer`。
- `codex_poll` — 抽干助手消息、turn 生命周期、token 压力、requires-action gate（结构化 schema）。
- `codex_answer` — 结构化应答 gate（approve/decline + user-input 多问答）。
- `codex_interrupt` — `turn/interrupt` 取消活跃 turn，不拆线程。
- `codex_stop` — best-effort interrupt + 本地 `closeThread` detach；app-server 存活。

这套「MCP 工具面」相对官方「一次性转发 subagent」的本质差别：**模型在同一对话里反复驱动、可 mid-flight steer、结构化应答 gate**，而不是「派发一次、拿回一段 stdout」。

---

## 2. 亮点 / Strengths（值得保留的设计）

按「解决了什么边界问题」列举，均给出代码位置：

1. **SIGTERM→SIGKILL 有界升级，且 liveness 判据正确。** [`codex/transport.mjs:237-270`](codex/transport.mjs#L237-L270)：`stdin.end()` → SIGTERM → 等 `CLOSE_KILL_ESCALATE_MS`(2s) → 若 `proc.exitCode === null` 则 SIGKILL → 再等 `CLOSE_MAX_WAIT_MS`(5s)。特别正确的一点：注释指出 `proc.killed` 仅由「发过 SIGTERM」即置真、不能当存活判据，改用 `exitCode === null`。**这正是官方插件 `terminateProcessTree` 缺的兜底。**

2. **客户端断连即回收 app-server 子进程，覆盖崩溃场景。** [`mcp/_exit-on-disconnect.mjs`](mcp/_exit-on-disconnect.mjs)：stdio server 是 client-owned，`process.stdin` 的 `end/close/error` + transport `onclose` 任一触发 → `bye()` → `await manager.teardown()` → `connection.close()`（上面的升级杀）→ `process.exit(0)`。并且**刻意把 `bye` 改成 async 且 await teardown 再 exit**（相对 intercom 原版的同步 exit），否则会先退出、把子进程留成孤儿。这比官方「靠 SessionEnd hook（崩溃时不触发）」更稳。

3. **同步死进程标志，避免 post-death 永久 hang。** [`mcp/manager.mjs:65-98`](mcp/manager.mjs#L65-L98)：`client.exitPromise.then(() => connectionDead = true)`，并在每个发 RPC 的工具边界用 `_live()` 守卫。原因是 transport 的 `handleExit` 是 one-shot、**死后永不 reject**（[`codex/transport.mjs:218-227`](codex/transport.mjs#L218-L227)），所以不能依赖 transport 拒绝——必须自己同步标记。这是个不容易想到、但很真实的 hang 隐患修复。

4. **握手与 resume 都有超时，wedged 子进程不 hang boot。** initialize 30s 且超时即 `close()` 子进程再 rethrow（[`codex/transport.mjs:138-154`](codex/transport.mjs#L138-L154)）；`thread/resume` 30s 且失败回滚 Map 注册（[`codex/connection.mjs:108-136`](codex/connection.mjs#L108-L136)）。

5. **Gate 处理健壮：不悬挂、不串号、不 strand。**
   - 稳定 gate id `g<n>`，从不把 raw JSON-RPC id 暴露给模型（[`mcp/handle.mjs:77-93`](mcp/handle.mjs#L77-L93)）。
   - gate map 是「可应答性」的 source of truth，`poll` 每次重挂未答的 open gate，ring 淘汰一份 buffered 拷贝也不会 strand（[`mcp/handle.mjs:119-144`](mcp/handle.mjs#L119-L144)）。
   - gate 超时→安全默认（[`codex/session.mjs:296-313`](codex/session.mjs#L296-L313)），interrupt/close→`_rejectAllGates` 全部安全默认（[`codex/session.mjs:321-328`](codex/session.mjs#L321-L328)），`resolveGate` 对已 self-default 的 gate 返回 `false` 让 `codex_answer` 明确回 `expired`，绝不 silent no-op（[`mcp/handle.mjs:146-157`](mcp/handle.mjs#L146-L157)）。
   - user-input gate 投影出结构化 schema（question ids），支持多问答（[`mcp/handle.mjs:193-201`](mcp/handle.mjs#L193-L201)）。
   - permissions gate 遵循最小权限：approve 只授请求的 profile（[`mcp/handle.mjs:215-217`](mcp/handle.mjs#L215-L217)）。

6. **Bounded ring buffer + 溢出可见。** 未被 poll 的 handle 不会无界增长；drop-oldest 计数，下次 poll 前置 `[dropped N …]` 通知（[`mcp/handle.mjs:95-106`](mcp/handle.mjs#L95-L106)、[`:125-130`](mcp/handle.mjs#L125-L130)）。

7. **非可 steer turn 的正确处理。** compact/review turn 不可 steer 时，`inject` 返回 `INJECT_DEFERRED` 而非报错，避免误报成失败并 no-ack 热循环；错误识别读结构化 `codexErrorInfo` 并保留 message 兜底（[`codex/session.mjs:51-67`](codex/session.mjs#L51-L67)、[`:149-163`](codex/session.mjs#L149-L163)）。

8. **正确的生命周期语义。** `codex_stop` 是 task-scoped 的**本地 detach**，app-server 存活给后续 handle；死连接时跳过会 hang 的 interrupt RPC 只做本地清理（[`mcp/manager.mjs:146-159`](mcp/manager.mjs#L146-L159)）。

9. **供应链卫生。** vendored 9 文件带 provenance banner + drift-guard + `$0` selfcheck（[`README.md`](README.md)、`test-selfcheck.mjs`），在「marketplace 只拷贝插件目录」约束下是务实且负责的做法。

10. **错误大声暴露、不吞。** 每个工具 handler 把 manager 失败转成 `[tool failed] …` 文本而非 hang/swallow（[`mcp/tools.mjs`](mcp/tools.mjs) 全体 handler）。

---

## 3. 与官方 codex 插件的对照：解决了哪些问题

> **来源声明：** 本节及 §4 P1「对照」段对官方 `codex@1.0.5` 的引述（`terminateProcessTree` 用 `kill(-pid)`、SessionEnd hook 5s 超时、`/codex:cancel` 的 `disable-model-invocation` 等）**基于我们此前对官方插件源码的独立审查，非本次针对本仓可复核的结论**；官方源若已迭代，请以其当前实现为准。本节结论用于说明「本插件解决了哪一类问题」，不构成对官方插件现状的断言。

我们此前对官方 `codex@1.0.5` 的两条主要批评，本插件的覆盖情况：

### 3.1 subagent 利用不足 → 决定性解决

官方 `codex-rescue` 是 thin forwarder：只允许一次 `task` 调用、禁止 poll/steer/取结果，后台模式沦为 fire-and-forget，根因是 Claude Agent 工具 one-shot、无法照看同一 job。本插件换用 MCP 工具面，**绕开了 one-shot 限制**：反复 `codex_poll` 增量取、`codex_send` mid-turn steer、`codex_answer` 结构化过 gate，全在同一对话内闭环。

### 3.2 kill / 生命周期缺口 → 逐条补齐

| 官方缺口 | 本插件 | 证据 |
|---|---|---|
| POSIX 只 SIGTERM、无 SIGKILL 兜底 | ✅ 有界升级 SIGTERM→SIGKILL | [`transport.mjs:237-270`](codex/transport.mjs#L237-L270) |
| 崩溃时 SessionEnd 不触发→孤儿 | ✅ stdin 断连即回收（覆盖崩溃） | [`_exit-on-disconnect.mjs`](mcp/_exit-on-disconnect.mjs) |
| SessionEnd hook 5s 超时偏紧 | ✅ 无 SessionEnd hook，自带内部有界（**代价见 P2**：回收唯一路径变为 stdin 断连） | [`hooks/hooks.json`](hooks/hooks.json) 仅 SessionStart |
| 前台 job 无法优雅取消 | ✅ `codex_interrupt` 随时可用 | [`handle.mjs:159-162`](mcp/handle.mjs#L159-L162) |
| 模型不能自主 cancel（`disable-model-invocation`） | ✅ interrupt/stop 是模型自主工具 | 设计使然 |
| 额外：post-death RPC 永久 hang | ✅ `connectionDead` 同步守卫 | [`manager.mjs:73-98`](mcp/manager.mjs#L73-L98) |

---

## 4. 问题与改进建议 / Findings（按优先级）

> 均为「不阻塞当前功能、但值得纳入迭代」的改进；标注严重度与具体修法。

### P1 — 无进程组回收（只杀直接子进程，不杀孙进程）

**现象。** [`codex/transport.mjs:109-114`](codex/transport.mjs#L109-L114) spawn `codex app-server` **未设 `detached:true`**；`close()` 只对 `this.proc` 发信号（[`:250`](codex/transport.mjs#L250)、[`:258`](codex/transport.mjs#L258)），不是进程组 `kill(-pid)`。若 app-server 自身派出会 outlive 它的孙进程（工具 shell/exec 子进程），SIGKILL 掉 app-server **未必回收孙辈**。

**对照。** 官方 `terminateProcessTree` 用 `kill(-pid, "SIGTERM")` 打整组（`scripts/lib/process.mjs`）。**这是本插件相对官方唯一明确退步的一轴。**

**建议。** 二选一：
- (a) spawn 时 `detached:true` 让 app-server 成为进程组组长，`close()` 升级时优先 `process.kill(-proc.pid, sig)`、回退到 `proc.kill(sig)`（注意 detached 后要保证不阻碍父进程退出，stdio 仍是 pipe 无需 unref 也可，但需处理 ESRCH）；或
- (b) 若已实测「codex app-server 在收到 SIGKILL/SIGTERM 时会自行回收其全部子进程」，则维持现状并在代码注释 + 本 REVIEW 里记录这一前置事实依据。**推荐先做 (b) 的实测，据结果决定是否上 (a)。**

### P2 — MCP server 被硬杀时的孤儿窄窗口

**现象。** 回收链完全依赖 stdin 断连触发 `exitOnDisconnect`。若 node/bun MCP server 进程本身被 `SIGKILL`（非 stdin 关闭），`bye()` 不会跑，app-server 子进程被 reparent 到 init（WSL `/init`）成孤儿；且无 pidfile + 无外部清扫器，泄漏的实例不会被后续会话复用/清理（每会话各自 spawn 自己的 app-server）。

**评估。** 窗口窄（正常退出/崩溃都会由 OS 关 stdin，被现有链覆盖），但非零；长期运行的开发机上累积孤儿会吃内存。

**建议。** 轻量兜底：`codex_start` 首次拉起 app-server 后把其 pid 写入 `${CLAUDE_PLUGIN_DATA}/app-server-<session>.pid`；加一个 **SessionStart 清扫**（现成的 [`hooks/hooks.json`](hooks/hooks.json) 已有 SessionStart 钩子，可复用 ensure-deps 那条或并列一条），启动时按 pidfile 探活并回收陈旧 pid（校验进程名含 `codex` 后再杀，避免 pid 复用误杀）。这条 hook 只做 pidfile 杀，成本远低于官方那条会连 socket 的 SessionEnd，不触碰 5s 超时问题。

### P3 — Handle 无人照看时的 unattended turn（操作性 + 与 §5 架构相关）

**现象。** handle 存活于 session 级 manager；若驱动它的模型上下文（或未来把它包起来的 driver subagent）中途消失，handle 仍在，但**无人 `codex_poll` / `codex_answer`** → gate 在 `DEFAULT_GATE_TIMEOUT_MS = 30min`（[`manager.mjs:28`](mcp/manager.mjs#L28)）后 self-default，turn 无人照看地跑（可能计费/改文件）。

**评估。** 非 bug（生命周期语义正确、handle 不丢是特性），但是真实操作风险，尤其在 §5 的「subagent 中转」形态下更突出。

**建议。**
- 文档层：在工具描述 / 未来 driver agent 的 prompt 里明确「留下未 stop 的 handle = 未照看的计费 turn」。
- 可选机制层：给 handle 记 `lastPolledAt`，超过阈值（如 gate 超时的一半）自动 `interrupt` 或发一条 `[stale] N 分钟未 poll` 的 poll 提示，避免静默跑飞。

### P4 — 关键容量常量不可配、且缺临界提示

`maxHandles=8`（[`manager.mjs:29`](mcp/manager.mjs#L29)）、`maxBuffered=1000`（[`handle.mjs:33`](mcp/handle.mjs#L33)）、`gateTimeoutMs=30min`（[`manager.mjs:28`](mcp/manager.mjs#L28)）都是硬常量。默认值合理，但：一个长时间无人 poll 的 turn 可能悄悄丢输出（ring 溢出）或撞 gate 超时。**建议**至少把 `maxHandles` / `gateTimeoutMs` 提升为 `userConfig`（与现有 `RUNTIME` 并列），并在接近 ring 上限时于 poll 里给一条提示（现在只有溢出后才有 `dropped` 通知，是「事后」而非「事前」）。

### P5 — Token 压力可见但需模型主动应对

`autoCompact` 默认 OFF（[`session.mjs:88`](codex/session.mjs#L88)），依赖 app-server 自带自动 compaction；`codex_poll` 会输出 `[tokens] total/window`。设计合理，但意味着**驱动模型必须自己读这个信号并决策**。若你们后续提供 driver agent（§5），其 prompt 应显式包含「见到 token 压力时如何处置」。此为提示，非缺陷。

### P6 — 小项

- **`transport.mjs:29-30` 注释与实现不符（comment rot）。** 注释写「SIGTERM at 50ms」，但 `close()` 实际是**立即**发 SIGTERM（[`:250`](codex/transport.mjs#L250)，无 50ms 延迟；行为本身正确，只是注释过时）。建议改注释。
- **回收链完全依赖 `process.stdin` 事件可靠触发。** `exitOnDisconnect` 挂在 `stdin` 的 `end/close/error` + `transport.onclose` 上；**即便正常退出**，`bye()` 能否跑取决于 SDK 的 `StdioServerTransport` 是否会让 `process.stdin` 的这些事件如期触发（SDK 可能接管/暂停该流）。虽有 `transport.onclose` 兜底，但两条路径同时失效时无第三重防线。**建议**再补一条 backstop（`process.on("SIGTERM"/"beforeExit", …)` 里跑同一个 `bye`），把回收从「双路径」升级为「三路径」。
- **app-server 死亡不主动 reject 已 held 的 gate。** transport 死亡只置 `connectionDead` 标志；已挂起的 gate 要等 `_resetDead`（下次 `codex_start` 才触发）或 30min 超时才清。因 transport 已死、回复本就发不出，**实际无害**，但与 interrupt/close 走 `_rejectAllGates` 的路径不一致；值得记录（可选：`exitPromise` resolve 时顺带 reject 各 session 的 held gate）。
- **`maxHandles` 检查在 `_ensureConnection` 之后**（[`manager.mjs:103-105`](mcp/manager.mjs#L103-L105)）：达上限时仍会先跑连接确保（含首次 spawn app-server）再抛错。轻微，非缺陷。
- **auth 预检每次重连都 spawnSync。** `_ensureConnection` 在死连接 reset 后会再次 `authCheck()`（`codex login status`，[`manager.mjs:37-43`](mcp/manager.mjs#L37-L43)）；轻微阻塞，可接受。可考虑对成功结果做短 TTL 缓存。
- **无 per-turn 看门狗。** 永不 `turn/completed` 的 turn 会让 `activeTurnId` 永久非空；模型可 interrupt，但无自动上界。对交互式工具可接受，记录即可。
- **`.mcp.json` command = `${user_config.RUNTIME}`。** 需 bun/node 在 PATH；若配了 bun 但环境只有 node（或反之）会 spawn 失败。manifest 已注明要求，建议 ensure-deps 或 server 启动时对 RUNTIME 可用性给一条清晰错误。

---

## 5. 拓展思考：把工具藏到「driver agent」后面 / An additional architectural face

**当前设计只覆盖「交互式直驱」这一个面。** 6 个工具直接暴露给调用方模型，运行在**主会话上下文**里——好处是用户可逐轮插话、mid-flight steer；代价是 `codex_poll` 抽出的助手 delta / reasoning / gate schema 全部**堆进主上下文**。这恰是本插件唯一未覆盖的使用面：**上下文隔离**。

**补法（增量、不改现有工具）：在插件里再加一个 `codex-driver` agent 定义**，frontmatter 授予它 `mcp__codex__codex_*` 这 6 个工具。该 subagent 内部跑完整 `start→poll→(send/answer)→…→stop` 循环，只把蒸馏结论回传主会话。机制成立的三个前提均为真：MCP server 是 session 级、subagent 共享同一实例；subagent 能用 MCP 工具；返回值即中转载体。

> **⚠️ 平台前提，需你们人工确认（源码无法自证）。** 本节方案的成立系于两条 Claude Code 平台行为，我们凭对该 harness 的理解陈述，但请在落地前实测：
> 1. **主会话与 Task 派生的 subagent 是否共享同一 stdio MCP server 进程实例**（从而共享 session 级的 `handleId→handle` Map）。这是「持久 handle 续 steer」的硬前提；若每个 subagent 各自 spawn 独立 MCP server，则跨派发续线程不成立，本节需重新设计。
> 2. **标准 Agent/Task 工具是一次性请求→应答、无法向运行中的 subagent 注入新指令。** 下文两条回退即基于此；若你们的 harness 支持向运行中 subagent 发消息，则回退 2 直接可用。

**两种面的取舍（建议两者都提供）：**

| | 直驱（现状） | driver agent 后置（建议新增） |
|---|---|---|
| 定位 | 交互式 co-pilot，用户逐轮可插话 | 有界委派，fire-and-distill |
| 上下文 | 脏输出堆进主会话 | **隔离在 subagent** |
| 用户实时再 steer | ✅ 每轮可 | ❌（见下方两条回退） |
| kill / 生命周期 | 同（绑主会话，不受影响） | 同 |

**one-shot 派发带来的中转粒度限制，及两条回退：**
标准 Agent 工具是一次性请求→应答，派发后主会话/用户**无法向运行中的 subagent 注入新指令**。要找回「实时改口」：
1. **靠持久 handle 重新派发。** manager 的 `handleId→handle` Map 是**会话级、跨多次 subagent 派发存活**的（app-server 是共享 plumbing，`codex_stop` 才拆）。第二次派发时把上次 `handleId` 传进去即可**续同一 codex 线程**——粗粒度再 steer。**这是现成能力，几乎零成本，只需 driver agent 约定回传并接受 handleId。**
2. **换双向消息的 agent-team 形态**（可给运行中 teammate 发消息）才能近实时中转；标准 Task 工具做不到。

**与 P3 的联动：** driver agent 形态会放大「unattended handle」风险——若 driver 被 abort，handle 就没人照看了。建议 driver agent 的收尾契约里强制 `codex_stop`（或把「派发失败/超时后由主会话补一次 stop」写进使用文档）。

**一句话建议：** 交互场景用直驱（保留现状），「去用 codex 把 X 搞定、回来给结论」这类委派用 `codex-driver` agent 包一层，两者共用同一 MCP 后端。这样把当前唯一缺的「上下文隔离」面也补齐。

---

## 6. 迭代优先级建议 / Suggested roadmap

1. **先实测 P1**（app-server 是否自回收孙进程），据结果决定是否上进程组杀——这是唯一相对官方的退步轴，值得先钉死。
2. **P2 pidfile + SessionStart 清扫**（并可一并补 P6 的 stdin-event backstop：给回收链加第三重 `SIGTERM`/`beforeExit` 兜底）：低成本堵住崩溃/硬杀孤儿窄窗口。
3. **§5 新增 `codex-driver` agent 定义**：几乎零成本拿到上下文隔离面（复用持久 handle 做粗粒度续 steer）；同时落地 **P3** 的收尾契约。
4. **P4 容量常量提升为 `userConfig`** + ring 临界事前提示。
5. P5/P6 视需要。

---

## 7. 未采纳 / 待定 / Not adopted & open questions（供你们裁决）

- **是否要进程组杀（P1a）**：取决于 P1b 的实测结论。若 app-server 已保证自回收子进程，则**不建议**引入 `detached` 的复杂度（会牵动父进程退出与 ESRCH 处理）——这属于「无必要的加固」。留给你们用事实拍板。
- **SessionEnd hook**：我们**不建议**照抄官方的 SessionEnd（它有 5s 超时且要连 socket 优雅关，脆）；P2 的 SessionStart pidfile 清扫是更稳的替代。此项是「明确不采纳官方做法」并说明原因。
- **是否放开模型自主 interrupt/stop**：本插件按设计放开（对交互式面正确）。若未来担心模型误 stop 计费 turn，可考虑对 `codex_stop` 加一句「确认无误」的 idempotent 语义，但当前不构成问题，不建议现在加。
- **上下文隔离是否值得**：§5 是增量建议而非缺陷判定；若你们定位就是「交互式 co-pilot」，可只记录不实现。但按「让富上下文自由流动、终端再裁剪」的取向，我们倾向于两面都提供。

---

*本 REVIEW 基于对当前 vendored 源码的通读；如源已在 `codex-broker` 迭代，请以那边为准（本插件是 drift-guarded 拷贝，改动应落在 `codex-broker/src/{codex,mcp}` 再 `sync-core`）。*
