# Spec — codex_spawn 异步能力 + Agent 家族对等 / codex_spawn async parity

- **状态**: Draft v5（用户改造：codex_delegate 更名 `codex_spawn` + 纯 spawn 不阻塞 / codex_await idle 即返；承 v4 gate-yield + push 常态 + reap 落盘；待用户审）
- **日期**: 2026-07-11
- **面**: codex-broker MCP 面（source of truth）→ vendored 进 `plugins/codex-subagent`
- **相关**: [ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md) · [§5 driver-face spec](2026-07-07-codex-driver-face.md) · [active-messaging spec](2026-07-10-codex-active-messaging.md) · [ADR-0001 channel-push-reliability](../../../docs/decisions/0001-channel-push-reliability.md)

---

## 1. 问题与意图 / Problem & intent

### 1.1 现状

`codex_delegate`（**本 spec 更名为 `codex_spawn`**，见 §1.4；下文除「现状」外一律用新名）当前是**纯同步、一次性、无异步能力**的委派面（[manager.mjs `delegate()`](../../codex-broker/src/mcp/manager.mjs)，方法本 spec 一并更名 `spawn()`）：

- `await session.waitForIdle(turnId, {timeoutMs})` 一路阻塞到 turn 完成或超时才返回。
- 完成后 `finally` 里 `this.stop(handleId)` 丢弃线程 —— 连 handle 都不留，不可续期。
- 内部强制 `push:false`；用**局部闭包**攒 messages（脱离等待即丢，无法接续）。
- **撞 gate 时 auto-decline 到安全默认**（`rejectOpenGates()`）—— 预授权非交互面。

它买到**上下文隔离**（只回 codex 终帖，屏蔽中间 reasoning/delta 噪声），代价是：发起即须原地干等、中途无法脱离、事后无法接续，**且 codex 撞意外 gate 会被静默 decline、任务可能失败而无补救**。

### 1.2 意图与顶层模型（用户改造）

补齐 **Claude Code 完整 Agent 家族对等**，并采用**「发起」与「等待」彻底分离**的模型 + **gate 让权**：

- **`codex_spawn` = 纯 spawn**：发起一个蒸馏 turn，**永远立即返回 handle、绝不阻塞**（用户改造：spawn 不支持同步阻塞）。
- **`codex_await` = 阻塞/取结果**：要阻塞等蒸馏结果就用它；**codex idle（无在飞蒸馏 turn）时立即返回，不阻塞**（用户改造）。
- **`codex_send` = 原始 turn / steer**：交互续期、给运行中 codex 插话。
- **`codex_resume` = 复活持久线程**（已存在）。

对等映射（注意：本设计不设「阻塞 spawn」，阻塞是独立动词）：

| Claude Code | 本设计表达 |
|---|---|
| `Agent(background=true)` spawn | `codex_spawn({prompt})`（永远如此） |
| `Agent(background=false)` 阻塞取结果 | `codex_spawn({prompt})` + `codex_await(handle, N)`（两步） |
| `TaskOutput(id, block, timeout)` | `codex_await(handle, attach_timeout_ms)`（idle 即返、running 才阻塞） |
| `SendMessage` 向已启动 agent 发消息 | `codex_spawn({handle})`（蒸馏续期）/ `codex_send`（原始/steer） |
| `SendMessage` 不唤醒未启动会话 | `_live()` 已天然报错（仅澄清信息） |

五项能力：**① spawn（`codex_spawn`）· ② 有界阻塞/挂起（await）· ③ 事后重挂（await 可反复）· ④ 留活续期（`codex_spawn({handle})` / send）· ⑤ gate 让权（撞 gate 交还 Claude/用户，绝不插件 auto-decline）。**

**这是对 spawn 旧契约的有意破坏性变更**（不再阻塞、不再用后即 stop）—— codex-subagent 是自研插件、pre-1.0，取更简一致的模型胜过向后兼容。旧「阻塞一次性」用例现表达为 `spawn({prompt}) + codex_await(handle)`，槽由 after-completion 优雅回收自动释放。

### 1.3 核心设计原则：turn 模式由动词定，handle 不锁类型

- **handle 模式无关**；**每个 turn 的模式由发起动词决定**：
  - `codex_spawn`（含 `{handle}` 续期）→ **蒸馏 turn**（arm 累积器、`codex_await` 读；gate 让权）。
  - `codex_send` → **原始 turn**（ring buffer、`codex_poll`、`codex_answer`；gate 也让权）。
- **一个 idle / 停下的 handle 可被任一动词、任一模式唤醒**；蒸馏/原始 turn 可在同一 handle 交错。
- **动词就是模式声明** —— arm 与否在 `inject` 时刻由注入方法确定，零猜测。
- 两模式**唯一差别是交付形态**（蒸馏快照 vs 原始 buffer），**gate 两模式都让权**（§2.4）。

### 1.4 工具面

