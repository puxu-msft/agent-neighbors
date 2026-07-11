# Spec — codex_delegate 异步能力 + Agent 家族对等 / codex_delegate async parity

- **状态**: Draft v3（双轮复审共识 + 用户三处强化：恢复 handle 续期动词 / 优雅回收 / 离谱 MAX_HANDLES；待用户审）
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
| `SendMessage` 向已启动 agent 发消息 | 部分 | ✅ 留活 handle + `codex_delegate({handle})`（蒸馏续期）/ `codex_send`（原始续期） |
| `SendMessage` **不唤醒**未启动会话 | ✅ `_live()` 已天然报错 | 仅澄清错误信息 |

四项新异步能力：**① 异步 spawn · ② 同步转异步临时挂起 · ③ 事后重挂唤醒 · ④ 留活续期。**

### 1.3 核心设计原则：turn 模式由动词定，handle 不锁类型

**（用户 2026-07-11 强化，替代前稿 Option A 血统锁定）**。前稿把「一个 handle 恒为 raw 或恒为 distill」锁死，被用户否为「无聊的限制」。改为更强且更简的模型：

- **handle 是模式无关的**（mode-agnostic）；**每个 turn 的模式由发起它的动词决定**：
  - `codex_delegate`（含 `codex_delegate({handle})` 续期）→ **蒸馏 turn**（arm 累积器、auto-decline gate、`codex_await` 读）。
  - `codex_send` → **原始 turn**（ring buffer、`codex_poll`、`codex_answer` 交互答 gate）。
- **一个 idle / 中途停下的 handle 可被任一动词、以任一模式唤醒重启**；蒸馏 turn 与原始 turn 可在同一 handle 上交错。
- **这消解了双复审担心的 arm 歧义**：歧义源于前稿把蒸馏续期和原始续期都压进 `codex_send` 一个动词、send 时无法预知调用者接下来 `codex_await` 还是 `codex_poll`。现在**动词就是模式声明** —— arm 与否在 `inject` 时刻由「哪个 manager 方法注入」确定，零猜测。这正是对抗复审列过的合法出路「专用蒸馏续期动词」。

### 1.4 工具面（收缩 + 恢复 handle 续期动词）

- **`codex_delegate` 增四参**：`background` / `keep_alive` / `label` / **`handle`**（续期到已有 handle 的蒸馏续期动词，用户强化恢复）。**不引入** `attach_timeout_ms`（无对等原语、归 `codex_await`）。
- **「有界阻塞 + 蒸馏重读」归新工具 `codex_await`**（TaskOutput 对等）。
- 四能力的用户面表达：
  - ① spawn = `codex_delegate({background:true})`
  - ② 挂起 = `codex_delegate({background:true})` + `codex_await(handle, N)`
  - ③ 重挂 = `codex_await(handle, N)`（可反复）
  - ④ 续期 = `codex_delegate({handle, prompt})`（蒸馏）**或** `codex_send(handle, prompt)`（原始）；停下后回收的 handle 用 `codex_resume(label)` 复活再续。

---

## 2. 核心机制 / Core mechanisms

### 2.1 蒸馏累积器上移到 handle，per-turn 由动词 arm（使能重构）

**唯一实质重构，且被对抗复审确认非过度工程**（局部闭包无法跨背景存活，「从 turn 开始的完整终帖」重挂需要它）。要点：

