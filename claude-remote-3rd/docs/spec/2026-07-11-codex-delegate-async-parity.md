# Spec — codex_delegate 异步能力 + Agent 家族对等 / codex_delegate async parity

- **状态**: Draft v2（已过对抗 + 最优性双复审，采纳收缩工具面；待用户审）
- **日期**: 2026-07-11
- **面**: codex-broker MCP 面（source of truth）→ vendored 进 `plugins/codex-subagent`
- **相关**: [ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md) · [§5 driver-face spec](2026-07-07-codex-driver-face.md) · [active-messaging spec](2026-07-10-codex-active-messaging.md) · [ADR-0001 channel-push-reliability](../../../docs/decisions/0001-channel-push-reliability.md)

---

## 1. 问题与意图 / Problem & intent

### 1.1 现状

`codex_delegate` 当前是**纯同步、一次性、无异步能力**的委派面（[manager.mjs `delegate()`](../../codex-broker/src/mcp/manager.mjs)）：

- `await session.waitForIdle(turnId, {timeoutMs})` 一路阻塞到 turn 完成或超时才返回。
- 完成后 `finally` 里 `this.stop(handleId)` 丢弃线程 —— 连 handle 都不留，不可续期。
- 内部强制 `push:false`（同步阻塞不需要 push）。
- 用一个**局部闭包**攒 `messages/errors/tokens/gatesDeclined`（`onEvent` 订阅在函数作用域内）—— 脱离等待即丢，无法「事后接续」。

它买到**上下文隔离**（只回 codex 终帖，屏蔽中间 reasoning/gate 噪声），代价是发起即须原地干等到底、中途无法脱离、事后无法接续。

### 1.2 意图

给 codex-subagent 补齐 **Claude Code 完整 Agent 家族对等**，**保留同步阻塞为默认、行为向后兼容**：

| Claude Code | codex-subagent 现状 | 本 spec 交付 |
|---|---|---|
| `Agent(background=false)` 阻塞 | ✅ `codex_delegate` 阻塞 | 保留（默认不变） |
| `Agent(background=true)` spawn | ❌ 无 | ✅ `codex_delegate({background:true})` |
| `TaskOutput(id, block, timeout)` 有界重挂 | ❌ 无 | ✅ **新工具 `codex_await(handle, attach_timeout_ms)`** |
| `SendMessage` 向已启动 agent 发消息 | 部分 | ✅ 留活 delegate handle + `codex_send`（原始）/ `codex_send`+`codex_await`（隔离蒸馏续期） |
| `SendMessage` **不唤醒**未启动会话 | ✅ `_live()` 已天然报错 | 仅澄清错误信息 |

四项新异步能力：**① 异步 spawn · ② 同步转异步临时挂起 · ③ 事后重挂唤醒 · ④ 留活续期。**

### 1.3 工具面决策（收缩 —— 采纳最优性复审）

对等表里**「有界阻塞等待」只有 `TaskOutput` 一个原语**；Agent 只有 `background` 布尔（全阻塞 vs spawn）。故：

- **`codex_delegate` 只增三个语义单一的参数**：`background` / `keep_alive` / `label`。**不引入** `attach_timeout_ms`、也**不引入** `handle` 续期参数（它们在对等表无原语对应，是便利压缩，且会让 delegate 背上四模式参数矩阵 + 两个反向 timeout + 两处重复软 race）。
- **「有界阻塞 + 蒸馏重读」全部归新工具 `codex_await`**（TaskOutput 对等）。
- 四能力的用户面表达（正是 Agent spawn → TaskOutput block → SendMessage 的惯用法）：
  - ① spawn = `codex_delegate({background:true})`
  - ② 挂起 = `codex_delegate({background:true})` + `codex_await(handle, N)`
  - ③ 重挂 = `codex_await(handle, N)`（可反复）
  - ④ 隔离续期 = `codex_send(handle, prompt)` + `codex_await(handle)`
- 代价（诚实记录）：挂起/续期从一次调用变两次；常见一次性阻塞 delegate 逐字节不变。未采纳的「富参数单调用」见 §7。

---

## 2. 核心机制 / Core mechanisms

### 2.1 蒸馏累积器上移到 handle，收敛为单订阅者（使能重构）