- **更名 `codex_delegate` → `codex_spawn`**：改造后它永远立即返回 handle、不阻塞、不给结果（结果走 `codex_await`/push）—— "delegate"（交办并等回结果）名不副实，"spawn"（起一个活、拿句柄）才准，且与 Claude Agent「spawn a background agent」术语对齐。内部 manager 方法 `delegate()` 一并更名 `spawn()`。**`codex_resume` 保持独立**（不并入 spawn）：它是**正交的生命周期动词**（凭 durable `thread_id`/`label` 复活**已回收**线程、可不带 prompt、复活后任一模式驱动），与 spawn（凭 ephemeral `handle` 在**活**句柄上起蒸馏 turn、必带 prompt）分属两个身份层、两种失败模式，合并会重蹈「一个入口兼两职」歧义（§7 记）。
- **`codex_spawn` 参数**：`prompt`（必）/ `keep_alive` / `label` / `handle`（蒸馏续期）/ `push_filter`（中间流透传）/ `timeout_ms` + 身份/沙箱透传（model/sandbox/approval_policy/base_instructions/…）。**无 `background`**（永远异步）、**无 `attach_timeout_ms`**（归 `codex_await`）。永远返回 `{handle, thread_id, status:"running"}`。
- **新工具 `codex_await(handle, attach_timeout_ms?)`**：TaskOutput 对等。**idle 即返、running 才阻塞。**
- 工具总数：**9 → 10**（+`codex_await`）。

---

## 2. 核心机制 / Core mechanisms

### 2.1 蒸馏累积器上移到 handle，per-turn 由动词 arm（使能重构）

**唯一实质重构**（局部闭包无法跨异步存活，「从 turn 开始的完整终帖」重挂需要它）：

- 累积器（`messages` 全量无界 + `errors` + `tokens`）挂 **handle** 上，跨 attach/detach/多轮存活。
- **单订阅者**：折进 handle 现有 `_onEvent`（挨着 ring buffer 写），不新开第三个 `session.onEvent`；删掉 `spawn()` 局部闭包。
- **两存储分离**：`liveAccumulator`（arm 清、仅当前蒸馏 turn）与 `lastFinalizedSnapshot`（仅 `TURN_COMPLETED` 拷贝替换、供 `codex_await` 读）。arm 新蒸馏 turn B 清 live **不毁**前一快照 S_A：B 定型前 await 返 running（永不返空），B 中途死返 partial、不丢 S_A。
- **per-turn `distillTurn` 状态**：inject 蒸馏 turn 置 true（清 live、订阅），`TURN_COMPLETED` 拷贝进 snapshot + 复位 false。`codex_send` 原始 turn 不置 → 只进 ring buffer。
- **ring buffer 对所有 turn（含蒸馏）持续喂入**：`codex_poll` 对蒸馏 turn 也能 peek 原始输出。实现**绝不按 `distillTurn` 门控 ring 写**。
- **两交付路径共存**：`lastFinalizedSnapshot`→`codex_await`；ring buffer→`codex_poll`。快照带 `from_turn` 标识（判陈旧）。

### 2.2 `codex_await` 的阻塞语义（idle 即返、running 才阻塞 —— 用户改造）

**codex_await 只在「有在飞蒸馏 turn」时阻塞**（等它在 `attach_timeout_ms` 内完成）；**idle（无在飞蒸馏 turn）立即返回**：

- 有在飞蒸馏 turn → 私有 `TURN_COMPLETED` 监听器 race attach 窗口：窗口内完成→返快照；未完成→`{status:"running"}`；撞 gate→`{status:"gated"}`（§2.4）。
- **idle 且有定型快照** → **立即返回快照**（`status:"completed"`, `from_turn`）。
- **idle 且无快照**（从无蒸馏 turn / 只被 send 驱动过）→ **立即返回** `{status:"idle"}`（或清晰提示指路 `codex_poll`），**不阻塞**。
- 连接死 → 容忍死亡：返回 partial 快照 + 死 status（不经 `_live()` 吞 partial）。
- 阻塞谓词**键 `distillTurn===true`，绝不用 `session.activeTurnId`**：否则原始 turn 在飞时会被其 `TURN_COMPLETED` 误唤醒抽空累积器。**绝不阻塞在 raw turn 上。**

**H1 约束**：阻塞用**私有 `TURN_COMPLETED` 监听器**（`onEvent` + attach 计时器 race），**绝不用 `waitForIdle` 参与 race**（其 timer 非 unref、失败即 reject、放弃的 waiter 滞留 `_idleWaiters`、`session.close()` reject 时 unhandledRejection，[session.mjs:149,381] 已核）。私有监听器不建 `_idleWaiter`。

`timeout_ms`（spawn 参数）= 背景 turn 墙钟硬上界 / app-server-death 兜底（**gated-pinned turn 豁免**，§2.4）；`attach_timeout_ms`（await 参数）= 本次愿阻塞多久，到点未完成返 running、不 interrupt。二者归属分离。

### 2.3 三类 push 帧 + 交付：push 作常态、await 作例外（用户强化）

**push 是常态主通道**（用户原则；channel 已 patch、能力常驻、内联直驱 stdio pipe 可靠，ADR-0001）。三类帧经 `manager.notify` seam（会话顶层 stdout）：

