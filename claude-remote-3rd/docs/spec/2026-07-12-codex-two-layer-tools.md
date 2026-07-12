# Spec — codex 工具两层化 + 双层 ring filter

> 规格说明(what & why)。实施计划(how)另见配套 plan。源在 `codex-broker`,plugin 是 drift-guarded vendored 拷贝;本 spec 的行为改动落在 broker 源,`bun scripts/sync-core.mjs` 再生成。
>
> 关联:[ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md)、[async-parity spec](2026-07-11-codex-delegate-async-parity.md)、plugin [ARCHITECTURE](../../../plugins/codex-subagent/docs/ARCHITECTURE.md)。

## 1. 动机 / 问题

当前 codex-subagent 暴露 10 个平级 `codex_*` 工具,存在两处结构缺陷:

**(a) 高低层语义纠缠、能力被 `codex_spawn` 独占。** 「蒸馏收集」(把一个 turn 的多条输出折叠成单条终帖、由 `codex_await` 阻塞收取)在实现上硬绑 `codex_spawn`:

- `armDistillTurn` 全代码库只由 `spawn` 内部调用一次(`manager.mjs`),`codex_send` 起的 turn 无法被蒸馏;
- `codex_await` 谓词只认 `handle.distillTurn`,对 `send` 的 raw turn 直接返回 `idle`;
- `reapMode: after-completion` 未暴露给 `codex_start` 工具面(只有 `keep_alive`)。

结果:一套本应正交的能力(异步起 turn、蒸馏收集、自动回收)被打包成 `spawn` 专属,`start+send+poll` 组合无法复现,形成人为的不可替代。

**(b) ring buffer 内容类型被上游硬性丢弃,违背 richest-context-flow。** `BUFFERED_KINDS` 仅纳入 6 种事件(`MESSAGE`/`TURN_STARTED`/`TURN_COMPLETED`/`TOKEN_USAGE`/`COMPACTED`/`ERROR`)。codex app-server 实际发出的 `reasoning`/`commandExecution`/`fileChange`/`mcpToolCall`/`plan` 等 `item/completed` 通知全部被归为 `EVENT.ITEM` 后在 `_onEvent` 的 `if (!BUFFERED_KINDS.has(...)) return` 处**无差别丢弃**,poll 永远拿不到、无法回溯。消费者没有任何手段看到 codex 的推理与工具轨迹。

## 2. 目标 / 非目标

**目标:**
1. 把工具面**显式分两层**:低层原语(`ll_*`,完整内部参数面)+ 高层编排(裸名,精简参数面)。
2. **正交化**:移除低层的 `distill` 概念;`codex_await` 泛化为「等任意 turn 出结论」;`spawn` 降格为低层原语的预设组合糖。
3. **双层 ring filter**:入口(ingest)决定什么写进 ring,出口(consume)决定每次读出什么;拓宽归一化,让 codex 富内容(reasoning/tool/plan)可被纳入与读取。
4. **一套符合直觉的默认配置**:结果导向、深挖 opt-in。**不追求向后兼容**——这是破坏性重构,默认值按「什么最符合委派直觉」重新设,而非还原现状。

**非目标(YAGNI):**
- delta 流(`*/textDelta`、`*/outputDelta`,逐 token)纳入 ring —— 明确不做,只处理完成态 `item/completed`。
- `ll_send` 的 per-turn 入口 filter 覆盖 —— 入口只做 handle 级;per-turn 覆盖列 backlog。
- filter 预设档(preset profiles)—— 先用类别数组,预设可后加。
- 旧 `codex_*` 工具名的 alias 兼容 —— **用户已决定不保留**(见 §7)。

## 3. 工具两层化

单 MCP server、单进程(CC 的 `.mcp.json` 一条目 = 一 stdio 进程,`McpCodexManager` 内存态进程内共享)。分层是**面向模型消费者的命名信号 + 参数面裁剪**,不是进程/后端拆分。共享内存 → 高层 spawn 出的 handle 可被低层续驱,反之亦然,零成本。

### 3.1 低层原语 `ll_*`(完整内部参数面)