**唯一实质重构，且被对抗复审确认非过度工程**（局部闭包无法跨背景存活，「从 turn 开始的完整终帖」重挂需要它）。要点：

- 蒸馏累积器（`messages` 全量无界 + `errors` + `tokens` + `gatesDeclined` 标量）挂到 **handle** 上，随 handle 存活、跨 attach/detach/多轮。
- **单订阅者**：折进 handle 现有的 `_onEvent`（挨着 ring buffer 写），**不**新开第三个 `session.onEvent`；**删掉** `delegate()` 的局部闭包（否则又攒两份）。
- **按 handle 血统定类型（Option A —— 双复审共识，见 §2.6 不变量）**：一个 **immutable 的 per-handle `distillHandle` 标记**在 handle 诞生时定死 —— **delegate 生 = distill handle，`codex_start` 生 = raw handle**。distill handle 的**每一个 turn**（无论由 `delegate` 还是 `codex_send` 续期触发）turn-start 时**自动 arm 累积器**（清空 + 订阅），`TURN_COMPLETED` 时**定型快照**（保留供后续 `codex_await` 抽取，非清空）。raw handle 永不 arm、永不蒸馏。
- **无 per-turn `distillArmed` 触发歧义**：arm 与否**只由血统决定**（distill handle 的每个 turn 都 arm），不由「哪个动词起的 turn」或「调用者意图」决定 —— 因为 send 时无法预知调用者接下来 `codex_await` 还是 `codex_poll`。这消解了 v2 里 §1.3/AC4 与旧 §2.4 的矛盾。
- ring buffer 与累积器分工：**raw handle** 走 ring buffer（`codex_poll`）；**distill handle** 走累积器（`codex_await`），其 raw 中间输出**不经 poll 暴露**（保隔离不变量，§2.6）。故 distill handle 无需 populate ring buffer（plan 可省），且 `codex_poll` 不是它的交付路径。

### 2.2 两个超时，归属分离（H1 修正 —— 私有监听器，绝不建 `_idleWaiter`）

- **`attach_timeout_ms`**（仅 `codex_await` 与 background 转换点用）：本次愿阻塞多久。到点 turn 未完成 → **不 interrupt**，返回 `status:"running"`。
- **`timeout_ms`**（仅 `codex_delegate` 用）：turn 墙钟硬上界 / app-server-death 兜底。到点有界 interrupt + 推超时帧。

**H1 关键约束**：attach/background 的等待**一律用私有 `TURN_COMPLETED` 监听器**（`session.onEvent` + attach 计时器 race），**绝不调 `waitForIdle` 参与 race** —— 因为 `waitForIdle` 的 timer 非 unref、失败即 reject，被 race 放弃的 waiter 会滞留 `_idleWaiters`，`codex_stop`→`session.close()` reject 它时产生 unhandledRejection。私有监听器不建 `_idleWaiter`，无此泄漏。同步阻塞 delegate 仍可用 `waitForIdle`（它被真正 await，无泄漏）。

### 2.3 背景交付：仅内联顶层可达，嵌套调用用 `codex_await`（H2 修正）

背景 handle 仍 `push:false`（不推流式中间噪声）。delegate 挂**私有 `TURN_COMPLETED` 监听器**，完成时经 `manager.notify` seam 推**一条蒸馏完成帧**：

```
[codex <handle> done] <合并终帖>
[delegate] status=<s> thread=<tid> tokens=<t>/<cw> gates-auto-declined=<n>
```

**H2 硬约束（路由墙，ARCHITECTURE §4 LIVE-CONFIRMED + 记忆 subagent-shares-session-mcp-server）**：`codex_delegate` 是 subagent-callable 面。server 一进程一 stdout 绑会话顶层 → **背景完成 push 只落顶层会话，到不了发起它的 Task 子代理，还会污染无关主会话**。故 spec 明定：

- 背景完成 push **仅对内联顶层调用有效**。
- **嵌套 / 子代理调用者**（codex-driver 等）应对背景 handle 用 `codex_await` **拉取**（可靠、任何位置可用），而非依赖 push。工具描述明写此限。
- 与原 `push:false`「勿污染顶层」决定（M2）调和：背景完成帧是**单帧蒸馏结果**（非流式噪声），仅顶层内联发起者受益；子代理场景走 `codex_await`，不发 push。