| push 帧 | 默认 | 触发 | 内容 |
|---|---|---|---|
| **完成帧** | **开（常态）** | 蒸馏 turn `TURN_COMPLETED` | `[codex <h> done] <蒸馏终帖>` + status（`completed`/`completed-with-errors`）/tokens/`errors`/thread |
| **gate 帧** | **开（常态）** | 任何 turn 撞 gate（§2.4） | `[codex <h> gate <g>] <action> <prompt>` → 引导 `codex_answer` |
| **中间流帧** | **关（opt-in）** | 每条 agentMessage（`push_filter=all\|tagged`） | 逐条 reasoning/正文（旧噪声，默认屏蔽） |

- **中间流 opt-in**：`push_filter` 默认 `gated-only`（只完成/gate 帧）；`tagged`/`all` 透传中间流。累积器与 body-push 本就共存（§2.1），故「live 看流」opt-in、默认关保隔离、**非武断禁止**。
- **交付模型**：内联顶层 = push 常态直达；`codex_await` = 例外（显式取结果 / 子代理拉取）。既然 spawn 永远异步，**完成永远经 push（内联顶层）或 await（拉取）交付**。
- **子代理路由墙（诚实平台边界，非可靠性问题）**：server 一进程一 stdout 绑顶层，push 到不了发起它的 Task 子代理（实测，记忆 subagent-shares-session-mcp-server）。故子代理**用 `codex_await`/`codex_poll` 拉取**；**诚实记录**：子代理发起的 job 其帧仍落顶层主会话（server 无法在 push 时刻分辨调用者），**不设怕丢兜底**（铁律 never-design-around-channel-unreliability）。

### 2.4 gate 让权（yield）—— 删除插件层一切 auto-decline（用户原则性改造）

**用户原则：绝不 auto-decline，任何时候不让 codex 自缚手脚。** 删除插件层 gate auto-decline，把决策权让还 Claude/用户：

- **删除**现 `spawn()` 的 `REQUIRES_ACTION → rejectOpenGates()` 同步 decline，及看门狗 tier-1「无人照看 gate → reject+interrupt」这条 gate-kill 路径。
- **任何 turn 撞 gate** →
  1. **pin 住 handle**：豁免看门狗（tier-1 gate-kill 删除、tier-2 runaway 对 gated turn 不适用），**拉长/暂停 gate 心跳、绝不 self-default**（用户接受甚至无限 pin）；pinned gate **不受 `timeout_ms` 杀**。
  2. **让权给 Claude/用户**：
     - **既然 spawn 不阻塞**（永远 spawn），撞 gate 时它**早已返回** → gate 经 **push gate 帧**（内联顶层，常态）surface；子代理经 `codex_await`/`codex_poll` 拉取。
     - **`codex_await` 遇被 pin 的 gate** → 返回 `{status:"gated", gate_id, action, prompt, handle}`（让权）。
     - Claude 收到后 `codex_answer(approve/decline)` 或**问用户** → 再 `codex_await` 收尾。
  - **注意：因 spawn 不阻塞，v4 的「阻塞 spawn + gate 死锁」彻底不存在** —— gate 永远经 push/await 异步 surface，Claude 从不被卡在同步调用里。
- **唯一「codex 自主不抬 gate」= codex 原生 `approval_policy:"never"`（+ tight sandbox）** —— 用户显式预授权（common 快路径、直穿、零 gate）。非插件替它 decline。
- **隔离性仍保留**：蒸馏屏蔽中间 reasoning/delta 噪声；**gate 不是噪声、是需决策节点，理应 surface**。
- **standing follow-up（真机）**：codex app-server 是否对久未答 gate 有 native self-default（若有，pin 心跳需覆盖它）—— billed 探。

### 2.5 handle 不自动 stop + 优雅回收 + reap 前落盘快照 + 连接死兜底

- spawn 永远留活 handle（异步）。**无「用后即 stop」**（旧阻塞一次性行为已删，§1.2）。
- **豁免概念拆分**（现 `keepAlive` 单 flag 超载 tier-2 豁免 [handle.mjs:385] 与 idle-reap 豁免 [manager.mjs:375]）：
  - **in-flight 豁免**（护 tier-2）：绑 **在飞状态**（`distillTurn` 在飞 **或** gated-pinned），护背景蒸馏 turn / 等 gate 的 turn 不被看门狗杀。**语义变更声明（SEAM-5）**：旧 `keepAlive` 单 flag 曾整体豁免 tier-2；新绑定后，一个 `keep_alive:true` handle 跑**长的、无人照看的原始（`codex_send`）turn** 不再受 tier-2 护、可能被 runaway-interrupt。这是**刻意收窄**（`keep_alive`=「别 idle-reap」，不是「护一个失控 raw turn」）—— 无人照看的 runaway raw 本就该被兜底 interrupt；需人看护的长 raw turn 请持续 `codex_poll`（poll 刷 liveness、算「有人照看」）。
  - **idle-reap 豁免**：绑 **`reapMode` 位**：
    ```
    reapMode = keep_alive ? "until-stop" : "after-completion"
    ```
    （无 background 参数；spawn 永远异步，故非 keep_alive 的默认即 after-completion。）`keep_alive:true` = until-stop（留活迭代/交互 debug，不被完成即回收，直到 `codex_stop`）。
