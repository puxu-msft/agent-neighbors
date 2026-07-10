# codex-broker 增强 #2 / #1 / #3

## Context（为什么做）

参考 OpenAI 官方 `codex` 插件（`~/.claude/plugins/marketplaces/openai-codex/plugins/codex/` v1.0.5，非逆向的官方 app-server 参考实现）逐文件对读本仓库的 `codex-broker`，找出后者尚未覆盖的协议面与鲁棒性缺口。codex-broker 在并发多路复用、双向 steer、崩溃续跑上已超过参考实现（插件只是单活跃请求串行化的 UDS 前置），所以这不是「补齐插件」，而是插件代码暴露出 codex-broker 对**自身长命 subagent/peer 用例**的三处伤害：

- **#2 连接活体死亡**：codex-broker daemon（`broker.mjs`）从不订阅连接死亡。app-server 子进程运行中途崩溃后，所有 thread 全死，但 daemon 仍 `beat()` 谎报存活、仍 `pollOnce()` 收它服务不了的消息。（MA 后端路径 `managed-agents-api/routes/server.ts:166-179` 已有等价的 C2 death handler，但独立 daemon 没有。）
- **#1 无上下文压缩**：被反复 inject/steer 几十轮的长命 thread 迟早撞上下文墙、turn 失败。且 app-server 自带的 auto-compact turn **不可 steer**（`NonSteerableTurnKind = "review" | "compact"`），现有 `session.inject` 的 running→`turn/steer` 会对这类 turn 抛错、no-ack 热循环重投。
- **#3 alias 不回写**：`store.putThread` 存了 `alias` 但从不 `thread/name/set`，`codex resume` 或别的客户端看这些 thread 全无名。

用户决策（已确认）：**#2 = clean-exit 默认 + `reconnect` 开关**；**#1 = observe + guard**（不主动触发、opt-in 阈值默认关）；**先跑一次 billed 探针确认 wire**。

## 前置执行步骤 0 —— billed 探针（~$0.3，先做）

写一个 `codex-broker/scenarios/probe-nonsteerable.mjs`（探针、跑完可留作 $0-skip 的文档化脚本或删除），经 `connectCodex` 驱真 codex：thread/start → 一个小 turn → `thread/compact/start` 启一个 compact turn → 捕获它的 `turn/started` id → 对它发 `turn/steer` → **打印完整 error 对象**（`message` / `data` / `rpcCode` / `JSON.stringify`）。同时记录 `thread/tokenUsage/updated`（`modelContextWindow` 是否非空、是否每 turn 触发）与 `thread/compacted`。用 `CODEX_BROKER_E2E_BILL=1` 门控。

**探针结论决定**：`isNonSteerableError` 读结构化字段的**确切路径**（`error.data.codexErrorInfo` vs 嵌套）——确认后让 guard 读结构化字段、正则仅作兜底保留；若探针不便触发也不阻塞，防御式实现（结构化 + 正则双读）本就正确。

### 探针已跑（2026-07-04，$0.3，结论已锁）

- steer 一个 compact turn 被拒：`error.message` = **`"cannot steer a compact turn"`**、`error.rpcCode` = **-32600**；结构化 marker 在 **`error.data.data.codexErrorInfo`** = `{"activeTurnNotSteerable":{"turnKind":"compact"}}`（比设计猜的 `error.data.codexErrorInfo` **深一层**，后者是 undefined）。→ `isNonSteerableError` 读 `error.data.data.codexErrorInfo`，正则兜底必须匹配 `"cannot steer a compact turn"`（schema 推导的 `/non-steerable/` **不匹配**真消息）。
- `thread/tokenUsage/updated` **会**触发、`modelContextWindow` 非空（观测 258400）、`total.totalTokens` 有值 → 阈值策略可行。
- `thread/compacted` **不触发**（schema 已 deprecated，真完成信号是 `contextCompaction` ThreadItem）→ **不依赖** `thread/compacted` 派生事件，`EVENT.COMPACTED` 从 `item/completed` 的 `contextCompaction` item 派生（而非 notification）。
- 记入 memory `codex-appserver-nonsteerable-wire`。

### 复审已跑（对抗 subagent，采纳其发现，修订如下）