### 2.4 gate auto-decline 贯穿 distill handle 的每个 turn（H4 修正）

看门狗 tier-1（`hasGate && unattended`）**不豁免 keepAlive**（仅 tier-2 runaway 豁免，源码 [handle.mjs:378,385](../../codex-broker/src/mcp/handle.mjs) 已核）。背景 turn 天然无人照看，若 gate 期间无人 decline，`stalePollMs` 后 tier-1 会 `rejectOpenGates()+interrupt()` **杀掉背景 job**。故：

- gate auto-decline **随 distill handle 的每个 armed turn 存活整个 turn**（含 `codex_send` 续期起的蒸馏 turn，不随阻塞调用者离开而 detach）。
- 载荷约束（不变量，§2.6）：`distill handle 的 turn ⟹ 累积 arm + decline 活跃 ⟹ tier-1 永不对该 handle 触发`。
- **无「交互式驱动 distill handle」例外**（Option A）：distill handle 是 pre-authorized 非交互型，`codex_send` 续期也是蒸馏 turn（auto-decline）。**要交互答 gate 用 `codex_answer`？开一个 `codex_start` 的 raw handle** —— 一个 handle 不兼两型。（v2 旧文此处的「keep_alive distill handle 被 codex_send 交互驱动、distillArmed=false」反向保护例子是 vestigial，与 AC4 相悖，已删。）

### 2.5 留活 / 背景 handle 不自动 stop + 连接死兜底（H3 修正）

- `background:true` 或 `keep_alive:true` → 返回 handle 后**不 stop**，设 `keepAlive`（防看门狗 runaway reap）。
- 默认（`background:false && keep_alive:false`）→ 阻塞返回终帖后 stop，**今日行为等价**。
- **背景 death-backstop timer**（H3）：`setTimeout(timeout_ms)` 到点 →（a）**先查 `connectionDead`**；（b）用 handle 的 **2s 有界 interrupt**（`_interruptWithTimeout`，死 transport 不挂起）；（c）推死亡/超时完成帧，**绝不搁浅调用者**。
- **连接死于背景期**（H3）：`TURN_COMPLETED` 永不到、私有监听器不触发 → 死检测路径（`connectionDead` 置位处）须**主动 reject/收束 distill handle 的背景监听器 + 推死亡帧**。
- `codex_stop` / `teardown`（M3）：背景 timer 与私有监听器**注册在 handle 上**，`stop()`/`teardown()` 清理它们（否则 timer later 对已删 handle interrupt、监听器闭包泄漏）。
- **MAX_HANDLES 背景泄漏**（M6，承认的 parity 代价）：completed-but-un-awaited/un-stopped 背景 handle（keepAlive 豁免 idle-reap）永占槽，8 个即塞满。完成帧尾注 `codex_stop` 提醒是主要 backstop；另评估「已 await 过一次的 completed 背景 handle 转为 reap-eligible」（交 plan 定）。

### 2.6 raw / distill handle 类型不变量（Option A，双复审共识）

一个 handle 的类型在诞生时定死、不可变，杜绝「一个 handle 兼两型」的歧义：

| | **raw handle**（`codex_start` 生） | **distill handle**（`codex_delegate` 生） |
|---|---|---|
| 交付路径 | ring buffer → `codex_poll` | 累积器 → `codex_await` |
| turn 累积 | 从不 | 每个 turn 自动 arm（含 `codex_send` 续期） |
| gate | 交互 `codex_answer` | 每个 turn auto-decline（pre-authorized 非交互） |
| push | per-agentMessage 流式（`push` 旋钮） | 仅背景完成单帧（§2.3） |
| 续期 | `codex_send` + `codex_poll` | `codex_send` + `codex_await` |

要在一个持久 codex 线程上**又蒸馏又交互**？开两个 handle（或用 `codex_resume` 换型重挂）—— 不把类型压进一个 handle。此不变量加固 §7 的 raw/distill 缝，并使 §2.1 的 arm 触发器**无歧义**（只看血统）。

---

## 3. 工具面变更 / Tool surface

### 3.1 `codex_delegate` — 仅新增三参