- **`after-completion` handle 优雅回收，默认生效、独立于 `IDLE_REAP`**：`TURN_COMPLETED` 后进 reap-eligible，**不受 `IDLE_REAP` 门控**（否则默认配置回收不发生、只剩 1024 单保险）。`until-stop` 仍吃 `IDLE_REAP`（保守）。触发：`TURN_COMPLETED` 后经**宽限 `IDLE_STALE_MS`** 或**被 `codex_await` 返回定型快照收取一次**（置 `collected`、**仅 `completed` 返回置位**，SEAM-2；该收取**不刷新 liveness**），idle-GC 自动 `stop` 释槽。
- **reap 前落盘蒸馏快照（用户强化 —— 未收取不丢）**：graceful-reap 一个**未被 await 收取过**的 `after-completion` handle 前，把 `lastFinalizedSnapshot`（+`from_turn`/status/tokens）**落 durable registry 该 thread 条目**（或旁置磁盘）。`codex_resume` / 专门读取拿回**蒸馏形态**，不必重跑重蒸。已 `collected` 的可省落盘。
- **death-backstop timer**：`setTimeout(timeout_ms)` 到点 → 查 `connectionDead` → **2s 有界 interrupt**（`_interruptWithTimeout`，[handle.mjs:449]）→ 推死亡/超时帧。**正常完成时（监听器 fire）同步清此 timer**（否则完成后 timer 仍 fire、空 interrupt + 推第二帧）。
- **单帧去重**：帧按 **(handle, turnId)** 去重（完成监听器 / death-timer / 看门狗 三源恰一帧）。
- **connection-dead 于背景期**：`TURN_COMPLETED` 永不到 → 死检测路径主动收束监听器 + 推死亡帧。
- **`codex_interrupt` 打在飞蒸馏 turn**：确保 `distillTurn` 复位、快照定型 partial、death timer 清、（可选）推 interrupted 帧 —— 不留 `distillTurn` 悬空（否则 await 卡 running）。
- `codex_stop` / `teardown`：背景 timer 与私有监听器**注册在 handle 上**，清理它们。
- **MAX_HANDLES 不对称**：`after-completion` 有优雅回收兜底；`until-stop`（`keep_alive`）**只有 1024 硬天花板**。§8 明写；大量长留活撑爆单 app-server child 是调用者责任。

### 2.6 不变量小结 / Invariants

1. **`codex_spawn` 纯发起、永不阻塞**，永远返回 `{handle, status:"running"}`；阻塞取结果是 `codex_await` 的职责。
2. **`codex_await` idle 即返、running 才阻塞**（谓词键 `distillTurn`，绝不阻塞 raw turn）。
3. **turn 模式由注入动词定**：spawn→蒸馏（arm+await 读）；send→原始（buffer+poll）。handle 不锁类型；arm 在 inject 时刻确定。
4. **gate 恒让权、绝不插件 auto-decline**：撞 gate → pin + surface（push gate 帧 / await 返 `gated`）→ Claude/用户 `codex_answer`。唯一自主不 gate = codex 原生 `approval_policy:"never"`。因 spawn 不阻塞，无 gate 死锁。
5. **in-flight 豁免绑「`distillTurn` 在飞 或 gated-pinned」；idle-reap 豁免绑 `reapMode`**（`keep_alive`=until-stop，否则 after-completion 完成后回收、独立于 `IDLE_REAP`）。
6. **两交付路径共存**：await 读 `lastFinalizedSnapshot`、poll 读 ring（对所有 turn 喂入）；两存储分离。
7. **起新蒸馏 turn 只在 idle**：`codex_spawn({handle})` busy → **立即报错**（指路 send steer / await 等完）。`codex_send` 保留原生（idle→原始新 turn；running→steer，不改在飞 turn 模式）。**给运行中后台 codex 发消息 = `codex_send`**。
8. **push 常态、await 例外**：完成/gate 帧默认推；中间流 opt-in；子代理走 pull、其帧仍落顶层（诚实记录、不设怕丢兜底）。
9. **未收取的背景蒸馏快照 reap 前落盘**（不丢）。

### 2.7 身份分层：UUID 主 + label 辅（回收后恒可 resume）

| 身份 | 角色 | 生命周期 | resume |
|---|---|---|---|
| **`thread_id`**（UUID） | 主身份 / durable。codex 规范唯一 id（真机 `session_id===thread_id`，rollout 持久磁盘）。 | 回收**不销毁**（`stop()` 走 `closeThread` 本地 detach、不删 rollout / 不 prune registry）。 | `codex_resume(thread_id)` 恒可。 |
| **`label`**（alias） | 可选人类别名、找回入口。 | per-sid registry、跨会话存活、回收不 prune。 | `codex_resume(label)`（own-sid 优先，跨 sid 歧义报错）。 |
| **`codex_N`**（handle） | ephemeral 驱动句柄，不承担持久身份。 | 回收即消失。 | 不可。 |

**契约**：`thread_id` 在**每个异步返回 + 每类 push 帧**呈现。**强 nudge 传 `label`**（工具描述）—— 未传 + 已回收 + 上下文丢失时无 label 找回入口。`codex_list` 暴露 `reapMode`/`collected`/gated（让「即将回收 / 等 gate」可见）。