- 蒸馏累积器（`messages` 全量无界 + `errors` + `tokens` + `gatesDeclined` 标量）挂到 **handle** 上，随 handle 存活、跨 attach/detach/多轮。
- **单订阅者**：折进 handle 现有的 `_onEvent`（挨着 ring buffer 写），**不**新开第三个 `session.onEvent`；**删掉** `delegate()` 的局部闭包（否则又攒两份）。
- **per-turn `distillTurn` 状态（非 handle 血统）**：`inject` 一个蒸馏 turn 时（`codex_delegate` / `codex_delegate({handle})` 路径）置 `distillTurn=true`（清空 `liveAccumulator`、订阅），`TURN_COMPLETED` 时把 `liveAccumulator` **拷贝进独立的 `lastFinalizedSnapshot` 槽**并复位 `distillTurn=false`。`codex_send` 起的原始 turn **不置** `distillTurn` → 累积器不收它、只进 ring buffer。**arm 由注入动词在 inject 时刻确定，无歧义（§1.3）。**
- **两存储必须分离（DELTA-1c 修正，防数据丢失）**：`liveAccumulator`（arm 时清、仅当前蒸馏 turn 用）与 `lastFinalizedSnapshot`（仅 `TURN_COMPLETED` 替换、供 `codex_await` 读）是**两个槽**。故 arm 新蒸馏 turn B 时清 `liveAccumulator` **不摧毁**前一快照 S_A：B 定型前 `codex_await` 只会阻塞/返回 running（永不返回空），B 中途死则返回 partial + 死状态、绝不静默丢 S_A。
- **两交付路径在同一 handle 上共存**（richest-context-flow，不人为互斥）：`lastFinalizedSnapshot` → `codex_await`（读最近一个定型蒸馏快照）；ring buffer → `codex_poll`（读原始输出）。蒸馏 turn 与原始 turn 交错时，各自落各自路径。快照带**来源 turn 标识**（DELTA-1a，供调用者判「刚定型 vs 其后跑过 N 个 raw turn 的陈旧快照」）。
- `codex_await` 阻塞谓词**键于 `distillTurn===true`（在飞蒸馏 turn），绝不用 `session.activeTurnId`**（DELTA-1b）：否则原始 turn 在飞时 await 会被 raw turn 的 `TURN_COMPLETED` 误唤醒去抽空累积器。有定型快照且无在飞蒸馏 turn → 立即返回快照；从无蒸馏 turn（只被 `codex_send` 驱动过）→ 报清晰错误（指路 `codex_poll`）。**绝不阻塞在一个 raw turn 上。**

### 2.2 两个超时，归属分离（H1 修正 —— 私有监听器，绝不建 `_idleWaiter`）

- **`attach_timeout_ms`**（仅 `codex_await` 与 background 转换点用）：本次愿阻塞多久。到点 turn 未完成 → **不 interrupt**，返回 `status:"running"`。
- **`timeout_ms`**（仅 `codex_delegate` 用）：turn 墙钟硬上界 / app-server-death 兜底。到点有界 interrupt + 推超时帧。

**H1 关键约束**：attach/background 的等待**一律用私有 `TURN_COMPLETED` 监听器**（`session.onEvent` + attach 计时器 race），**绝不调 `waitForIdle` 参与 race** —— 因为 `waitForIdle` 的 timer 非 unref、失败即 reject，被 race 放弃的 waiter 会滞留 `_idleWaiters`，`codex_stop`→`session.close()` reject 它时产生 unhandledRejection（源码 [session.mjs:149,381](../../codex-broker/src/codex/session.mjs) 已核）。私有监听器不建 `_idleWaiter`，无此泄漏。同步阻塞 delegate 仍可用 `waitForIdle`（它被真正 await，无泄漏）。

### 2.3 背景交付：仅内联顶层可达，嵌套调用用 `codex_await`（H2 修正）

背景 handle 仍 `push:false`（不推流式中间噪声）。delegate 挂**私有 `TURN_COMPLETED` 监听器**，完成时经 `manager.notify` seam 推**一条蒸馏完成帧**：

```
[codex <handle> done] <合并终帖>
[delegate] status=<s> thread=<tid> tokens=<t>/<cw> gates-auto-declined=<n>
```

**H2 硬约束（路由墙，ARCHITECTURE §4 LIVE-CONFIRMED + 记忆 subagent-shares-session-mcp-server）**：`codex_delegate` 是 subagent-callable 面。server 一进程一 stdout 绑会话顶层 → 背景完成 push 只落顶层会话，到不了发起它的 Task 子代理，还会污染无关主会话。故：

- 背景完成 push **仅对内联顶层调用有效**。
- **嵌套 / 子代理调用者** 应对背景 handle 用 `codex_await` **拉取**（可靠、任何位置可用）。工具描述明写此限。
- 与原 `push:false`「勿污染顶层」决定调和：背景完成帧是**单帧蒸馏结果**（非流式噪声），仅顶层内联发起者受益；子代理场景走 `codex_await`，不发 push。

### 2.4 gate auto-decline 绑定当前 turn 的蒸馏模式（H4 修正）

看门狗 tier-1（`hasGate && unattended`）**不豁免 keepAlive**（仅 tier-2 runaway 豁免，源码 [handle.mjs:378,385](../../codex-broker/src/mcp/handle.mjs) 已核）。背景蒸馏 turn 天然无人照看，若 gate 期间无人 decline，`stalePollMs` 后 tier-1 会 `rejectOpenGates()+interrupt()` **杀掉背景 job**。故：