| 参数 | 类型 | 语义 |
|---|---|---|
| `background` | bool，默认 false | true = 立即返回 `{handle, thread_id, status:"running"}`，挂私有完成监听器 + 装 `timeout_ms` death timer，完成时推蒸馏完成帧（仅内联顶层可达，见 §2.3）。隐含 keep_alive。 |
| `keep_alive` | bool，默认 false | 阻塞模式下 true = 返回终帖后不 stop、留活 handle 供续期。 |
| `label` | string，可选 | 透传 `start`，进 durable registry、可跨重启 `codex_resume`。 |

`timeout_ms` 语义收窄为 turn 硬上界 / death 兜底（不再兼 attach 窗口）。**不加** `attach_timeout_ms` / `handle`（见 §1.3、§7）。

**返回形状**（`tools.mjs` handler 须分支渲染，L1）：
- 阻塞跑完 → `{text, status:"completed"|"completed-with-errors"|"timeout"|"error", thread_id, tokens, gates_declined, errors, handle?}`（`handle` 仅 keep_alive 时带）。
- background:true → `{handle, thread_id, status:"running"}`（handler 渲染 running 分支，不误显「no assistant message」）。

### 3.2 `codex_await` — 新工具（TaskOutput 对等）

```
codex_await(handle, attach_timeout_ms?)
```

对一个 **distill handle**（在飞 / 背景 / 已完成，§2.6）**再阻塞**一段（私有监听器 race，§2.2）：

- 窗口内完成 → 抽定型累积器蒸馏终帖返回 `{text, status:"completed"…}`。
- 窗口内未完成 → `{handle, status:"running"}`，可反复重挂。
- handle 已完成且有定型快照 → 立即返回该快照（miss-the-edge 保护）。
- **连接死**（M4）→ 像 `poll()` 容忍死亡：返回**已攒 partial 快照** + `status` 标注死亡（不经 `_live()` 抛错吞掉 partial）。
- handle 未知 / 已 stop / **raw handle**（`codex_start` 生，§2.6）→ 报清晰错误（raw handle 指路 `codex_poll`）。判据是 handle 血统（`distillHandle` 标记），非 per-turn 状态 —— 故对一个**已完成、turn 间**的 distill handle 仍正常返回定型快照（不误判为 raw）。

### 3.3 `codex_send` — 澄清「不复活」+ 续期按血统蒸馏

**「不复活」是零逻辑改动**（纯错误信息）：`_live()` 已对死/未启动 handle 抛错，仅把信息写清：

> `codex_send: handle X 不是活动 handle（从未启动 / 已 stop / 已被回收）。codex_send 绝不启动会话 —— 用 codex_start 新开，或 codex_send 到活 handle；重挂持久线程用 codex_resume。`

职责分离：`codex_send`（发消息到活 handle，不复活） vs `codex_resume`（显式持久复活）。

**续期蒸馏靠 handle 血统、非 send 工具逻辑**（§2.6）：`codex_send` 的**工具 handler 不变**（仍 `manager.send` → `handle.send`）；是 **distill handle 的 turn-start 自动 arm 累积器 + auto-decline**（§2.1），与哪个动词触发无关。故 `codex_send(delegateHandle, prompt2)` 起的续期 turn 天然是蒸馏 turn，`codex_await` 读得到新终帖 —— **M1 消解、AC4 可满足**（v2 的 arm 触发歧义已由 §2.6 血统不变量根除）。

工具总数：**9 → 10**（+`codex_await`）。

---

## 4. 代码分解与落点 / Decomposition & landing surface（B1 修正）

### 4.1 分解

- **`handle.mjs`**：加 handle-side 蒸馏累积器（`_onEvent` 内累积）+ **immutable `distillHandle` 血统标记**（构造时定，§2.6）+ distill handle 每 turn 的 turn-start 自动 arm / `TURN_COMPLETED` 定型 + 注册背景 timer / 私有监听器句柄供 `stop` 清理。
- **`manager.mjs`**：
  - `_runDistilledTurn(handle, prompt, {timeoutMs, background})` —— arm 累积器 → `inject` → 阻塞 `waitForIdle`（同步）或背景挂私有 `TURN_COMPLETED` 监听器 + death timer。
  - `delegate(opts)`：`start({push:false, keep_alive: background||keep_alive, label})` → `_runDistilledTurn` → 仅 `!background && !keep_alive` 才 stop。
  - `await(handle, attachTimeoutMs)`：私有监听器 race attach 窗口，返回终帖 / running / partial-on-death。
  - 连接死检测路径：收束 distill handle 背景监听器 + 推死亡帧。