---

## 3. 工具面变更 / Tool surface

### 3.1 `codex_spawn` — 纯 spawn（用户改造：不阻塞、无 background）

工具描述改写：**「发起一个蒸馏 codex turn，立即返回 handle；撞 gate 让权给你；要结果用 codex_await」** —— 不再是「阻塞一次性 / 预授权 auto-decline」。

| 参数 | 类型 | 语义 |
|---|---|---|
| `prompt` | string，必填 | 任务指令。 |
| `keep_alive` | bool，默认 false | true = `reapMode:"until-stop"`（留活迭代/交互，直到 `codex_stop`）；false = `after-completion`（完成收取/grace 后优雅回收）。 |
| `label` | string，可选 | 进 durable registry、可回收后 `codex_resume`。**强烈建议传**。 |
| `handle` | string，可选 | 在已有 **idle** handle 上跑蒸馏续期 turn（不新开）。**busy → 立即报错**（指路 `codex_send` steer / `codex_await` 等完），绝不 steer-into-mode。未知/已 stop → 报错指路 `codex_resume`。 |
| `push_filter` | enum，默认 `gated-only` | 中间流透传：`gated-only`=只完成/gate 帧；`tagged`/`all`=额外透传逐条 agentMessage（opt-in 看流，默认关保隔离）。 |
| `timeout_ms` | number，可选 | 背景 turn 硬上界 / death 兜底（gated-pinned 豁免）。 |

外加 `model`/`sandbox`/`approval_policy`/`base_instructions`/`developer_instructions`/`personality`/`permissions`/`config`/`cwd`/`thread_options` 身份/沙箱透传（同 `codex_start`）。

**返回形状**：**永远** `{handle, thread_id, status:"running"}`（spawn，绝不阻塞、绝不返回 text/gated —— 结果与 gate 经 push/await 异步交付）。spawn 本身失败（auth/容量）→ 报错。

### 3.2 `codex_await` — 新工具（TaskOutput 对等，idle 即返）

```
codex_await(handle, attach_timeout_ms?)
```

- 在飞蒸馏 turn，窗口内完成 → `{text, status:"completed"|"completed-with-errors", from_turn, tokens, errors}`（SEAM-4：`errors` 非空时 status=`completed-with-errors`、显式带 `errors` 数组，绝不吞进「…」）。
- 在飞蒸馏 turn 撞 gate（被 pin）→ `{status:"gated", gate_id, action, prompt, handle}`（让权）。
- 在飞蒸馏 turn，窗口内未完成 → `{handle, status:"running"}`，可反复。
- **idle 有定型快照 → 立即返回快照**（`from_turn`）。**idle 无快照 → 立即返回 `{status:"idle"}`**（指路 `codex_poll`）。**绝不阻塞 idle 或 raw turn。**
- 连接死 → partial 快照 + 死 status（不吞 partial）。
- 未知 / 已 stop → 清晰错误指路 `codex_resume`（凭 thread_id/label，落盘快照可读回）。
- **one-shot-collect（SEAM-2 —— 只在返回定型快照时置位）**：**仅当 await 返回 `status:"completed"` 的定型快照**才置 `collected` → 该 `after-completion` handle 转 reap-eligible。返回 `running` / `gated` / `idle`（无快照）**绝不**置 `collected`（否则子代理拉取路径拿到 `running` 后，handle 被误 reap + 省落盘 → 蒸馏结果永久丢）。

### 3.3 `codex_send` — 澄清「不复活」+ 原始续期/steer

**「不复活」零逻辑改动**（纯错误信息）：`_live()` 已抛错，信息写清：

> `codex_send: handle X 不是活动 handle（从未启动 / 已 stop / 已被回收）。codex_send 绝不启动会话 —— 用 codex_start 新开、codex_spawn 蒸馏委派，或 codex_resume 重挂持久线程。`

`codex_send` 对活 handle **保留原生**：idle→起原始新 turn（走 `codex_poll`/`codex_answer`）；running→`turn/steer` 插话。**给运行中后台 codex 发消息/纠偏 = `codex_send`（steer）**。steer 模式中立（steer 在飞蒸馏 turn 后仍蒸馏、走 `codex_await`）。原始 turn 撞 gate 同样让权（走 `codex_answer`）。统一 unknown-handle 错误文案指路 `codex_resume`。

---

## 4. 代码分解与落点 / Decomposition & landing surface

### 4.1 分解