- **gate auto-decline 绑定 `distillTurn` 状态**：一个蒸馏 turn 期间（含背景、含 `codex_delegate({handle})` 续期）auto-decline 活跃整个 turn；`codex_send` 起的原始 turn `distillTurn=false`，gate 正常走 `codex_answer`（交互）。
- 因 turn 模式在 inject 时刻由动词确定（§1.3），此绑定**无歧义**：蒸馏 turn ⟹ decline 活跃 ⟹ tier-1 永不杀它；原始 turn ⟹ 交互答 gate。
- 载荷不变量（§2.6）：`distillTurn ⟹ auto-decline ⟹ tier-1 不触发`。

### 2.5 留活 / 背景 handle 不自动 stop + 优雅回收 + 连接死兜底（H3 + 用户强化 + DELTA-3 修正）

- `background:true` 或 `keep_alive:true` → 返回 handle 后**不 stop**。
- 默认（`background:false && keep_alive:false && !handle`）→ 阻塞返回终帖后 stop，**今日行为等价**。
- **豁免概念拆分（DELTA-3 修正 —— 现 `keepAlive` 单 flag 超载了三义，必须拆）**。现状 `handle.keepAlive` 同时门控 tier-2 runaway 豁免（[handle.mjs:385](../../codex-broker/src/mcp/handle.mjs)）与 idle-GC reap 豁免（[manager.mjs:375](../../codex-broker/src/mcp/manager.mjs)）。拆成两个正交概念：
  - **in-flight 豁免**（护 tier-2 runaway-interrupt）：绑 **`distillTurn` 在飞**，护住背景蒸馏 turn 不被看门狗杀，turn 一完就失效。
  - **persistent idle-reap 豁免**：绑一个新的 **`reapMode` 位**区分两类留活 handle —— **显式 `keep_alive:true` = `reapMode:"until-stop"`（idle 永不自动回收，直到 `codex_stop`）**；**`background:true`（未显式 keep_alive）= `reapMode:"after-completion"`（完成后转 reap-eligible）**。故 §2.5「零新数据结构」旧断言**修正为：需一个 `reapMode` 位**（其余复用既有 idle-GC + registry）。
- **背景完成 handle 优雅回收，默认生效、独立于交互 `IDLE_REAP` 开关（DELTA-3 修正 —— 兑现你已选的『宽限回收』）**：
  - `IDLE_REAP`（默认关）是给**交互/显式留活** idle handle 的保守开关（用户可能想续用，默认不自动砍）。
  - **背景 completed handle 不同**：结果已交付/可 `codex_await` 收取，长期空占槽无意义。故其回收走**独立的默认开路径**（`reapMode:"after-completion"` 的 handle 在 `TURN_COMPLETED` 后进 reap-eligible），**不受 `IDLE_REAP` 门控** —— 否则默认配置下宽限回收根本不发生（退化成只剩 1024 天花板单保险）。
  - 触发时机：`TURN_COMPLETED` 后（结果已定型 + 已 push/可收取），经**宽限窗口 `IDLE_STALE_MS`** 或**被 `codex_await` 收取一次**（置 `collected` 位，该收取**不刷新 liveness**，避免 `_touch` 反把回收推迟）后，idle-GC 自动 `stop` 释槽。
  - **保护未交付结果**：`isIdleStale` 要求 `activeTurnId==null`，completion 监听器（定型 + 推帧/置可收取）与 reap 判定同 JS 单线程串行、先于下一 watchdog tick，故不会 reap 掉结果未定型/未交付的 handle。
- **回收后再驱动**：完成时 label 面包屑已在 durable registry（`label` 参数），`thread_id` 恒在返回/完成帧呈现（§2.7）→ `codex_resume(thread_id 或 label)` 随时复活成新 handle、再以任一动词驱动。
- **背景 death-backstop timer**（H3）：`setTimeout(timeout_ms)` 到点 →（a）先查 `connectionDead`；（b）用 handle 的 **2s 有界 interrupt**（`_interruptWithTimeout`，死 transport 不挂起，[handle.mjs:449](../../codex-broker/src/mcp/handle.mjs) 已核）；（c）推死亡/超时完成帧，绝不搁浅调用者。
- **连接死于背景期**（H3）：`TURN_COMPLETED` 永不到、私有监听器不触发 → 死检测路径（`connectionDead` 置位处）须主动收束背景监听器 + 推死亡帧。
- `codex_stop` / `teardown`（M3）：背景 timer 与私有监听器**注册在 handle 上**，`stop()`/`teardown()` 清理它们（否则 timer later 对已删 handle interrupt、监听器闭包泄漏）。

### 2.6 不变量小结 / Invariants