- **`tools.mjs`**：`codex_await` 定义 + `codex_delegate` running 返回分支渲染。
- **`_build-server.mjs`**：注册 `codex_await`；改人读「nine tools」串 → 「ten tools」。

### 4.2 drift-guard 落点面（B1 —— 照 §1 字面实现会构建失败）

`handle.mjs`、`tools.mjs`、`manager.mjs`、`_build-server.mjs` 均是 **byte-exact drift-guarded vendored 文件**（`test-selfcheck.mjs` 断言 vendored ≡ source）。改后必须 `bun plugins/codex-subagent/scripts/sync-core.mjs` re-vendor。**「9 工具」断言须同步改为 10**（已逐一 grep 核准，非计数而是**排序全名集字符串**，`codex_await` 排在最前）：
1. `plugins/codex-subagent/test-selfcheck.mjs:56,60-61` —— boot-smoke 注释「9-tool」+ 硬断言 `toolNames.sort().join(",") === "codex_answer,codex_delegate,…,codex_stop"`（须插 `codex_await,` 于串首 + 计数文案）。
2. `claude-remote-3rd/codex-broker/scenarios/mcp-tools-contract.mjs:414,420` —— 注释「9 tools」+ 硬断言 `names.join(",") === "codex_answer,codex_delegate,…,codex_stop"`（同上插 `codex_await,`）。
3. `_build-server.mjs` 人读「**nine tools**」散文串（`src/mcp/` 与 `plugins/codex-subagent/mcp/` **两侧 vendored 拷贝**，改「ten tools」+ 补 `codex_await` 一句描述）。

---

## 5. 验收标准 / Acceptance criteria

$0 manager/handle-level contract（住 `codex-broker/scenarios/`，`FakeCodexClient` + `delegatingConnector` + `simulateExit` + capturing-transport oracle；**AC5/AC8 用可注入时钟 / 手动触发 timer，不用墙钟 sleep**，避免时序 flaky —— 记忆 revert-fix-to-prove-test-non-vacuous）：

- **AC1 向后兼容（行为等价，非逐字节）**：`delegate({prompt})` 阻塞返回终帖且 handle 被 stop（不在 map）；断言返回形状 + gate-auto-decline 归属不变（真回归风险来自 H4/M5）。
- **AC2 背景 spawn**：`delegate({prompt, background:true})` 立即返回 `{handle, status:"running"}`；turn 完成 `manager.notify` 被调**一次**带蒸馏正文；handle 仍活。
- **AC3 留活阻塞**：`delegate({prompt, keep_alive:true})` 阻塞返回后 handle 仍在 map、可再驱动。
- **AC4 隔离续期（血统蒸馏）**：`codex_send(delegateHandle, prompt2)`（handle idle）起第二 turn，因 handle 是 distill 血统（§2.6）turn-start **自动 arm** → `codex_await(handle)` 返回**新**终帖（非旧快照）；不 stop。反证：对一个 raw（`codex_start`）handle `codex_await` 报错。
- **AC4b 血统不可变**：`codex_start` 生的 raw handle 上 `codex_await` 恒报错（永不 arm）；`codex_delegate` 生的 distill handle 上 `codex_poll` 报错/空（非其交付路径）。
- **AC5 同步转异步挂起**：`codex_await(runningHandle, X)`（手动时钟未触发完成）→ 返回 `status:"running"`、turn 未 interrupt、累积器仍 armed；**结尾 `codex_stop` 并断言无 unhandledRejection**（兜 H1）。
- **AC6 事后重挂完整性**：接 AC5，完成后 `codex_await` 返回**从 turn 开始的完整**蒸馏终帖（非从重挂时刻起算，验累积器上移）；可反复。
- **AC7 send 不复活**：`codex_send(unknownHandle)` 报错含指路串；`codex_send(liveDelegateHandle, text)` 成功注入。
- **AC8 背景超时单帧**：`delegate({background:true, timeout_ms:X})` turn 超 X（手动触发 death timer）→ 2s 有界 interrupt + 推**恰一帧** `status:"timeout"`（M2 去重）。
- **AC9 await 边界**：`codex_await` 对已完成 handle 立即返回定型快照；对 raw `codex_start` handle 报清晰错误。
- **AC10 连接死于背景（H3）**：`simulateExit` 后，背景监听器被收束 + 推死亡帧；`codex_await` 返回 partial 快照 + 死亡 status（M4，不抛错吞 partial）；死 timer 不挂起。
- **AC11 背景期 gate 不被看门狗杀（H4）**：一个背景蒸馏 turn 期间到达的 gate 被 auto-decline、tier-1 看门狗**不 interrupt** 该 job；`codex_send` 续期起的蒸馏 turn 同样 auto-decline（验血统门控 §2.6）。
- **AC12 资源纪律**：仅 background/keep_alive 占 MAX_HANDLES 槽；裸 delegate 用后释放槽。
- **AC13 stop 清理（M3）**：`codex_stop` 一个背景 handle 后，死 timer 不再 fire、私有监听器已解绑（无泄漏）。