- **`handle.mjs`**：两存储（`liveAccumulator`/`lastFinalizedSnapshot`）+ per-turn `distillTurn` + **gate-yield**（撞 gate 不 decline、pin + 经 seam surface + 拉长/暂停心跳）+ **拆分豁免**（in-flight=`distillTurn`∪gated-pinned 护 tier-2；`reapMode` 门 idle-reap）+ `collected` 位（await 收取、不刷 liveness）+ ring 对所有 turn 喂入 + interrupt-on-distill 定型 + 背景 timer/私有监听器句柄供 `stop` 清理。**删除** tier-1 gate-kill 与 `rejectOpenGates` 自动 decline 路径。
- **`manager.mjs`**：
  - `spawn(opts)`：`opts.handle` → `_live` **idle 校验（busy 立即报错）** 后续期蒸馏 turn；否则 `start({push:true, push_filter:pushFilter, reapMode: keep_alive?"until-stop":"after-completion", label, …透传})` → 置 `distillTurn` → `inject` → **挂私有 `TURN_COMPLETED`/gate 监听器 + death timer**（**不 `waitForIdle`、不阻塞**）→ **立即返回** `{handle, thread_id, status:"running"}`。**注意 `push:true`**（SEAM-3）：`start` 的 `push` 是 boolean `emitPush` 开关、`push_filter` 是独立 enum —— 旧 spawn 传 `push:false` 是因它阻塞不推；**新的非阻塞 spawn 必须 `push:true` 开推**（否则完成帧不推、破坏首结果交付），中间流由独立的 `push_filter` 控。
  - `await(handle, attachTimeoutMs)`：有在飞蒸馏 turn → 私有监听器 race（终帖/running/**gated**/partial-on-death）；**idle → 立即返快照或 `idle`**；读置 `collected`。
  - idle-GC：`after-completion` 完成后 reap-eligible **独立于 `reapIdle`**；reap 前对未 `collected` 落盘 `lastFinalizedSnapshot`。`until-stop` 仍吃 `reapIdle`。
  - 完成监听器 fire 清 death timer；帧按 (handle,turnId) 去重；gate → push gate 帧。
  - 连接死路径：收束监听器 + 死亡帧。**`DEFAULT_MAX_HANDLES` 8→1024**。**删除** `waitForIdle` 阻塞路径、`INJECT_DEFERRED` 同步返回分支（spawn 不再同步等）。
- **`tools.mjs`**：`codex_await` 定义 + `codex_spawn` 恒 running 返回渲染（去掉 text/gated/blocking 分支）+ `handle`/`push_filter` 参数。
- **`_build-server.mjs`**：注册 `codex_await`；「nine」→「ten tools」+ 描述；`codex_spawn` 描述改「spawn + gate 让权 + 用 codex_await 取结果」。
- **`plugin.json`（关键）**：`MAX_HANDLES.default` 8→1024 + description（`.mcp.json` 把它作 env 注入压过代码常量，empty-string 陷阱家族，记忆 cc-plugin-runtime-deps）。
- **`ThreadRegistry`**：条目扩展存 `lastFinalizedSnapshot`（reap 前落盘，§2.5）。

### 4.2 drift-guard 落点面（照旧稿字面实现会构建失败）

`handle.mjs`、`tools.mjs`、`manager.mjs`、`_build-server.mjs` 是 **byte-exact drift-guarded vendored 文件**。改后 `bun plugins/codex-subagent/scripts/sync-core.mjs` re-vendor。**排序全名集字符串断言须整体重算**（不止 +1 工具，还含 `codex_delegate`→`codex_spawn` 更名 —— 移除 `codex_delegate`、加入 `codex_await`+`codex_spawn`）。新 10 工具排序（已 `node .sort()` 核验）：
```
codex_answer,codex_await,codex_interrupt,codex_list,codex_poll,codex_resume,codex_send,codex_spawn,codex_start,codex_stop
```
三处硬断言逐字改为上串：
1. `plugins/codex-subagent/test-selfcheck.mjs:56,60-61`（`toolNames.sort().join(",")`）。
2. `claude-remote-3rd/codex-broker/scenarios/mcp-tools-contract.mjs:414,420`（`names.join(",")`）。
3. `_build-server.mjs` 人读「nine tools」串（两侧拷贝）。

**另**：`MAX_HANDLES` 生产真源是 `plugin.json.default`；同步 ARCHITECTURE §3/§4/§6（spawn 语义、push/gate、「8」口径，live-doc）。`plugin.json` 非 vendored。

---

## 5. 验收标准 / Acceptance criteria

$0 manager/handle-level contract（`FakeCodexClient` + `delegatingConnector` + `simulateExit` + capturing-transport oracle；时序 AC 用可注入时钟/手动触发 timer）：