1. **turn 模式由注入动词定**：delegate→蒸馏 turn（arm + auto-decline + await 读）；send→原始 turn（buffer + poll + answer）。handle 不锁类型。
2. **arm 在 inject 时刻确定**（无 send-时猜测歧义）。
3. **蒸馏 turn ⟹ auto-decline ⟹ tier-1 看门狗不杀它**。
4. **in-flight 豁免（护 tier-2）绑 `distillTurn` 在飞；persistent idle-reap 豁免绑 `reapMode`**：显式 `keep_alive`=until-stop（永不自动回收）、`background`=after-completion（完成后 reap-eligible、独立于 `IDLE_REAP` 默认生效）。
5. **两交付路径共存**：await 读 `lastFinalizedSnapshot`、poll 读原始 buffer，同一 handle 可交错驱动；两存储分离（arm 清 live 不毁已定型快照）。
6. **起新 turn 只在 idle 发生（mode 由动词定）；steer 是模式中立的**：`codex_delegate({handle})`（蒸馏起新 turn）**idle-only**，打到 busy handle → 报错或 `waitForIdle`，绝不把在飞 turn steer 成蒸馏 turn。而 `codex_send` **保留原生行为**（idle→起原始新 turn；running→`turn/steer` 中途插话）—— steer 只注入不起新 turn、**不改在飞 turn 的模式**（steer 一个后台蒸馏 turn 后它仍是蒸馏 turn，结果仍走 `codex_await`）。即：**给运行中的后台 codex 发消息 = `codex_send`（steer）**，不是 `codex_delegate`。

### 2.7 身份分层：UUID 主 + label 辅（用户强化 —— 回收后恒可 resume）

对齐 Claude 的「durable id + ephemeral 驱动态」分离。三层身份，职责不重叠：

| 身份 | 角色 | 生命周期 | resume |
|---|---|---|---|
| **`thread_id`**（UUID） | **主身份 / durable identity**。codex 规范唯一 id（真机 `session_id === thread_id`，rollout 持久在磁盘 `CODEX_HOME`）。 | 回收**不销毁**（idle-GC 的 `stop()` 走 `closeThread` 本地 detach，不删 rollout / 不 prune registry）。 | `codex_resume(thread_id)` 恒可复活。 |
| **`label`**（alias） | **可选人类别名**。免记 UUID 的找回入口。 | 进 per-sid registry，跨会话/重启存活；回收不 prune（仅 resume-miss / 显式 prune / age-cap）。 | `codex_resume(label)`（own-sid 优先，跨 sid distinct-thread 歧义报错）。 |
| **`codex_N`**（handle） | **ephemeral 驱动句柄**。本会话正在驱动的活句柄，**不承担持久身份**。 | 回收即消失（不进 registry、不当 resume key）。 | 不可（回收后不存在）。 |

**契约**：`thread_id` 在**每个异步返回**（`{handle, thread_id, status}`）+ **背景完成帧**（§2.3 `thread=<tid>`）显著呈现 → 调用者始终握有 durable resume 主键；即便完成 push 落在 idle 会话未渲染，`label`（若传）是 registry 侧的找回入口。**未采纳「自动把 handle id 注册为 label」**（§7）—— `codex_N` 会话内复用会撞车，不宜当持久身份。

---

## 3. 工具面变更 / Tool surface

### 3.1 `codex_delegate` — 新增四参

| 参数 | 类型 | 语义 |
|---|---|---|
| `background` | bool，默认 false | true = 立即返回 `{handle, thread_id, status:"running"}`，挂私有完成监听器 + 装 `timeout_ms` death timer，完成时推蒸馏完成帧（仅内联顶层可达，§2.3）。隐含 keep_alive。 |
| `keep_alive` | bool，默认 false | 阻塞模式下 true = 返回终帖后不 stop、留活 handle 供续期。 |
| `label` | string，可选 | 透传 `start`，进 durable registry、可跨重启/回收后 `codex_resume`。 |
| `handle` | string，可选 | 给定则在已有 idle handle 上跑**蒸馏续期 turn**（不新开、不 stop，除非默认模式）。SendMessage-with-isolation 对等。**handle 非 idle（有在飞 raw 或 distill turn）→ 报错或先 `waitForIdle`，绝不经 mid-turn steer 把在飞 turn「steer 成」蒸馏 turn**（DELTA-2，防模式跨界污染累积器/gate）。未知/已 stop handle → 报错指路 `codex_resume`。 |

`timeout_ms` 语义收窄为 turn 硬上界 / death 兜底。**不加** `attach_timeout_ms`（归 `codex_await`）。