**standing follow-up（真机 billed，非 $0 门）**：背景完成 push 在真 channel-patched claude 顶层会话的端到端渲染归属，接入下次 billed E2E。

---

## 6. 保留正确、无需改动的判断（复审确认）

- 累积器上移**非过度工程**（局部闭包无法跨背景存活，AC6 需要）—— 对抗复审确认。
- `codex_await` 独立成工具（不并入 delegate）—— 最优性复审确认：它是**唯一阻塞式蒸馏重读**（`codex_poll` 非阻塞、只回 raw）。
- `codex_send`「不复活」澄清是纯错误信息编辑，无逻辑风险。
- §7 未采纳项判断合理。

---

## 7. 不做 / Out of scope（record-not-adopted）

- **富参数单调用**（保留 `attach_timeout_ms` + `handle` 于 `codex_delegate`）：单次调用完成挂起/续期，人体工学更便捷；**未采纳** —— 让 delegate 背四模式参数矩阵 + 两个反向 timeout + 两处重复软 race（over-engineering）。用户 2026-07-11 拍板收缩工具面。**未来重估触发**：若单调用便利被证实为高频痛点，可加 `attach_timeout_ms` 作纯便利糖（不改底层机制）。
- **distill flag 撒进 `codex_start`/`codex_send`/`codex_poll`**：理论上让 delegate 不长大；**未采纳** —— 会抹掉「raw vs distilled」设计骨架、机制外溢到任意 handle。保留 raw/distill 缝（delegate-origin=distill、start-origin=raw，§2.6）。
- **hybrid handle（一个 handle 可切 distill↔interactive）**：让 keep_alive delegate handle 中途切成交互答 gate；**未采纳**（Option A，用户 2026-07-11 拍板前提下）—— 触发 `distillArmed` 上膛歧义（send 时无法预知调用者接下来 `codex_await` 还是 `codex_poll`），双复审共识按 handle 血统定型更简、零能力损失（交互能力仍在 raw handle 上）。**未来重估触发**：若「同线程又蒸馏又交互、且不愿开两 handle」被证实为高频真需求，唯一出路是给 `codex_send` 加显式 arm 信号（复活 §7 已拒的工具面膨胀，需重新权衡）。
- **过载 `codex_delegate` 做重挂**（no-prompt delegate=只等）：契约模糊，选专用 `codex_await`。
- **主动「立即 detach」信号**（阻塞中途主动转背景）：模型在同步 MCP 调用中被挂起、发不出取消信号，只能靠 attach 窗口自然降级（TaskOutput 做法）。无法做。
- **背景 handle 推流式中间输出**：刻意 `push:false` 保隔离；要看全程用交互直驱面（`codex_start`+`push`）。

---

## 8. 风险 / Risks

- **累积器上移 + 单订阅者**触及 `handle._onEvent` 核心路径 —— AC1 行为等价门 + gate-归属断言兜底。
- **背景 timer vs 看门狗 vs 完成监听器**三方交互 —— keepAlive 豁免 runaway；死 timer 用 2s 有界 interrupt；M2 单帧去重；AC8/AC11/AC13 覆盖。
- **drift-guard 三断言 + 四 vendored 文件 + re-vendor**（B1）—— §4.2 枚举，plan 须逐一带到，否则构建失败。