- **AC1 spawn 纯发起不阻塞**：`codex_spawn({prompt})` **立即返回** `{handle, thread_id, status:"running"}`（不 `waitForIdle`、不返 text/gated）；handle 留活；完成经完成帧 push 一次。
- **AC2 spawn→await 取结果**：spawn 后 `codex_await(handle, N)`：turn 完成前调（时钟未触发）→ `running`；完成后调 → 返回蒸馏终帖。
- **AC3 await idle 即返（用户改造）**：对一个 **idle** handle（无在飞蒸馏 turn）`codex_await` **立即返回**（有快照→快照；无快照→`{status:"idle"}`）—— **绝不阻塞**（断言不挂起、无 attach 计时器 fire）；**idle-无快照 / running / gated 返回均不置 `collected`**（SEAM-2，仅 `completed` 快照置位）。
- **AC3b keep_alive**：`spawn({keep_alive:true})` → `reapMode==="until-stop"`；完成后**不**被 after-completion 回收（`reapIdle` 关时不回收）。默认（无 keep_alive）→ `after-completion`。
- **AC4 蒸馏续期**：`codex_spawn({handle:h})`（h idle）起蒸馏续期 → `codex_await(h)` 返回**新**终帖；不 stop。
- **AC4b 交错驱动**：同一 handle 先 spawn({handle}) 蒸馏（await 读到）、再 send 原始（poll 读到、await 仍返上一快照）、再 spawn({handle}) 蒸馏（await 读新快照）—— 全对。
- **AC4c 两存储不丢前快照**：定型 S_A 后 arm B；B 定型前 await 返 running（不返空）；B 中途 `simulateExit` → partial、S_A 不丢。
- **AC4d busy handle**：`spawn({handle})` 打 busy → **立即报错**（不阻塞/排队/steer-into-mode）；`codex_send` 打 busy → 原生 `turn/steer` 成功。
- **AC5 挂起**：`codex_await(runningHandle, X)`（时钟未触发）→ `running`、turn 未 interrupt；结尾 `codex_stop` 断言无 unhandledRejection。
- **AC5b await 谓词键 distillTurn**：在飞 raw turn + 旧蒸馏快照 → await **立即返旧快照**（不阻塞 raw）；无旧快照 → 立即 `idle`（不永久阻塞）。
- **AC6 重挂完整性**：完成后 await 返回**从 turn 开始的完整**终帖；可反复。
- **AC7 send 不复活**：`codex_send(unknownHandle)` 报错含指路串；`codex_send(liveHandle)` 起原始 turn 成功。
- **AC8 背景超时单帧 + 清 timer**：`spawn({timeout_ms:X})` turn 超 X → 2s 有界 interrupt + 推**恰一帧** `timeout`；**正常完成的手动推进到 timeout 后无第二帧、无对已删 handle 的 interrupt**。
- **AC10 连接死于背景**：`simulateExit` 后监听器收束 + 死亡帧；await 返 partial + 死 status；死 timer 不挂起。
- **AC11 gate 让权、绝不 auto-decline**：(a) 背景 turn 撞 gate → push **gate 帧**、handle 被 pin（tier-1 不 reject/不 interrupt，即便无人照看超 `stalePollMs`、即便超 `timeout_ms`）。(b) `codex_await` 遇 pinned gate → 返回 `{status:"gated",…}`；随后 `codex_answer(approve)` → await 收到完成。(c) `codex_send` 原始 turn 撞 gate → 同样 surface 走 `codex_answer`。(d) `approval_policy:never` → 不抬 gate、直穿。**反证**：整套无任何 `rejectOpenGates` 自动调用路径。
- **AC12 优雅回收 + reap 前落盘**：`after-completion` 完成后经 grace 或 await 返回定型快照收取一次（`collected`、**仅 `completed` 返回置位**、不刷 liveness）→ 自动 stop（`reapIdle` 关时仍发生）；**未收取即将 reap 的 `lastFinalizedSnapshot` 先落 registry**（reap 后 resume/读取仍拿到蒸馏形态）；反证 `until-stop` 在 `reapIdle` 关时不回收。**子代理拉取保护（SEAM-2）**：一个背景 job 完成后子代理 await 拿到 `running`（时钟未触发）→ 不置 `collected` → 落盘不被省 → 子代理下次 await/resume 仍拿得到蒸馏结果。
- **AC12b 回收后 resume**：`thread_id` 在返回 + push 帧呈现；`stop()` 回收后 `codex_resume(thread_id)` 复活新 handle（`closeThread` 不 prune registry；fake 面合并 `delegatingConnector`+`fakeConnector`，rollout 磁盘存活留真机 follow-up）；`codex_N` 回收后不在 `codex_list`。
- **AC13 stop 清理**：`codex_stop` 背景 handle 后死 timer 不 fire、监听器解绑。
- **AC14 MAX_HANDLES 生产真源**：`DEFAULT_MAX_HANDLES===1024`（env-unset）**且** `plugin.json.MAX_HANDLES.default===1024`；开 >8 handle 不撞旧上限。
- **AC15 interrupt-on-distill 定型**：`codex_interrupt` 在飞蒸馏 turn → `distillTurn` 复位、快照定型 partial、death timer 清、await 不再卡 running。
- **AC16 中间流 opt-in**：`spawn({push_filter:"all"})` → 逐条 agentMessage 也 push；默认 `gated-only` → 只完成/gate 帧。
- **AC17 ring 对蒸馏 turn 喂入**：背景蒸馏 turn 运行中 `codex_poll(handle)` 读到其原始输出。

**standing follow-up（真机 billed）**：① 完成/gate 帧在真 channel-patched claude 顶层渲染归属；② codex 原生 gate 是否 self-default（决定 pin 心跳上界）；③ reap 前落盘快照的真 rollout 存活。

---

## 6. 保留正确、无需改动的判断

- 累积器上移**非过度工程**（局部闭包无法跨异步存活，AC6 需要）。
- `codex_await` 独立成工具 —— 唯一阻塞式蒸馏重读（`codex_poll` 非阻塞、只回 raw）。
- turn 模式由动词定 —— 无 arm 歧义。verb-mode **溶解旧稿血统交互墙**（spawn 生的 handle 能被 `codex_send` 拉回原始交互面）。
- `codex_send`「不复活」澄清纯错误信息编辑。