**返回形状**（`tools.mjs` handler 须分支渲染，L1）：
- 阻塞跑完 → `{text, status:"completed"|"completed-with-errors"|"timeout"|"error", thread_id, tokens, gates_declined, errors, handle?}`（`handle` 仅 keep_alive/续期时带）。
- background:true → `{handle, thread_id, status:"running"}`（handler 渲染 running 分支，不误显「no assistant message」）。

### 3.2 `codex_await` — 新工具（TaskOutput 对等）

```
codex_await(handle, attach_timeout_ms?)
```

读 handle 上 `lastFinalizedSnapshot`，或阻塞等待**在飞蒸馏 turn**（私有监听器 race，§2.2）。**阻塞谓词键于 `distillTurn===true`，绝不用 `session.activeTurnId`**（DELTA-1b —— 否则会阻塞/误唤醒在一个 raw turn 上）：

- 有在飞蒸馏 turn，窗口内完成 → 抽 `lastFinalizedSnapshot` 蒸馏终帖返回 `{text, status:"completed", from_turn:<id>…}`。
- 有在飞蒸馏 turn，窗口内未完成 → `{handle, status:"running"}`，可反复重挂。
- **无在飞蒸馏 turn**（idle，或有在飞 raw turn）但有定型快照 → **立即返回该快照**（miss-the-edge；带 `from_turn` 供判陈旧，DELTA-1a）。**绝不阻塞在 raw turn 上。**
- **连接死**（M4）→ 像 `poll()` 容忍死亡：返回**已攒 partial 快照** + `status` 标注死亡（不经 `_live()` 抛错吞掉 partial）。
- handle 未知 / 已 stop / **从无蒸馏 turn**（只被 `codex_send` 驱动过、`lastFinalizedSnapshot` 空）→ 报清晰错误（后者指路 `codex_poll`）。

### 3.3 `codex_send` — 澄清「不复活」（零逻辑改动）+ 原始续期

**「不复活」是零逻辑改动**（纯错误信息）：`_live()` 已对死/未启动 handle 抛错，仅把信息写清：

> `codex_send: handle X 不是活动 handle（从未启动 / 已 stop / 已被回收）。codex_send 绝不启动会话 —— 用 codex_start 新开、codex_delegate 蒸馏委派，或 codex_resume 重挂持久线程。`

`codex_send` 对活 handle **保留原生行为**（§1.3、零逻辑改动）：**idle → 起原始新 turn**（交互续期，走 `codex_poll`/`codex_answer`）；**running → `turn/steer` 中途插话**（给运行中的 turn 注入文本、不起新 turn）。**给运行中的后台 codex 发消息 / 纠偏 = `codex_send`（steer）**，非 `codex_delegate`（后者 idle-only 起新蒸馏 turn）。steer 模式中立：steer 一个在飞蒸馏 turn 后它仍是蒸馏 turn（结果走 `codex_await`）。职责：`codex_send`（原始续期 + steer，不复活） / `codex_delegate({handle})`（idle 时起蒸馏续期 turn，不复活） / `codex_resume`（显式持久复活）三者清晰分离。

工具总数：**9 → 10**（+`codex_await`）。

---

## 4. 代码分解与落点 / Decomposition & landing surface（B1 修正）

### 4.1 分解

- **`handle.mjs`**：加 handle-side **两存储**（`liveAccumulator` arm 清 / `lastFinalizedSnapshot` 仅 `TURN_COMPLETED` 替换，DELTA-1c）+ **per-turn `distillTurn` 状态**（inject 时按动词置、`TURN_COMPLETED` 定型复位）+ 蒸馏 turn 期间 gate auto-decline + **拆分豁免**（in-flight 绑 `distillTurn` 护 tier-2 / `reapMode` 位绑 idle-reap，DELTA-3）+ `collected` 位（`codex_await` 收取置位、不刷 liveness）+ 注册背景 timer / 私有监听器句柄供 `stop` 清理 + 完成后按 `reapMode` 转 reap-eligible。
- **`manager.mjs`**：
  - `_runDistilledTurn(handle, prompt, {timeoutMs, background})` —— 置 `distillTurn` → **idle 校验（非 idle 报错/`waitForIdle`，绝不 steer-into-mode，DELTA-2）** → `inject` → 阻塞 `waitForIdle`（同步）或背景挂私有 `TURN_COMPLETED` 监听器 + death timer。
  - `delegate(opts)`：`opts.handle` 给了 → `_live(handle)` idle 校验后续期蒸馏 turn（不 stop）；否则 `start({push:false, reapMode: background?"after-completion":(keep_alive?"until-stop":"default"), label})` → `_runDistilledTurn` → 仅默认模式（`!background && !keep_alive && !handle`）才 stop。
  - `await(handle, attachTimeoutMs)`：私有监听器 race attach 窗口（谓词 `distillTurn`），返回终帖 / running / partial-on-death。
  - idle-GC：`after-completion` handle 在 `TURN_COMPLETED` 后 reap-eligible，**独立于 `reapIdle` 开关**（DELTA-3，默认生效）；`until-stop` 仍受 `reapIdle` 门控（保守）。
  - 连接死检测路径：收束背景监听器 + 推死亡帧。
  - **`DEFAULT_MAX_HANDLES` 8 → 1024**（用户强化：离谱天花板）。