- **HIGH-1**：`broker.mjs` 无 `this.parentId`（parentId 只存在 relationship 上）。#2 subagent reconnect 必须在 `relationship.close()` **前**从旧 relationship 捕获 `{parentAlias, parentId}` 再回种，**不是** `this.parentId`。
- **HIGH-2 + HIGH-3 + MEDIUM-5（合并简化）**：放弃 in-memory `pendingInjects` 队列 + `_flushDeferred`（破坏 at-least-once：deferred 文本被 ack 掉却只在内存、连接死即丢；且 flush 与 pollOnce 有序性竞争）。改为 **deferred 就不 ack、靠 bus 重投**——bus 本就是持久队列。session.inject 遇 non-steerable turn 时返回哨兵 `INJECT_DEFERRED`，relationship 见哨兵**跳过 ack**（下轮 poll 重投；compact 期间每秒重试一次、忙轮询可忽略，compact 完成后 idle→turn/start 成功再 ack）。**无内存队列、无 flush、无重入、无排序竞争、原生 at-least-once**。
- **MEDIUM-3**：#2 reconnect **不** skip 命名——`thread/name/set` 是否跨 resume 保留无保证，且 setName 幂等 best-effort，reconnect 后照常 setName（丢 `_namedThread=true` skip 那步）。
- **MEDIUM-4**：探针用的是**手动** compact；生产真实触发是 app-server **auto**-compact。guard 只在 `isRunning`（compact turn 发过 turn/started）时生效。已知风险：若 auto-compact 不发 turn/started，thread 显 idle、inject 走 turn/start 撞进 compact 中——但 guard 防御式：turn/start 若也被拒（非 activeTurnNotSteerable）走正常抛错路径、不 ack、重投。收尾 billed e2e 顺带观察 auto-compact 是否发 turn/started。
- **MEDIUM-2**：#2 reconnect 必须用 `this._connect(this.cwd)`（可注入工厂）**而非** `connectCodex`，否则 $0 测试无法给 fake client。
- **LOW-1**：`FakeCodexClient`(`_lib.mjs`) 无 `exitPromise`；#2 需扩展 `_lib` 或测试内造双子暴露可控 `exitPromise`+`exitError`。
- **LOW-2**：peer `setName(msg.from)` 的 `from` 已确认 IntercomBus poll 恒填（`m.from`），`!name` guard 兜底。

## 确认的 wire 契约（来自 `.generated/`，无需探针）

| 用途 | method | params | response |
|---|---|---|---|
| #1 触发压缩 | `thread/compact/start` | `{ threadId }` | `{}` |
| #1 压缩完成(notif) | `thread/compacted` | `{ threadId, turnId }` | — |
| #1 token 压力(notif) | `thread/tokenUsage/updated` | `{ threadId, turnId, tokenUsage:{ total:{totalTokens,...}, last, modelContextWindow:number\|null } }` | — |
| #3 命名 | `thread/name/set` | `{ threadId, name }` | `{}` |
| #3 命名更新(notif) | `thread/name/updated` | `{ threadId, threadName? }` | — |

**steerability 关键事实**：`CodexErrorInfo` 含 `{ activeTurnNotSteerable: { turnKind: NonSteerableTurnKind } }`；`Turn` 对象**无 kind 字段**——无法主动预知活跃 turn 是否 compact/review，只能在 `turn/steer` 被拒时**反应式**得知。

**共享树说明**：三项**都不碰 `transport.mjs`**（另一会话的热文件）。#2 只读 `connection.client.exitPromise`/`.exitError`（已存在）。#1/#3 都改 `protocol.mjs`/`session.mjs`/`events.mjs`——按下方顺序串行化以避免自撞。

## 实现（按提交顺序）

### 提交 1 — #3 `thread/name/set`（最小、隔离，先做）

改 `protocol.mjs`、`session.mjs`、`relationship/subagent.mjs`、`relationship/peer.mjs`、`events.mjs`(仅加 `NOTIFY.THREAD_NAME_UPDATED` 常量 + RAW 透传，不加专用 EVENT)；新增 `scenarios/name-set-contract.mjs` + selfcheck 新 tier。

- `protocol.mjs`：`METHOD.THREAD_NAME_SET`；`threadNameSetParams({threadId, name})`。
- `session.mjs`：`async setName(name)` — **best-effort**（失败只 warn、绝不破坏 thread），near `interrupt`。
- **命名时机**（关键）：
  - **peer** `peer.mjs:91` `_adopt`+`_persist` 后 `void peer.session.setName(msg.from)`（`msg.from` 在 openThread 时已知，不 await 进 accept 循环）。
  - **subagent** parent 惰性绑定，openThread 时未知——在 `handleInbound` 首次 bind 设 `this.parentAlias` 后、用一次性 `_namedThread` flag `void this.session.setName(this.parentAlias)`。（注意 `broker._startSubagent` 存的 `reg.alias` 是 broker 自己的 bus 别名「codex」、非 parent，故命名归 relationship 层。）