---

## 7. 不做 / Out of scope（record-not-adopted）

- **`codex_spawn` 支持同步阻塞**：**已删除**（用户改造 §1.2）—— 纯发起、不阻塞；阻塞用 `codex_await`。破坏旧契约（不阻塞、不用后即 stop），pre-1.0 取更简一致模型。（工具亦由 `codex_delegate` 更名 `codex_spawn`。）
- **`codex_resume` 并入 `codex_spawn`**：**未采纳**（用户 2026-07-11 提议评估后**勉强同意保留拆分** —— 认可「专一职能不是坏事」，非强共识）—— 二者分属两身份层（spawn 吃 ephemeral `handle`/必带 prompt/要求活句柄；resume 吃 durable `thread_id`/`label`/可不带 prompt/要求已回收线程）、两失败模式（busy-error vs resume-miss/跨-sid 歧义），且 resume 是**横跨 raw/distill 的正交生命周期动词**（复活后任一动词驱动），并入会把它降格成蒸馏专属 + 制造「一个入口兼两职」触发歧义（走查反复否掉的老路）。保持独立、与 send/await 并列；二者「组合」给闭环（回收→resume 复活→再 spawn/send）而非「合并」。**未来重估触发**：若实际使用中「回收→复活→再驱动」高频且 resume 独立成工具被证实为多余仪式，可重议合并（届时须解决 handle vs thread_id 双 key + 可选 prompt 的入口歧义）。**采纳了同问的另一半：更名 `codex_delegate`→`codex_spawn`**（§1.4）。
- **`background` 参数**：**已删除**（spawn 永远异步，无前台/背景之分）。
- **`codex_await` 在 idle 时阻塞**：**已删除**（用户改造 §2.2）—— idle 即返，只 running 才阻塞。
- **插件层 auto-decline gate**：**已删除**（用户原则）—— 改 gate-yield（§2.4）。自主不 gate 只经 codex 原生 `approval_policy:never`。
- **延迟-decline 宽限窗口**：**未采纳**（与「绝不 auto-decline」冲突 + 复活看门狗杀 job 风险）。改无限 pin + 让权。
- **`attach_timeout_ms` 进 `codex_spawn`**：**未采纳**（spawn 不阻塞，attach 语义只属 `codex_await`）。
- **handle 血统锁类型（前稿 Option A）**：**未采纳**（用户否为「无聊限制」）—— per-turn 动词定模式。
- **distill flag 撒进 `codex_start`/`codex_poll`**：**未采纳**（抹缝、外溢）。
- **过载 spawn 做纯重挂**（no-prompt=只等）：契约模糊，重挂走 `codex_await`。
- **background 强制 push:false 无 live-stream**：**改 opt-in**（`push_filter`）—— 默认关保隔离、非武断禁止。
- **自动把 handle id 注册为 durable label**：**未采纳**（`codex_N` 会话内复用撞车）—— durable 用 `thread_id`、alias 用 `label`。
- **await-any/await-all 多路复用**：**未采纳**（与 `TaskOutput` 按-id 对等）。fan-out/fan-in 走「N×spawn(label) → 完成帧信号 → 逐 handle await」。
- **子代理 push 隔离**：**做不到**（server 无法在 push 时刻分辨调用者，路由墙本质）—— 诚实记录 artifact、子代理用 pull。

---

## 8. 风险 / Risks

- **spawn 破坏性变更（纯 spawn 不阻塞）**：删 `waitForIdle` 阻塞 + `INJECT_DEFERRED` 同步分支 + 用后即 stop；旧一次性用例改 `spawn + codex_await`。AC1/AC2 兜底；文档/skill 须讲清「spawn 只发起、结果用 await」。
- **gate-yield 原则性改造**触及 gate 生命周期 + 看门狗 —— 删 tier-1 gate-kill + `rejectOpenGates`，改 pin+surface；AC11 四分支 + 无 `rejectOpenGates` 反证。因 spawn 不阻塞、**无 gate 死锁**。
- **await idle 即返语义**：谓词键 `distillTurn`、idle/raw 立即返（AC3/AC5b）；错键 `activeTurnId` 会阻塞/误唤醒。
- **累积器两存储 + per-turn arm + ring 全喂入** —— AC4b/AC4c/AC17。
- **豁免拆分（in-flight=distillTurn∪gated-pinned；reapMode 门 idle-reap，keep_alive 优先）** —— AC3b/AC11/AC12。
- **优雅回收默认独立于 `IDLE_REAP` + reap 前落盘** —— AC12。
- **背景 timer vs 看门狗 vs 监听器 vs 回收 vs gate-pin** —— 单线程串行 + 完成清 timer + (handle,turnId) 去重；AC8/AC10/AC13/AC15。
- **drift-guard 三断言 + 四 vendored + re-vendor + `plugin.json.MAX_HANDLES.default` 真源** —— §4 枚举。
- **1024 资源安全依赖回收**：`after-completion` 有兜底，`until-stop`/`keep_alive` 只有 1024 硬天花板（不对称）。
- **codex 原生 gate self-default 未知**（§2.4 follow-up）。