- **`tools.mjs`**：`codex_await` 定义 + `codex_delegate` `handle`/`background`/running 返回分支渲染。
- **`_build-server.mjs`**：注册 `codex_await`；改人读「nine tools」串 → 「ten tools」+ 补 `codex_await` 描述 + `codex_delegate` 续期/背景描述更新。
- **`plugin.json`（DELTA-4，关键 —— 非仅文档 chore）**：`MAX_HANDLES.default` 8 → 1024 + description「默认 8」→「默认 1024」。**因 `.mcp.json` `CODEX_MAX_HANDLES=${user_config.MAX_HANDLES}` 会把 plugin.json 的 `default` 作 env 注入、压过代码常量** —— 不改则代码 1024 生产永不生效（empty-string 陷阱家族，见记忆 cc-plugin-runtime-deps）。

### 4.2 drift-guard 落点面（B1 —— 照旧稿字面实现会构建失败）

`handle.mjs`、`tools.mjs`、`manager.mjs`、`_build-server.mjs` 均是 **byte-exact drift-guarded vendored 文件**（`test-selfcheck.mjs` 断言 vendored ≡ source）。改后必须 `bun plugins/codex-subagent/scripts/sync-core.mjs` re-vendor。**「9 工具」断言须同步改为 10**（已逐一 grep 核准，非计数而是**排序全名集字符串**，`codex_await` 排在最前）：
1. `plugins/codex-subagent/test-selfcheck.mjs:56,60-61` —— boot-smoke 注释「9-tool」+ 硬断言 `toolNames.sort().join(",") === "codex_answer,codex_delegate,…,codex_stop"`（插 `codex_await,` 于串首 + 计数文案）。
2. `claude-remote-3rd/codex-broker/scenarios/mcp-tools-contract.mjs:414,420` —— 注释「9 tools」+ 硬断言 `names.join(",") === "codex_answer,codex_delegate,…,codex_stop"`（同上插 `codex_await,`）。
3. `_build-server.mjs` 人读「**nine tools**」散文串（`src/mcp/` 与 `plugins/codex-subagent/mcp/` **两侧 vendored 拷贝**）。

**另**：`DEFAULT_MAX_HANDLES` 改动的**操作性真源是 `plugin.json` 的 `MAX_HANDLES.default`**（见 §4.1，必改 1024），代码常量仅 env-unset 回落；并同步 ARCHITECTURE §6 / userConfig 文档的「8」口径（live-doc）。`plugin.json` 是插件原生文件（非 vendored），不走 drift-guard。

---

## 5. 验收标准 / Acceptance criteria

$0 manager/handle-level contract（住 `codex-broker/scenarios/`，`FakeCodexClient` + `delegatingConnector` + `simulateExit` + capturing-transport oracle；**时序类 AC 用可注入时钟 / 手动触发 timer，不用墙钟 sleep** —— 记忆 revert-fix-to-prove-test-non-vacuous）：