| 工具 | 职责 | 新增/变更参数 |
|---|---|---|
| `ll_start` | 开 handle | 新增 `reap_mode`(after-completion\|until-stop\|null)、`ingest_categories`(入口 filter,见 §4) |
| `ll_send` | 注入(idle→start / running→steer) | 不变 |
| `ll_poll` | 抽干 ring | 新增 `categories`(出口 filter) |
| `ll_await` | 阻塞收取任意 turn 的**蒸馏结论**(泛化,见 §5) | 不变(不加 categories;深挖过程用 `ll_poll`) |
| `ll_answer` | 应答 gate | 不变 |
| `ll_interrupt` | 取消活跃 turn | 不变 |
| `ll_stop` | 关闭 handle | 不变 |
| `ll_list` | 枚举 handle | 不变 |
| `ll_resume` | 重挂持久 thread | 新增 `reap_mode`、`ingest_categories` |

低层暴露所有内部旋钮:`push`/`push_body`/`push_filter`/`push_categories`(§4.4 推送轴)、`reap_mode`、`ingest_categories`、`label`、`keep_alive`、身份透传(`base_instructions` 等)。

### 3.2 高层编排(裸名,精简参数面)

| 工具 | = 低层组合 | 暴露参数(精简) |
|---|---|---|
| `spawn` | `ll_start(reap_mode=after-completion\|until-stop, push=true) + inject` | `prompt`(必需)、`handle?`、`keep_alive?`、`label?`、`timeout_ms?`、身份透传、`sandbox?`、`approval_policy?`、`push_filter?` |
| `await` | `ll_await` | `handle`(必需)、`attach_timeout_ms?` |

> `spawn`/`await` 均不暴露出口 `categories`——它们收的是**蒸馏结论**(单条折叠 text,不 poll ring)。要按类别**深挖过程事件**(reasoning/command/…)用 `ll_poll(handle, {categories})`——那才是「看过程」的面。「await=收结论 / poll=看过程」的分工清晰,避免悬空接口。

高层**隐藏**的内部旋钮:`reap_mode`(内部按 `keep_alive` 定 after-completion/until-stop)、`ingest_categories`(高层默认全收进 ring)、`push_body` 细节、`push`(spawn 内部强制 true)。

**命名裁定(用户决定):** 高层用**裸名**(`spawn`/`await`),不冠 `codex_` 前缀——wire 名 `mcp__codex__spawn` 由 server 名 `codex` 兜底已含 codex。低层 `ll_*`。旧 `codex_start`/`codex_send`/…/`codex_spawn`/`codex_await` **全部改名,不保留 alias**。

**同操作高低层各注册一份:** 若一个操作高低层都要(如 `await`),分别注册 `await`(精简)与 `ll_await`(全参),**不合并**——因为低层会新增全面的内部参数,这些不一定希望在高层暴露。参数各自独立。

### 3.3 模块化(high call low)

依赖单向:高层 handler 只调 manager 的低层原语(`manager.spawn()` 内部调 `start()`+`session.inject()`,已是现状)。`_build-server.mjs` vendored 共享核心不变,broker shell 与 plugin shell 各注入自己的 SDK/zod。

## 4. 双层 ring filter

### 4.1 类别 taxonomy(归一化标签)

拓宽 `events.mjs` 的 `normalizeNotification`:把 `item/completed` 的各 `item.type` 映射到稳定类别标签,而非笼统 `EVENT.ITEM`。

**强制核心(filter 永远通过,入口出口双豁免):**
- `message` — agentMessage,codex 主动消息/结论(委派核心交付物,关掉工具即失去意义)
- `gate` — requires-action 审批门(本就走 gate map、不经 ring,任何 filter 都碰不到)
- `error` — 错误(绝不静默吞,`never-swallow-errors`)

**控制面类别(出口恒过,入口可挡):**
- `lifecycle` — turn-started/completed、token-usage、compacted。**出口 filter 恒放行**(与 message/gate/error 一样恒过 `ll_poll` 出口)——它是驱动方的**控制面**而非 verbose 富内容:纯 `ll_poll` 循环靠 `turn-completed` 感知 turn 何时结束,默认藏掉会让基础 poll 驱动反直觉(「poll 了却不知做完没」)。**入口轴仍可挡**:`ingest_categories` 排除 lifecycle 可让 message-only handle 不把它写进 ring(省内存)。注意 await 判完成、watchdog 计时走 `_onEvent` 独立路径,不受任一轴影响。