- 测试：subagent 首次 inbound 后发**恰一次** name/set(name===parentAlias)、第二次不再发；peer openThread 后发 name/set(name===msg.from)；name/set 抛错**不**拒绝 handleInbound、turn/start 照发、消息照 ack。

### 提交 2 — #1 压缩 observe + steerability guard

改 `protocol.mjs`、`events.mjs`、`session.mjs`；新增 `scenarios/compact-contract.mjs` + selfcheck 新 tier。**策略 = observe + guard，不主动触发**（app-server 自带 auto-compact；阈值触发会与内建竞争、且忙 thread 极少在阈值跨越那刻恰好 idle）。

- `protocol.mjs`：`METHOD.THREAD_COMPACT`；`NOTIFY.TOKEN_USAGE_UPDATED`、`NOTIFY.COMPACTED`；`threadCompactParams({threadId})`。
- `events.mjs`：`EVENT.TOKEN_USAGE`(`{threadId,turnId,total,contextWindow}`)、`EVENT.COMPACTED`；`normalizeNotification` 加两 case（保持中立事件缝、不泄漏 method 名）。
- `session.mjs`（承重部分）：
  - 构造器加 `this.tokenUsage=null`、`this.compactPending=false`。（**无** pendingInjects 内存队列——见 HIGH-2 修订。）
  - 导出哨兵 `export const INJECT_DEFERRED = Symbol("inject-deferred")`。
  - **guarded steer**：改写 `inject` 的 running 分支——`turn/steer` 被拒时若 `isNonSteerableError(error)` 则**返回 `INJECT_DEFERRED`（不抛、不入队）**；否则照抛（保 expectedTurnId mismatch 等真失败）。`isNonSteerableError` 读 `error.data.data.codexErrorInfo` 的 `activeTurnNotSteerable` 键 + 正则兜底匹配 `"cannot steer a compact turn"`（探针锁定）。
  - **relationship 层**（subagent.mjs / peer.mjs）：`inject` 返回 `INJECT_DEFERRED` 时**不 push 到 accepted**（不 ack）——bus 下轮 poll 重投，compact 完成后 idle→turn/start 成功再 ack。原生 at-least-once、无内存队列、无 flush、无重入/排序竞争。
  - **manual compact**：`async compact()`（running 时置 compactPending、idle 时 `_doCompact()`）；`_doCompact()` best-effort。**compactPending 在 `onNotification` 的 TURN_COMPLETED（idle）时兑现**（这一处仍需要一个「turn 完成后若 compactPending 则 _doCompact」的钩子，但它只跑 compact、不重放 inject，故无 HIGH-3 的重放抛错问题）。
  - `EVENT.COMPACTED` 从 `item/completed` 的 `contextCompaction` item 派生（探针证实 `thread/compacted` notification 不触发）。
  - **opt-in 阈值（默认 OFF）**：`onNotification` 处理 `EVENT.TOKEN_USAGE` 时，仅当 `opts.autoCompact===true && contextWindow!=null && total/contextWindow >= (opts.compactRatio??0.85)` 才 `this.compact()`。默认不触发、仅暴露开关。
- 测试：tokenUsage→EVENT.TOKEN_USAGE 无 method 泄漏；`contextCompaction` item→EVENT.COMPACTED；running 时 inject 遇 activeTurnNotSteerable（error.data.data.codexErrorInfo 或消息 `"cannot steer a compact turn"`）**返回 INJECT_DEFERRED 不抛**、relationship **不 ack**（消息留在 bus 待重投）；turn/completed 后重新 poll→turn/start 成功→ack；**generic steer 拒绝仍抛**（回归守卫）；compact() running 时延后至 turn/completed、idle 时立即；阈值 opt-in 开启 0.9 触发一次、默认关不触发。

### 提交 3 — #2 连接活体死亡（orchestration only，最后做）

只改 `broker.mjs`；新增 `scenarios/connection-death.mjs` + selfcheck 新 tier。**不碰 transport.mjs。**