- **AC1 向后兼容（行为等价）**：`delegate({prompt})` 阻塞返回终帖且 handle 被 stop（不在 map）；断言返回形状 + gate-auto-decline 归属不变。
- **AC2 背景 spawn**：`delegate({prompt, background:true})` 立即返回 `{handle, status:"running"}`；turn 完成 `manager.notify` 被调**一次**带蒸馏正文；handle 仍活。
- **AC3 留活阻塞**：`delegate({prompt, keep_alive:true})` 阻塞返回后 handle 仍在 map、可再驱动。
- **AC4 蒸馏续期动词**：`codex_delegate({handle:h, prompt2})`（h idle）起蒸馏续期 turn → `codex_await(h)` 返回**新**终帖；不 stop。
- **AC4b 模式由动词定、handle 不锁类型**：同一 handle 上先 `codex_delegate({handle})` 蒸馏 turn（`codex_await` 读到）、再 `codex_send` 原始 turn（`codex_poll` 读到、`codex_await` 仍返回上一蒸馏快照）、再 `codex_delegate({handle})` 蒸馏 turn（`codex_await` 读到新快照）—— 交错驱动全部正确。
- **AC4b 模式由动词定、handle 不锁类型**：同一 handle 上先 `codex_delegate({handle})` 蒸馏 turn（`codex_await` 读到）、再 `codex_send` 原始 turn（`codex_poll` 读到、`codex_await` 仍返回上一蒸馏快照）、再 `codex_delegate({handle})` 蒸馏 turn（`codex_await` 读到新快照）—— 交错驱动全部正确。
- **AC4c 两存储不丢前一快照（DELTA-1c）**：定型快照 S_A 后 arm 蒸馏 turn B；B 定型前 `codex_await` 阻塞/返回 running（**永不返回空**）；B 中途 `simulateExit` → 返回 partial + 死状态、**S_A 不被静默丢**。
- **AC4d busy handle：delegate idle-only、send 可 steer（DELTA-2 修正）**：`codex_delegate({handle})` 打到有在飞 turn 的 handle → 报错或 `waitForIdle`，**绝不** steer-into-mode（断言累积器/gate 归属不跨界）；而 `codex_send(handle, text)` 打到有在飞 turn 的 handle → **原生 `turn/steer` 成功注入**（不起新 turn、不改在飞 turn 模式），验「给运行中后台 codex 发消息」走 send。
- **AC5 同步转异步挂起**：`codex_await(runningHandle, X)`（手动时钟未触发完成）→ 返回 `status:"running"`、turn 未 interrupt、累积器仍收集；**结尾 `codex_stop` 断言无 unhandledRejection**（兜 H1）。
- **AC5b await 谓词键 distillTurn（DELTA-1b）**：一个在飞 **raw** turn（`codex_send`）+ 有旧蒸馏快照时 `codex_await` **立即返回旧快照**（不阻塞在 raw turn 上）；无旧快照则报错（不永久阻塞）。
- **AC6 事后重挂完整性**：接 AC5，完成后 `codex_await` 返回**从 turn 开始的完整**蒸馏终帖（非从重挂时刻起算）；可反复。
- **AC7 send 不复活**：`codex_send(unknownHandle)` 报错含指路串；`codex_send(liveHandle, text)` 起原始 turn 成功。
- **AC8 背景超时单帧**：`delegate({background:true, timeout_ms:X})` turn 超 X（手动触发 death timer）→ 2s 有界 interrupt + 推**恰一帧** `status:"timeout"`（M2 去重）。
- **AC9 await 边界**：`codex_await` 对有定型快照的 idle handle 立即返回；对从无蒸馏 turn 的 handle（只 `codex_send` 过）报清晰错误。
- **AC10 连接死于背景（H3）**：`simulateExit` 后背景监听器被收束 + 推死亡帧；`codex_await` 返回 partial 快照 + 死亡 status（M4）；死 timer 不挂起。
- **AC11 gate 绑定 turn 模式（H4）**：背景蒸馏 turn 期间的 gate 被 auto-decline、tier-1 不 interrupt；`codex_send` 原始 turn 的 gate 走 `codex_answer`（不被 auto-decline 吞）。
- **AC12 优雅回收默认生效（用户强化 + DELTA-3）**：一个 `after-completion`（background）handle 在 `TURN_COMPLETED` 后、经 grace 窗口或被 `codex_await` 收取一次（置 `collected`、**该收取不刷新 liveness**）→ 被 idle-GC 自动 stop 释槽，**且 `reapIdle` 默认关时仍发生**（验独立于交互 `IDLE_REAP`）；反证：`until-stop`（显式 keep_alive）handle 在 `reapIdle` 关时**不**被回收。
- **AC12b 回收后凭 thread_id resume（§2.7 身份契约）**：一个背景 handle 的 `thread_id` 在异步返回 + 完成帧中呈现；idle-GC `stop()` 回收后，`codex_resume(thread_id)` 仍复活成新 handle（验回收走 `closeThread` 不 prune registry；fake 面需合并 `delegatingConnector` auto-drive + `fakeConnector` resume+registry，rollout 磁盘存活留真机 follow-up）；`codex_N` 回收后不在 `codex_list`。
- **AC13 stop 清理（M3）**：`codex_stop` 一个背景 handle 后，死 timer 不再 fire、私有监听器已解绑（无泄漏）。
- **AC14 离谱 MAX_HANDLES 生产真源（用户强化 + DELTA-4）**：`DEFAULT_MAX_HANDLES===1024`（env-unset 回落）**且** `plugin.json` `MAX_HANDLES.default===1024`（生产经 `.mcp.json` 注入的操作性真值）—— 两处一致才使 1024 真生效；开 >8 handle 不撞旧上限。