**可选富内容类别(出口默认关,opt-in 才读):**
- `reasoning` — 推理/思考
- `command` — 命令执行轨迹
- `file-change` — 文件改动轨迹
- `mcp-tool` — MCP 工具调用轨迹
- `plan` — 计划更新

**交互/通知二分(重要正交性):** 所有可选类别都是**纯通知**(单向、不需回复)。一切**要求交互**的都收敛在强制 `gate` 类别(codex 的 server request:command-approval / file-change-approval / permissions / user-input / mcp-elicitation)。**同一底层动作有两条独立 wire 消息**:通知帧 `item/completed`(轨迹,走 `normalizeNotification`)与审批请求帧 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`(gate,走 `classifyServerRequest`→gate map)。「做了什么」(command/file-change 通知)与「准不准做」(gate)因此解耦——关掉 `command` 出口 filter 只是不看命令播报,该命令的审批门照样从强制 `gate` 送达。故双层 filter 作用域被干净限制在"只读通知面",**不可能影响交互正确性**。

### 4.2 入口 filter(ingest)

- 参数:`ll_start` / `ll_resume` 的 `ingest_categories`(handle 级)。
- 语义:一个 turn 产出的事件,哪些可选类别**写进 ring**(作用于 `_push` 之前)。没写进的**永久不可回溯**。
- 默认:**全收**(所有可选类别都进 ring)—— richest-context-flow,别在上游丢。
- 强制核心永远写入,不受此参数影响。

**⚠️ 顺序不变量(强制实现约束):** 入口 filter **只能 gate `_push`**(handle.mjs:355/414),必须严格排在以下四处**之后**——它们都在现状 `_onEvent` 里早于 `_push`,承载 filter 之外的机制,绝不可被入口 filter 的早 `return` 提前吞掉:
- gate 分支(handle.mjs:298-327,提前 return + 存 gate map)
- lifecycle 追踪(handle.mjs:330-338 的 `turnStartedAt` / `completedAt`,喂 watchdog 计时与 after-completion reap 判据)
- 累积器无条件累积 + finalize(§5.1,喂 await 结论)
- **turn-completed nudge 发射 + `suppressNudge` 复位**(handle.mjs:365-367):这两个动作现状在 `_push` 之后,但**必须移到入口 gate 的早 return 之前**——否则当 `ingest_categories` 排除 lifecycle 时,`TURN_COMPLETED` 被入口 gate 拒→早 return→①通用 nudge 不再发、②`suppressNudge` 不复位(粘到下一轮)。即:入口 filter 只影响「进不进 ring」,**绝不**影响推送轴与 per-turn 标记复位。

即:关掉 `lifecycle` 入口类别只影响它**进不进 ring / 被不被 poll 读到**,**绝不**影响 `turnStartedAt`/`completedAt` 追踪、nudge 发射、`suppressNudge` 复位(它们都走 filter 之前的独立路径)。一个照直觉在 `_onEvent` 顶部加过滤的实现会静默打断计时/收敛/gate/推送——明令禁止。

### 4.3 出口 filter(consume)

- 参数:`ll_poll` 的 `categories`(每次调用)。**只有 `ll_poll` 有出口 `categories`**——它是「看过程」的面,读 ring 里的富事件。`ll_await`/`await`/`spawn` 收蒸馏结论(不 poll ring),故无 categories。
- 语义:本次**读出**哪些**可选富内容**类别。ring 里有的按调用意图裁剪。
- **默认(不传 `categories`)= `[]` = 强制核心 `message + gate + error` + 控制面 `lifecycle`**。即默认 `ll_poll` 给「结论 / 审批门 / 错误 / turn 边界+token」——恰好是驱动一个 turn 所需的最小控制面。**富内容**(reasoning、command、file-change、mcp-tool、plan)默认不读,想深挖再显式开。
- `categories=["reasoning","command"]`:核心 + lifecycle + 这两类富内容(**叠加语义**:lifecycle/message/gate/error 恒在,`categories` 只增开富内容;无需也不必把 lifecycle 写进 categories)。
- 强制核心 + 控制面 `lifecycle` 永远读出,不受此参数影响;`categories` 只门控富内容类别。
- **⚠️ 无 category 的合成事件恒通过**:watchdog 注入 ring 的 `stale` / `turn-stalled` 运维告警、以及 `dropped` / `near-cap` 都**没有** `category` 字段。出口 filter 判定必须让「`category == null` 的合成事件」**恒放行**,绝不能因「不在 requested 集合」而把 runaway/turn-stalled 告警静默吞掉。即出口 gate 语义(`CONSUME_ALWAYS = FORCED ∪ {lifecycle}`):`category == null`(合成)→ 通过;`category ∈ CONSUME_ALWAYS`(message/gate/error/lifecycle)→ 通过;富内容类别 → 仅当在 requested 集合。
- **游标语义**:出口 filter 是**每次调用的即时视图**,不改变投递进度——被 filter 跳过的 fresh 事件仍推进 `deliveredSeq`,下次换 `categories` 也读不回(它已过游标)。要「未读类别下次仍可读」需 per-category 游标(YAGNI,列 backlog)。

### 4.4 与既有 push 机制的接缝(读 / 推 两轴解耦)

三条正交轴,各管各的,互不破坏:
- `push_filter`(all/tagged/gated-only)语义**不变**——专管「`message` 类别中哪些触发实时 push」(sentinel `⟦to-claude⟧` 逻辑)。
- 出口 `categories`——纯粹的**读取轴**:决定哪些可选类别进入 `ll_poll` 的**读出**。**不**连带触发 push。
- 新增 `push_categories`(handle 级,默认空 = 仅 message 走既有 push_filter 路径)——独立的**推送轴**:决定哪些可选类别的完成态触发实时 push。

**为何拆读/推两轴**:「我想在 poll 里读到 reasoning」(读意图)与「把每条 reasoning 实时推给我」(推意图)是两回事。若把二者绑定(开类别即连带每条完成态实时推),而类别 push 又无 `push_filter` 那样的节流开关,会造成**实时 push 洪泛**——push 是稀缺可靠资源(仅内联直驱有效、落顶层 stdout,见 push 路由墙)。故类别 push 走独立的 `push_categories`,默认不推,与「push_filter 只管 message」的现状对齐。

## 5. await 泛化 + 移除 distill

- **谓词泛化**:`ll_await` / `await` 从「只认 `handle.distillTurn`」改为「有活跃 turn 就等它完成;空闲返回上一轮 finalized snapshot 或 `idle`」。
- **累积器泛化**:结果累积器从 spawn 专属 `armDistillTurn` 泛化为**每个 turn 都维护**(ring 本就对所有 turn 在写,近零成本);turn 完成即 finalize 一个 snapshot 供 await 收取。
- **移除 `distill` 概念**:低层工具面无此词。「蒸馏」不再是一个模式,只是「await 内部把本 turn 多条 message join 成一条」的实现细节。
- **spawn 重定位**:`spawn` 不再靠"蒸馏"立身,其真正价值是**一次性异步编排 + 自动生命周期**(fire-and-forget 立即返回、完成即自动 reap、`timeout_ms` 死亡兜底、push 完成帧)。"只回结论"下放为 `await` 通用能力。

### 5.1 移除 `distillTurn` 的耦合改动(必须一并完成)

现状 `handle.distillTurn` 布尔是**四重开关**,不是单纯蒸馏标记(handle.mjs:342/348、498、533;manager.mjs:717)。移除它必须同时定义以下替代,否则实施会出现**双推 / 空 snapshot / 误杀 billed turn**:

**引入统一 per-turn 标记 `backgroundTurn`**(取代 `distillTurn` 的「本 turn 是 spawn 发起的后台 turn」语义):由 spawn 的注入路径置 `handle.backgroundTurn = true`,在 `TURN_COMPLETED`(和 `interrupt` 定型)后复位 `false`。它承接下述 (3)(5)(6) 三处 load-bearing 判别。同时 `suppressCompletionNudge` 改名 `suppressNudge`(与 `backgroundTurn` 同源、per-turn)。

1. **累积器折叠门 → 无条件累积**:现状仅 `if (this.distillTurn)` 才把 MESSAGE/ERROR/TOKEN_USAGE 折进 `liveAccumulator`(handle.mjs:348)。泛化后**删除此门**,对所有 turn 无条件累积。
2. **累积器复位点 → 迁至 `TURN_STARTED`**:现状复位在 `armDistillTurn`(spawn 在 inject 时调,handle.mjs:225),raw `ll_send` turn 不经过 arm。泛化后复位必须迁到 `TURN_STARTED` 事件(handle.mjs:330),否则 raw turn 的 await snapshot **text 恒为空**。旧的 `armDistillTurn` 一并移除。
3. **nudge 抑制 → `suppressNudge`(防双推)**:现状 `distilledCompletion = TURN_COMPLETED && distillTurn`(handle.mjs:342)判别「此完成属 spawn turn(rich 帧已在路上,抑制通用 turn-completed nudge)」。改用 `suppressNudge`,否则 spawn turn 完成会 rich 帧 + 通用 nudge **双推**。
4. **spawn busy 判别简化**:`spawn` 续跑 busy 检查(manager.mjs:717 `activeTurnId != null || distillTurn`)简化为纯 `activeTurnId != null`。
5. **watchdog tier-2 豁免 → `backgroundTurn`(防误杀 billed turn)**:现状 `inFlightExempt = this.distillTurn || this.gatedPinned`(handle.mjs:533)——后台 spawn 长 turn 无人 attend 时豁免 runaway interrupt。移除 distillTurn 后**必须**改为 `inFlightExempt = this.backgroundTurn || this.gatedPinned`,否则无人照看的 billed spawn 长 turn 会被 watchdog **误杀**(违反 §5.3 spawn 编排保留)。
6. **interrupt 定型 → 泛化到任意在飞 turn**:现状 `interrupt()` 里 `if (this.distillTurn) { finalizeDistillTurn(); completedAt=... }`(handle.mjs:497-500)。泛化后**任意在飞 turn**(累积器已泛化)在 interrupt 时都定型 partial 快照 + stamp completedAt,不再门控于标记。`reclaim-contract` AC15 测此路径。

### 5.2 await 泛化的防丢边(miss-the-edge)

**行为变更**:`await` 现在会阻塞等 `ll_send` 起的 raw turn(旧:直接返回 idle)。这是正交化的预期结果。

现状 `raceTurnCompletion`(handle.mjs:256-284)注册私有 TURN_COMPLETED 监听器后只复检 `openGate`,**不复检 `activeTurnId == null`**。泛化为「有活跃 turn 就等」后,await 反应式地打在**可能即将完成**的 raw turn 上,窗口显著变宽:若 TURN_COMPLETED 恰在监听器注册前触发,新监听器**丢边**,await 空等满 `attach_timeout_ms`。

**要求**:`raceTurnCompletion` 注册监听器后**立即复检** `this.session.activeTurnId == null`,命中即 `finish("completed")`。**⚠️ 只复检 `activeTurnId == null`,绝不用 `|| this.lastFinalizedSnapshot`**——`lastFinalizedSnapshot` 跨 turn 存活(two-slot 语义,handle.mjs:101),若纳入 recheck,则「spawn turn1 完成→keep_alive→ll_send 起 turn2 在飞→await」会因 turn1 旧快照命中而**立即返回 turn1 陈旧结论**,而 turn2 还在跑(违反「有活跃 turn 就等」)。`activeTurnId` 是唯一正确的「本轮是否真在飞」判据。对齐 `session.waitForIdle` 进门先查(session.mjs:141-144)。

### 5.3 spawn 编排机制在两层下全保留

spawn 降格为糖,但以下私有编排机制**不下放、不删除**(只是内部改调低层原语):death-backstop 定时器、one-shot TURN_COMPLETED 完成帧监听器 + `(handle,turnId)` 去重、`suppressNudge` + `backgroundTurn`(见 5.1)、reap-persist 快照落盘(见 §7.2 provenance)。

**spawn/await 均无出口 `categories` 参数**:二者收蒸馏结论(spawn 立即返回、结论经 `formatCompletion`:text/tokens/errors,或后续 `await` 收取;await race 完成读 `lastFinalizedSnapshot`——都不 poll ring)。想按类别**深挖过程事件**用 `ll_poll(handle, {categories})`。避免悬空接口。

## 6. 归一化拓宽(events.mjs)

**权威类型:** `claude-remote-3rd/codex-broker/src/codex/.generated/v2/ThreadItem.ts`(camelCase item.type;现状 `events.mjs` 已按 camelCase 匹配)。注意**不是** `ResponseItem.ts`(那是 Responses API 的 snake_case 变体,与 `item/completed` wire 无关)。

- `item/completed` 各 `item.type` → 类别标签:`agentMessage→message`(不变)、`reasoning→reasoning`、`commandExecution→command`、`fileChange→file-change`、`mcpToolCall→mcp-tool`、`plan→plan`、`contextCompaction→compacted`(不变,归 lifecycle)。
- 新增被纳入 ring 的事件携带**结构化 payload**(据 ThreadItem.ts 实际字段,**不可照直觉命名**):
  - `reasoning`:`summary: string[]` + `content: string[]`(**无 `reasoning_text`**;提取须走这两个数组)。
  - `command`:`command: string`(命令串)+ `cwd` / `status` / `exitCode` / `aggregatedOutput` / `durationMs`。
  - `file-change`:路径在 `changes: FileUpdateChange[]`,`FileUpdateChange = { path, kind, diff }`(**无顶层 `path`**;取路径走 `item.changes[].path`)。
  - `mcp-tool`:`server` / `tool` / `arguments` / `result` / `error` / `durationMs`。
  - `plan`:`{ id, text }`。
  - richest-context-flow:传完整 item 作 payload,渲染层再裁剪。
- delta 类通知(`*/textDelta`、`*/outputDelta`)**明确丢弃**、不入 ring(非目标 §2)。

**分类维度(M5,实现契约):** 现状 reasoning/command/fileChange/mcpToolCall 全塌成单一 `EVENT.ITEM` + `itemType`(events.mjs:68),而 ring 的 `BUFFERED_KINDS` 按 `EVENT.*` kind 键控。两层 filter 的类别判定**统一按 `category` 字段**(而非 EVENT.kind):归一化时给每个纳入 ring 的事件打一个稳定 `category` 标签,ring 事件、poll、filter 全链路读同一个 `category` 字段。`message`/`error` 保留各自 EVENT.kind 且映射到强制 category;lifecycle 类(turn-started/completed/token-usage/compacted)映射到 `lifecycle` category。**禁止**给每个富类别新增 EVENT.kind(避免 BUFFERED_KINDS 与 category 两套分类漂移)——单一 `category` 维度是唯一分类真源。

## 7. 迁移 / 破坏性变更

这是一次**破坏性重构,不提供向后兼容**(用户决定)。

- **默认输出变了**:`ll_poll` 出口默认 `[]` → 给 `message + gate + error + lifecycle`(核心结论/门/错误 + turn 边界/token 控制面)。相比旧 `codex_poll`,富内容(reasoning/command/…)默认不出,想要须显式传 `categories`。这是有意的直觉化,不是回归。(`await` 收蒸馏结论,不受出口 filter 影响。)
- **工具改名**:所有 `codex_*` 名 → 高层裸名(`spawn`/`await`)/ 低层 `ll_*`,**无 alias**。**工具总数 10 → 11**(9 个 `ll_*` + `spawn` + `await`)。
- **`await` 语义变更需同步文档**:`await` 现在阻塞等 raw(`ll_send`)turn(旧:只收 spawn 结论)。除机械改名外,`codex-driver.md` / `driving-codex-subagent/SKILL.md` 里「await 只收 spawn 结论」的**叙述语义**也要改。

### 7.1 改名影响面完整清单(sweep 必须覆盖;用 `rg -uu` 或 `grep -a`——本仓库 grep 是 ugrep -I 包装会跳过含 NUL 的文件如 manager.mjs,见 [[grep-wrapper-skips-binaryish-files]])

**A. 会硬失败的断言/字符串(最易漏,非注释代码面):**
- **`plugins/codex-subagent/test-selfcheck.mjs:60-61`** + **`claude-remote-3rd/codex-broker/test-selfcheck.mjs`**:boot-smoke **硬断言排序后的精确工具名串 + 「exactly 10 tools」**。改名 + 数量变 11 → 必红,须改名单与计数。
- **`claude-remote-3rd/codex-broker/scenarios/mcp-server-smoke.mjs:24`** + **`mcp-tools-contract.mjs:371`**:「10 tools registered」类断言,须更新为新计数。
- **manager.mjs / handle.mjs 内联的面向模型错误串**(load-bearing 提示,非注释):manager.mjs:466/504/719/809 等(`codex_send never starts...`、`codex_await never starts...`)。
- **tools.mjs 每个 handler 的 receipt 文案**:如 line 50/69/198 的 `Drive it with codex_send/codex_poll...`。

**B. 源码 + vendored(drift-guard 连带 re-sync):**
- 待改 broker 源:`src/codex/events.mjs`、`src/mcp/{handle,manager,tools}.mjs`,**外加 `src/codex/session.mjs`**(注释引 `codex_await`/`codex_answer`)。
- `bun scripts/sync-core.mjs` 再生成 plugin vendored 拷贝;`test-selfcheck.mjs` drift-guard 断言 vendored ≡ source。

**C. 用户面 / marketplace:**
- **`plugins/codex-subagent/.claude-plugin/plugin.json`**(插件 description + 多条 userConfig 描述引 `codex_start/stop/spawn`,安装即可见)。
- **`.claude-plugin/marketplace.json`**(仓库根,描述串引多个 `codex_*`)。

**D. 活文档:**
- plugin `docs/`(ARCHITECTURE/README/ROADMAP/BACKLOG/CHANGELOG)、`agents/codex-driver.md`、`skills/driving-codex-subagent/`、`_build-server.mjs` 的 `instructions` 串。
- broker 级:`claude-remote-3rd/{CHANGELOG,ROADMAP}.md`、`codex-broker/README.md`、`docs/decisions/2026-07-04-codex-mcp-face.md`(ADR-034)+ `decisions/README.md`、MCP server instructions 串。

**E. 历史/归档(判定是否加「已改名」注解,不必逐字重写):** `docs/spec|plan` 下历史文档、`docs/archive/REVIEW.md`、跨支柱引用(仓库根 README、`docs/memory/*`、`exp/*`)。

**已核实无需改:** 两个 `.mcp.json`(仅 env 变量);`hooks/hooks.json`(仅 sweep/ensure-deps);`agents/codex-driver.md` frontmatter 无 `tools:` allow-list(继承全工具,无机械白名单失配);**manager 方法名不变**(`manager.spawn/await/start`)→ MA/broker 复用不受工具改名影响。

### 7.2 reap-persist 快照 provenance

累积器改「每 turn finalize」后,spawn turn 之后若又跑 raw turn,`lastFinalizedSnapshot` 会被后者覆盖;reap 时点重读(manager.mjs:402)可能落非 spawn 结论。实现要求:spawn 的 one-shot 完成监听器在 spawn turn `TURN_COMPLETED` 瞬间把快照存入 `handle._backgroundSnapshot`(= 该 turn 的 finalized 快照);reap-persist 落盘时读 `handle._backgroundSnapshot ?? handle.lastFinalizedSnapshot`。即用 **spawn turn 完成瞬间**的快照,而非 reap 时点重读。此写入点在实施计划里必须落到具体代码(不能只在散文提)。

### 7.3 既有测试迁移(移除 distillTurn/armDistillTurn 的连带)

移除 `armDistillTurn` / `distillTurn` / `suppressCompletionNudge` 会使**多个既有 scenario 硬崩**(直接 `TypeError`,非软红),它们全部接进 broker `test-selfcheck` 分层。实施**必须**用一个专门 Phase 重写这些测试到新模型(TURN_STARTED 复位 + `backgroundTurn` 标记 + 泛化 await 谓词),否则 `test-selfcheck` 全绿结构性不可达。受影响文件(scenarios/):`await-contract`、`spawn-accumulator-contract`、`spawn-async-contract`、`gate-yield-contract`、`reclaim-contract`、`mcp-handle-contract`。迁移映射(旧写法→新等价)由实施计划 Phase 2b 逐条给出。仅这 6 文件引用旧 API;内部名(`finalizeDistillTurn`/`_distillRaces`/`raceTurnCompletion`/`snapshotOrPartial`)零测试触及,可随实现去 distill 化重命名。

**两处契约反转(旧不变量在新模型下必须删除,非机械替换):**
1. **await 阻塞 raw turn(await-contract AC5b)**:旧「raw turn 在飞时 await 立即返回旧快照 / idle、不阻塞」**不再成立**——泛化后 await 认 `activeTurnId`,会 race 该 raw turn。迁移须重设计该断言:短 timeout 断言 `running`,或窗口内 emit completed 断言新 raw turn 的 completed 快照。
2. **累积无两槽隔离(spawn-accumulator AC4c)**:旧「raw(unarmed)turn 不改动 distilled 快照」的隔离**消失**——所有 turn 无条件累积、完成即 finalize。迁移须改断言为「raw turn 完成也 finalize 覆盖快照」。two-slot no-loss 仅保留「在飞 turn 完成前上一快照存活」这一层,不再区分 distilled/raw。

**`mcp-handle-contract` 出口默认无影响(已核实)**:其所有 `poll()` 断言只碰 message/gate(强制核心)+ poll 内部 notice(dropped/near-cap);watchdog 系列直读 `handle.buffer` 绕过出口 filter。故出口默认 `[]` 对该文件零影响,无需改 `poll(["lifecycle"])`。

## 8. 测试策略

- **归一化单元测试**:各 `item.type` → 正确 `category` 标签 + payload 提取(按 §6 实际字段:reasoning 的 summary/content 数组、file-change 的 changes[].path、command 的 command 串);delta 被丢弃。
- **双层 filter 测试**:入口 filter 决定 ring 内容(未纳入的永不可 poll);出口 filter 裁剪富内容读出(叠加语义);核心 + lifecycle 两层恒通过;默认 `[]` → 出 message+gate+error+lifecycle,富内容不出。
- **顺序不变量测试(M1)**:关掉 `lifecycle` 入口类别时,`turnStartedAt`/`completedAt` 仍更新(watchdog 计时/reap 判据不受影响);gate 与累积器 finalize 不被入口 filter 提前吞;**turn-completed nudge 仍发、`suppressNudge` 仍复位**(推送轴不受入口 filter 影响)。
- **合成事件放行测试(B2)**:出口 filter 下 `stale`/`turn-stalled`/`dropped`/`near-cap`(无 category)恒出现在 poll 输出,不被 `categories=[]` 吞掉。
- **watchdog 豁免测试(B5)**:`backgroundTurn` 的长 turn 无人 attend 时不被 tier-2 runaway interrupt 误杀;raw 长 turn 无人 attend 仍被兜底 interrupt。
- **既有测试迁移(§7.3)**:6 个受损 scenario 重写后全绿,覆盖同一行为契约(不丢测试价值)。
- **await 泛化测试**:await 阻塞等 raw(send)turn 完成;空闲返回 snapshot/idle;多 turn 累积器每轮在 TURN_STARTED 重置;**防丢边**(§5.2):TURN_COMPLETED 恰在监听器注册前触发时 await 立即返回 completed 而非空等。
- **双推回归(B1/§5.1.3)**:spawn turn 完成时只推 rich 完成帧,**不**同时推通用 turn-completed nudge;raw send turn 仍照常 nudge。
- **累积器复位(§5.1.2)**:raw `ll_send` turn 的 await snapshot 非空(累积器在 TURN_STARTED 复位后被喂)。
- **spawn = 组合糖 等价性**:spawn 行为可由 `ll_start(reap_mode,push)+ll_send+await` 复现(除 death-backstop/reap 编排);spawn 机制(death-backstop、suppressNudge、reap-persist provenance)保留。
- **push 三轴正交性**:`push_filter` 语义不变;`push_categories` 默认空(类别不推);类别 push 走独立轴、不套 sentinel。
- **改名断言更新**:test-selfcheck / mcp-server-smoke / mcp-tools-contract 的工具名串与计数(11)更新;drift-guard vendored ≡ source。
- **契约/billed E2E**:住在 broker `scenarios/`,接 `test-selfcheck.mjs` 分层;真机验富类别在真 codex 输出下的归一化(reasoning summary/content、fileChange changes[]、command 等真实 payload 形态,§9)。

## 9. 未决 / 风险

- **富类别真机 payload 形态**:`item/completed` 的 reasoning/command/fileChange/mcpToolCall 在真 codex 下的确切字段结构需 billed 探(`.generated/` TS 类型给出静态形状,真机核实提取逻辑)。
- **改名影响面广**:破坏性改名 + 无 alias,sweep 遗漏会导致文档/skill 引用失效;须 `intercom-sweep` 全类型 grep 收尾。
- **ring 内存**:入口默认全收使 ring 承载更多完成态事件(仍粗粒度、`MAX_BUFFERED` 上限保护);delta 已排除,量可控。
- **默认精简 vs 可发现性**:出口默认 `[]`(message+gate+error+lifecycle,即最小控制面)最符合委派直觉,但富内容默认不可见,依赖工具描述把可选富类别讲清楚,否则消费者可能不知道能开 reasoning/command 深挖。缓解:工具描述显著列出富内容类别 + 叠加语义标注。