- 构造器加 `this.onFatal = deps.onFatal ?? ((e)=>process.exit(1))`、`this.reconnect = deps.reconnect ?? false`、`this.maxReconnectAttempts ?? 3`。
- `start()` 建 connection 后 `this._watchConnectionDeath()`：订阅 `connection.client.exitPromise`。
- `_onConnectionDeath(deadClient)`：stale 守卫（`connection.client!==deadClient||stopped` 直接返回）；**立即** clear beat/poll/sweep timer（止住假存活+假收信）；`reconnect` 则 `_reconnect()`，否则 `shutdown()`（保留 thread 行供 resume）+ `onFatal(err)`。
- **clean-exit 默认**：与 MA 侧 C2 handler 语义一致；README 已把连接死亡定义为「accepted tradeoff, mitigated by resume」——clean-exit + supervisor 重启正是该兜底。诚实标注：`bin.mjs` 无 supervisor，clean-exit 会真停服务直到外部重启（故提供 reconnect 开关）。
- **live-reconnect（opt-in `reconnect:true`）**：进程内重启、复用现成 resume 机器（bounded retry + backoff，耗尽则 shutdown+onFatal）：① **先从旧 relationship 捕获** `const prev = { alias: this.relationship?.boundParent, id: this.relationship?.parentId }`（HIGH-1：parentId 只在 relationship 上、broker 无此字段），再 `relationship.close()`；② 新 `this._connect(this.cwd)`（MEDIUM-2：用可注入工厂**非** `connectCodex`，否则 $0 测试无法注入 fake）+`CodexConnection`+writePidfile；③ 从 **store** 重建 relationship：peer 走 `reconcileOnBoot`→`new PeerRelationship({resumed})`；subagent 需 `resumeThread(store 里自己行的 threadId)`+`makeRelationship`+**回种 parent 绑定**（`rel.parentAlias=prev.alias`、`rel.parentId=prev.id`；**不** set `_namedThread`——MEDIUM-3：resume 后照常 setName、名字幂等 best-effort），resume 失败则 drop 行开新；④ 重启 beat/poll/sweep；⑤ 新 client 上 re-arm `_watchConnectionDeath`。是 boot 路径的严格超集、继承其全部鲁棒性。
- 测试：复用 `broker-restart.mjs` 的 fake-client/fake-bus/temp-sqlite。fake client 给可控 `exitPromise`+`exitError`，注入 `onFatal`。**clean-exit**：resolve exitPromise 后断言 beat/poll timer 停（死后无新 bus.beat/poll）、连接 close、onFatal 收到 err、thread 行仍在（可 resume）。**reconnect**：`connect` 工厂第 2 次返回新 fake client（mint 不同 threadId）、resolve 首 client exitPromise，断言新 client 发 `thread/resume`(持久 threadId)、subagent `boundParent`/peer `peerCount` 保留、beat/poll 恢复。

## 每提交收尾
- 每提交后 `bun test-selfcheck.mjs` 必须绿（每提交追加一 tier，改 `test-selfcheck.mjs` 末尾 PASS banner+tier 数、README 的 `bun test-selfcheck.mjs` 行）。
- 共享树纪律：一律 `git add -- <本单元路径>` / `git commit -- <路径>`，提交前 `git diff --cached --name-status` 验只含自己文件；**绝不** `git add -A`/`-am`。conventional commits。

## 活文档收尾
- `codex-broker/README.md`「Pooling, peer mode & crash-resume」段：加活体死亡行为 + 压缩 + 命名回写。
- `CHANGELOG.md`：每项一条。
- `docs/decisions/` 三个 ADR（沿现有 dated 格式）：`2026-07-04-codex-broker-connection-death.md`（clean-exit vs reconnect）、`-context-compaction.md`（observe vs active-trigger）、`-thread-naming.md`——各记决策 + 被否方案。

## Verify（端到端）
1. **探针**（步骤 0）：`CODEX_BROKER_E2E_BILL=1 bun scenarios/probe-nonsteerable.mjs` 打印真 error 封套、确认 guard 字段路径。
2. **每提交** `bun test-selfcheck.mjs`（$0，含各新 tier）绿。
3. **billed 回归**（收尾一次）：`CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-subagent.mjs` 确认 #1/#3 未破坏既有双向 steer 回合。
4. **对抗复审**：每边界派独立 subagent 审「发现+修复方案」、修完回到同一复审者双边闭环；三件全落地后再派一道合并态全仓收尾（docs/CHANGELOG/ADR 对账、接缝、孤立 spec、commit 声称 vs 代码）。