**standing follow-up（真机 billed，非 $0 门）**：背景完成 push 在真 channel-patched claude 顶层会话的端到端渲染归属，接入下次 billed E2E。

---

## 6. 保留正确、无需改动的判断（复审确认）

- 累积器上移**非过度工程**（局部闭包无法跨背景存活，AC6 需要）—— 对抗复审确认。
- `codex_await` 独立成工具（不并入 delegate）—— 最优性复审确认：唯一阻塞式蒸馏重读（`codex_poll` 非阻塞、只回 raw）。
- turn 模式由动词定（§1.3）是对抗复审列过的合法出路「专用蒸馏续期动词」，无 arm 歧义。
- `codex_send`「不复活」澄清是纯错误信息编辑，无逻辑风险。

---

## 7. 不做 / Out of scope（record-not-adopted）

- **`attach_timeout_ms` 留在 `codex_delegate`**：单次调用完成挂起，人体工学更便捷；**未采纳** —— 让 delegate 背两个反向 timeout + 两处重复软 race（over-engineering）。挂起走 `background+codex_await`。**未来重估触发**：若单调用便利被证实为高频痛点，可加作纯便利糖（不改底层机制）。
- **handle 血统锁类型（前稿 Option A）**：一个 handle 恒 raw 或恒 distill；**未采纳**（用户 2026-07-11 否为「无聊限制」）—— 改 per-turn 动词定模式（§1.3），更强（可交错驱动、停下后任一模式唤醒）且同样无歧义。
- **distill flag 撒进 `codex_start`/`codex_poll`**：会抹掉 raw/distill 语义缝、机制外溢；**未采纳**。模式由**注入动词**（delegate vs send）区分，不靠读端 flag。
- **过载 `codex_delegate` 做纯重挂**（no-prompt delegate=只等）：契约模糊，重挂走专用 `codex_await`。
- **主动「立即 detach」信号**（阻塞中途主动转背景）：模型在同步 MCP 调用中被挂起、发不出取消信号，只能靠 attach 窗口自然降级（TaskOutput 做法）。无法做。
- **背景 handle 推流式中间输出**：刻意 `push:false` 保隔离；要看全程用 `codex_start`+`push` 原始面。
- **自动把 handle id（`codex_N`）注册为 durable label**：让 spawn 拿到的句柄本身即 resume key；**未采纳**（用户 2026-07-11 采「UUID 主 + label 辅」，§2.7）—— `codex_N` 会话内复用会跨会话撞车、registry 胀，且把 ephemeral 驱动态错当持久身份。durable 主键用 `thread_id`（总呈现），alias 用可选 `label`。

---

## 8. 风险 / Risks

- **累积器两存储 + per-turn arm**触及 `handle._onEvent` 核心路径 —— AC1 行为等价门 + AC4b 交错驱动 + AC4c 不丢快照 + gate-归属断言兜底。
- **豁免拆分（`distillTurn` 护 tier-2 vs `reapMode` 门 idle-reap）**是 DELTA-3 载荷核心 —— 混用会误回收显式 keep_alive handle（AC12 反证）或漏回收 background handle；`collected` 收取不刷 liveness（否则回收反被推迟）。
- **优雅回收默认生效独立于 `IDLE_REAP`**：否则默认配置下 leak 只剩 1024 单保险；`after-completion` 回收不吃 `reapIdle` 门（AC12），`until-stop` 仍吃（保守）。
- **背景 timer vs 看门狗 vs 完成监听器 vs 优雅回收**多方交互 —— 单线程串行序保证不 reap 未交付结果；死 timer 2s 有界 interrupt；M2 单帧去重；AC8/AC10/AC12/AC13 覆盖。
- **drift-guard 三断言 + 四 vendored 文件 + re-vendor**（B1）+ **`plugin.json` `MAX_HANDLES.default` 是 1024 的生产真源**（DELTA-4，非仅文档 chore，不改则代码常量被 userConfig 注入压过）—— §4.1/§4.2 枚举，plan 须逐一带到，否则构建失败 / 1024 静默失效 / 文档漂移。
- **离谱 MAX_HANDLES=1024 的资源安全依赖优雅回收真生效**：1024 并发 thread 可撑爆单 app-server child 的 fd/内存 —— 故 §2.5 默认生效回收是 1024 安全的前提，二者叠加双保险、非替代。
