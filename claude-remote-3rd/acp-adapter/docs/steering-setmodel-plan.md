# Phase E — steering + setModel 实施计划

> **✅ SHIPPED（2026-07-07，commits `f8335eb`..`8c6c441`，T1-T8 全部落地）。** 本计划已完成实施;下方 checkbox 保留为历史实施记录(未逐一勾选,完成态以此 banner + git 历史为准)。**当前如何/为什么的权威活文档是 [`steering-setmodel-as-built.md`](steering-setmodel-as-built.md)** —— 读那份看最终架构(A1 状态机、gate 拆分、setModel 真相源、orphan 四路径、wire 契约)。D-E 真门结果见本文末「D-E 门结果」节(claude 2.1.186 PASSED)。5 个 must-fix(RC-1/2/4/5/6)+ 4 个待决项(RC-1 gate split / A2 / B3 / B4)均按计划落地,每任务独立对抗复审至双边闭环 + 合并态全面收尾审(无阻塞)。
>
> **For agentic workers:** REQUIRED SUB-SKILL: 用 superpowers:subagent-driven-development(推荐)或 superpowers:executing-plans 逐任务实施。步骤用 checkbox(`- [ ]`)跟踪。
>
> 文档约定：中文正文 + 英文术语/代码保持英文半角。所有命令、`bun`/`git`/`tsc` 均从 `claude-remote-3rd/acp-adapter/` 运行。

**Goal:** 让长命 local backend 支持 in-flight steering(忙时第 2 个 prompt 推入活输入而非拒绝，`claude` 自行 merge 或 FIFO）+ 显式 forced-interrupt-and-redirect + `setModel`（经 ACP `session/set_config_option` 配置项面）。

**Architecture:** 建立显式的多轮 turn 状态机（`queued → active → settled(end_turn|cancelled|steered)`，一个 `result` 恰有一个 owner，orphan = 无 owner 的 result），据此**重写** consumer 的 turn/orphan 核心；把 `session.ts` 的 `enter()` 单闸拆成 prompt-op vs control-op 两种语义（长命下第 2 个 prompt 不拒、steer）；`markActive`/busy 按会话跨度而非 per-`prompt()` finally 驱动；`recreateQuery` 的 quiescing 不变量随 steer 失效后改为 settle/交接活跃轮；setModel 沿 SDK 活 query 的 `setModel()` + `initializationResult().models` 经配置项面暴露（首 init 后晚广告）。

**Tech Stack:** Bun（`bun test` / `bun run typecheck` / `bun run lint`）、TypeScript、`@agentclientprotocol/sdk@1.0.0`(config-option 面为 @experimental)、`@anthropic-ai/claude-agent-sdk`(2.1.201)。

## Global Constraints（每个任务隐含包含）

- **共享 git 工作树**：另一会话正在 `session.ts`/`consumer.ts` 上并行做 server 前端。**只 `git add -- <明确路径>`，绝不 `git add -A`/`-am`**；提交前 `git diff --cached --name-status` 验暂存集只含自己文件；conventional commits 经 `git commit -F`；改这两个热文件前先 announce、小步落绿。
- **每阶段全绿门**：`bun test`（exit 0，`bunfig.toml` 强制**每文件覆盖率 ≥80%**）+ `bun run typecheck` + `bun run lint`。
- **`src/reducer/reduce.ts` 逐字不动**（golden 契约）。
- **fake 保真**：可编程 fake 必须复现 PoC #2 的真实 steer 帧型（assistant + tool_use + tool_result 部分 turn-1 → **然后** steer echo → assistant(steer) → 一个 result），不是「echo-2 立即」的 happy path——否则自洽非 oracle。
- **D-E 真-`claude` 门**（不入 CI）：steer cutover 提交前跑一次——一次真 steer（tool 轮 → 1 合并 result + 前 prompt cancelled+steered）+ 一次真 FIFO（原子轮 → 2 result），种子是 `scenarios/steer-poc*.ts`；隔离 `CLAUDE_CONFIG_DIR` + `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…`。
- **每阶段独立对抗复审到共识**（设计 + 代码 + 用 mutation 探针验测试非空）后再 pathspec 提交；复审是**双边闭环**（修完回到同一复审者确认）。

## Wire 契约（类型/方法名/字段已逐字核验，写死不留 TODO）

> 本节兑现 **RC-6**（setModel surface 面细节）：SDK config-option 面为 @experimental、方法名/字段/能力位逐字核验。本节是**静态 wire 事实**（SDK `.d.ts` 逐字核验，round-1 对抗复审 B 全部命中）。**行为假设**（steer 恰产 1 个合并 result 等）另见下方「行为假设与失败模式」节，**不**属于此处「已核验写死」范畴。

- **被取代轮 settle**：标准 `stopReason: "cancelled"`（`StopReason` 是封闭 zod 枚举 `end_turn|max_tokens|max_turn_requests|refusal|cancelled`，`types.gen.d.ts:2974`，**无 "steered"**）+ `PromptResponse._meta.claudeCode.steered`（`_meta` 字段存在，`types.gen.d.ts:2963` PromptResponse）。被取代轮**不报 usage**。
- **`_meta.claudeCode.steered` 形状**：`{ steered: true; byPromptUuid?: string; bySessionMessageId?: string }`（取代轮的 id，用于 link）。
- **setModel 面**：方法名 `session/set_config_option`（`AGENT_METHODS.setConfigOption`，`acp.d.ts:35`）；handler `Agent.setSessionConfigOption(params: SetSessionConfigOptionRequest): SetSessionConfigOptionResponse`（`acp.d.ts:1594`，可选）。请求判别：`{value, type:"boolean"}` 或 `{value: SessionConfigValueId}`（select 无 type 判别）+ `sessionId` + `configId`；响应 `{ configOptions: SessionConfigOption[] }`（全量回传）。
- **配置项晚广告**：`SessionNotification` 的 `sessionUpdate: "config_option_update"` 分支 → `ConfigOptionUpdate { configOptions: SessionConfigOption[] }`（`types.gen.d.ts:3826`）。
- **model 配置项**：`SessionConfigOption` 的 `{type:"select"}` 变体 = `SessionConfigSelect { currentValue: SessionConfigValueId; options: SessionConfigSelectOptions } & { id: SessionConfigId; name: string; category?: "model"|... }`。取值来自 `query.initializationResult()`→`SDKControlInitializeResponse.models: ModelInfo[]`（`ModelInfo { value; displayName; description; ... }`，`sdk.d.ts:1149`）。
- **能力门控**：`clientCapabilities.session?.configOptions`（`ClientSessionCapabilities.configOptions?: SessionConfigOptionsCapabilities`）。该能力对象只有 `boolean?`、**无 `select?`**——故 model(select) 无法干净 capability-gate：门控于「能力对象存在与否」，接受中立客户端可能不建模 select 项。
- **SDK setModel**：`Query.setModel(model?: string): Promise<void>`（`sdk.d.ts:2206`）。

## 已定决策（本次与用户敲定，不再 relitigate）

- **RC-1 gate split** → **enter 加 op-kind 参数**：`enter(session, id, { op: "prompt" | "control" })`，单一序列化点。
- **A2 模型广告时机** → **advertise-after-first-init**：首 query init 后经 `config_option_update` 通知发出。
- **B3 setModel 时序** → **hold-pending + next-turn**：首 prompt 前暂存、首 `createQuery` 应用为 `options.model`；轮中 `query.setModel()` 作用于下一轮，当前轮不受影响。
- **B4 forced interrupt** → **纳入 Phase E，作为最后一个子阶段**：`_meta.claudeCode.interrupt: true` 的第 2 prompt → `query.interrupt()` 然后 push。
- DE-2/DE-3/DE-4 见 spec，不变。

## 行为假设与失败模式（round-1 对抗复审 A 提出，显式声明——非「已核验写死」）

以下是**行为**层面的假设，只有 PoC n=1 观测支撑，不能当静态 wire 事实：

- **BA-1「tool 轮 steer 恰产 1 个合并 result」仅 PoC #2 n=1**。若某交错下被取代轮**确实**多发一个自己的 result（例：steer 发生在 turn-1 近完成时），失败模式是**良性但错误**：不挂（两 deferred 都 settle，`activateTurn` 的 `pendingOrphanResults=0` backstop + FIFO 兜底），但取代者可能拿到错误 usage/stopReason。**缓解**：① 富 fake 必须能 emit「steer echo 后 2 个 result」的偏差型（不止 happy-path 1 result），Task 5 加一条断言此时不 double-settle、不挂；② D-E 真门（T7）加探针记录 tool 轮 steer 的 result 计数是否恒为 1。
- **BA-2「interrupt 后紧接 steer」的 SDK 行为无 PoC**。cancel×steer 交错下 `settleSteered` 抹掉 `cancelled` 标志（`activateTurn` 置 `cancelled=false`）→ 若 SDK 同时为被 interrupt 的 turn-1 发收尾 result **又**合并 turn-2，turn-1 收尾 result 变 stray，usage 可能归错。**不挂**（FIFO backstop）。**缓解**：D-E 真门加「cancel 后立即 redirect」探针；forced-interrupt(T8) 走 user-cancel 路径（turn-1 期待自己的 orphan），与 steer 路径分开，测试须显式断言两路径 orphan 记账不串。
- **判别子本身 SOUND**（SDK 单条全序流，echo-vs-result 先后确定，PoC #2/#3 两向实证 RC-3）；风险只在「把『echo 早于 result』下游等同于『恰 1 result』」（=BA-1）。

**测试预言机纪律（贯穿 T5/T6/T7）**：每条**正常/期望**交错测试**必须显式断言取代者/新轮的 usage 与 stopReason**，不能只断「两 deferred 都 settle / no hang」——良性失败模式（usage 误归）对「no hang」不可见（[[self-consistent-needs-independent-oracle]]、[[pass-null-clean-not-self-validating]]）。**例外**：BA-1 divergence（偏差型）测试**显式豁免**为只断安全性（不挂、不 double-settle），因该偏差下 usage 归属本就不精确（B2 接受）。富 fake 的 orphan result 必须按真 SDK FIFO 排在**后续 echo 之前**，否则 cancel-then-steer 测试自洽非 oracle。

---

## A1 — 多轮 turn 状态机（planning 首先定义，orphan 核心据此**重写**）

这是全计划的承重定义。当前 consumer 的 orphan 机制（`pendingOrphanResults`、`cancelledResultSeen`）是为**恰好单轮在飞**造的（其 kickoff 明说跨轮 orphan 属 Phase E、在串行模式下 provably-unreachable）；steer 让它可达，故按**部分重写**预算，不是重验。

### 状态与不变量

每个 `Turn` 有显式状态字段 `state: "queued" | "active" | "settled"`，settle 时带 `outcome: "end_turn" | "cancelled" | "steered"`（其中 `steered` 是 `cancelled` 的一个子类，wire 上仍是 `cancelled` + `_meta.steered`）。

- **queued**：`submit` 已把 stamped user message push 进活 `input`、deferred 未 settle、其 echo 尚未回来（或回来但另一轮 active）。
- **active**：其 echo 已回来且它是当前 output 归属者。**至多一个 active turn**（`activeTurn`）。
- **settled**：deferred 已 resolve/reject，从 `turnQueue` 移除。

**核心不变量**：
1. **一个 `result` 恰有一个 owner** = 当前 active turn（若无 active 且队头是 echo-less 本地命令，则 `ensureActiveTurn` 提升队头）。
2. **orphan = 无 owner 的 result**：一个被 cancel/steer 取代的轮，其 SDK 侧仍可能产出一个 terminal `result`；该 result 无 owner，必须被 skip + scrub（`resetTurnScratch`，防 usage 泄漏进后续轮）。
3. **判别子（PoC #2/#3 实证，RC-3 已证两向）**：后一轮的 echo 在前一轮 **active 且未 settle**（其 result 未见）时到达 ⟺ 前一轮被 **steer/取代**；后一轮 echo 严格晚于前一轮 result ⟺ **FIFO**（已由既有 echo→activate + result→settle 机制正确处理）。

### 关键状态转移（含 spec 点名的待钉交错）

| 事件 | 前置 | 动作 |
|---|---|---|
| **新 echo 命中队列中 turn X** | `activeTurn === null` | `activateTurn(X)`（FIFO 常规） |
| **新 echo 命中 turn X（steer）** | `activeTurn === Y ≠ X`, Y 未 settle | **先** `settleSteered(Y)`（Y settle `cancelled`+`_meta.steered`, **不 bump `pendingOrphanResults`** — RC-5），**再** `activateTurn(X)` |
| **terminal result** | 有 active turn | settle active `end_turn`+usage（owner） |
| **terminal result** | `pendingOrphanResults > 0` | skip + scrub（orphan，来自 user-cancel 的 FIFO 余波） |
| **user cancel（interrupt）某 active turn** | — | 现有路径：settle `cancelled` at trailing idle + `expectOrphanIfUnconsumed`（**保留**：user-cancel 的轮**确实**会产出自己的 result） |
| **cancel 一个 queued（未 active）轮** | 早轮在飞 | 现有 `cancel()` HIGH-3 路径：立即 settle `cancelled` + `pendingOrphanResults++`（它 push 的 input 仍 FIFO 跑出一个 orphan result）——**保留** |
| **steer 后 cancel 那个 steer(2nd)轮** | turn-1 已 settled(steered)，turn-2 active | turn-1 保持 settled；turn-2 走 user-cancel 路径（settle `cancelled` + 期待自己的 orphan）。turn-1 不再期待 result（已 steered，无自己的 result） |
| **合并后的 stray result** | 无 active turn、`pendingOrphanResults===0` | 落入现有 else 分支：无 owner → scrub（不 settle） |

### RC-5 的关键区分（steer-supersede vs user-cancel）

- **user-cancel** 一个 active 轮：SDK 侧那一轮**会**产出自己的 terminal result（interrupt 后 claude 收尾）→ `expectOrphanIfUnconsumed()` 期待一个 orphan（正确）。
- **steer-supersede**：被取代轮**永远不产出自己的 result**（唯一 result 属于取代者 turn-2）→ 若复用 `expectOrphanIfUnconsumed()` 会**错误地**期待一个 orphan → turn-2 的真 result 被当幻影 orphan 吃掉 → turn-2 挂。**故 `settleSteered()` 是一条新路径：settle `cancelled`+`_meta.steered` 但绝不 `pendingOrphanResults++`。**

### RC-4 的关键区分（recreation quiescing 不再保证 no active turn）

`recreateQuery()` 的 `takeAbortPath` 的 `if (quiescing) return` 分支原注释「D3 guarantees no active turn here」——steer 后**为假**（rewind prompt 可在 turn-1 active 时进入）。修正：quiescing 分支现在必须 settle（或显式交接）活跃轮。

**决策（round-1 复审 BLOCKER 修正）：in-place rewind 是控制类独占操作，在 session 层建模为 `op:"control"`（不是普通 prompt）。** 关键洞见（两位复审共鸣）：rewind 经普通 `prompt()` 执行（`session.ts:398/404-405/418-421`），若沿用 `op:"prompt"` 语义（RC-1 放开 prompt-vs-prompt），则 `submit({resumeAt})` 正 `await recreateQuery` 期间（`consumer.ts:501-506`）一个并发 steer prompt 会 `input.push` 到**旧 input**（`consumer.ts:569-570`），随后被 `recreateQuery` 的 `input.end()`（`consumer.ts:516`）丢弃 → 该 turn 的 echo 永不回 → **挂起**。**故带 `resumeAt`（rewind-armed）的 prompt 在 `enter` 里走 `op:"control"` 分支**：它与任何在飞 prompt/control 互斥（`controlBusy || runtime.isBusy()` 拒并发），重建窗口内不会有并发 steer 压入旧 input。「drain 既存轮」作为**双保险**（rewind 前若因竞态仍有残留轮则 settle cancelled），但主防线是 session 层的 control 独占。修正陈旧注释（`consumer.ts:294-297`）。

---

## 文件结构（创建/修改映射）

- **`src/consumer.ts`**（修改，核心重写区）：`Turn` 加 `state` 字段；新增 `settleSteered(turn, superseder)`；`activateTurn` 的 steer 分支（active≠新轮时先 settleSteered）；`submit` 去掉 D3 硬拒、改 push-always（保留 husk/queryClosed 拒）；`SessionRuntime` 加 `setModel(model?: string)` + `submit` 的 `opts` 扩展 `{ resumeAt?; interrupt?: boolean }`；`recreateQuery` 的 drain-then-recreate + 陈旧注释修复；`LongLivedQuery` 接口加 `setModel` + `initializationResult` 返回类型收窄以取 models。
- **`src/session.ts`**（修改，热文件，需协调）：`enter()` 加 `{ op }` 参数 + 拆 `session.busy` 为 `controlBusy`（控制 op）与「turn 在飞由 `runtime.isBusy()` 判定」；`prompt` 的 markActive/busy 改会话跨度驱动（RC-2）；`prompt` 解析 `_meta.claudeCode.interrupt`；`ensureRuntime` 引出 model list（`onModelsAvailable` 回调 → 晚广告）；新增 `setSessionConfigOption` handler + model 配置项构建 + 首 init 后 `config_option_update` 通知；pending-model hold。
- **`src/consumer.ts` + `src/session.ts`** 共同承载 setModel：runtime 侧 `setModel` 委托活 query；manager 侧配置项面。
- **`src/driver/local-sdk.ts`**（修改）：`createLocalQueryFactory` 的 `LongLivedQuery` wrapper 加 `setModel: (m) => q.setModel(m)`；`initializationResult` 透传 models（或新增 `getModels()`）；`options.model` 铺线（首建 hold-pending model）。
- **`src/meta-schema.ts`**（修改）：`ClaudeCodeMeta` 加 `steered?: ClaudeSteeredMeta`；新增 `interface ClaudeSteeredMeta { steered: true; byPromptUuid?: string; bySessionMessageId?: string }`；`ClaudeRequestMeta.claudeCode` 加 `interrupt?: boolean`；decode helper + 测试。
- **`src/capabilities.ts`**（修改）：`enhancedCapabilities` 加 `steering: boolean`（advertise）；可选 `configOptions` 标记。
- **`test/consumer.test.ts`**（修改）：FakeQuery 加 `setModel` 记录 + steer 帧型 emit helper；重写 D3 test（:528）为 steer/queue；新增 steer(merge)/FIFO/steer-then-cancel/cancel-then-steer/process-death-mid-steer/stray-result 契约测试 + setModel + interrupt 测试。
- **`test/session.test.ts`**（修改，热文件）：R4(:409) 保持 fork-while-busy 拒绝绿；新增 prompt-vs-prompt-不拒（steer 路由）+ control-op-while-turn-in-flight 拒 + markActive 跨 steer 保持 + setSessionConfigOption 往返 + 晚广告通知测试。
- **`test/connection.test.ts`**（修改，可选）：端到端一条 steer + 一条 setModel 经 `serve()` + `ClientSideConnection`。
- **`scenarios/steer-de-gate.ts`**（创建）：D-E 真-`claude` 门脚本（steer + FIFO），种子 `steer-poc*.ts`。
- **`docs/steering-setmodel-plan.md`**（创建，最终从 `~/.claude/plans/` 移入）：本计划落项目。
- **`plugins/.../docs` 活文档**（收尾修改）：`docs/long-lived-query-*` 或新建 `docs/ARCHITECTURE`-类，回写 steer/setModel 机制。

---

## 阶段与任务总览

分 8 个阶段，每阶段独立可测、落绿即 pathspec 提交、独立对抗复审。顺序按依赖 + 风险递增：先纯新增无回归的 meta/schema 与 setModel（不碰 turn 核心），把最难的 orphan 重写放中段用富 fake 兜住，steer cutover 前置 D-E 真门，forced-interrupt 收尾。

- **T1** `_meta.claudeCode.steered` schema + decode helper（纯新增，零回归）
- **T2** `LongLivedQuery.setModel` + factory 委托 + runtime.setModel + hold-pending model（纯新增 runtime 面）
- **T3** setModel 配置项面：manager `setSessionConfigOption` handler + model 配置项构建 + 首 init 后晚广告（`config_option_update`）
- **T4** RC-1 gate split：`enter({op})` 拆分 + RC-2 markActive/busy 会话跨度驱动（保 `session.test.ts:409` 绿）
- **T5** A1 turn 状态机重写 + `settleSteered`（RC-5）：consumer 的 push-always + steer 分支 + orphan 核心重写（富 fake 对抗交错）
- **T6** RC-4 recreation × steer：drain-then-recreate + 陈旧注释修复
- **T7** steer cutover：manager `prompt` 去 D3 硬拒、接 steer 语义 + 端到端接线；**D-E 真-`claude` 门**（提交前）
- **T8** B4 forced interrupt-and-redirect（`_meta.claudeCode.interrupt`）

每个任务的步骤遵循 TDD 微循环：写失败测试 → 跑验证失败 → 最小实现 → 跑验证通过 → 独立对抗复审到共识 → pathspec 提交。下面给每任务的**文件、接口、关键测试代码与实现骨架**。

---

### Task 1: `_meta.claudeCode.steered` schema + decode helper

**Files:**
- Modify: `src/meta-schema.ts`
- Modify: `src/capabilities.ts`（加 `steering: true` 广告）
- Test: `test/meta-schema.test.ts`（若不存在则创建；先 `grep -l steered test/` 确认现有测试文件）

**Interfaces:**
- Produces: `interface ClaudeSteeredMeta { steered: true; byPromptUuid?: string; bySessionMessageId?: string }`；`ClaudeCodeMeta.steered?: ClaudeSteeredMeta`；`ClaudeRequestMeta.claudeCode.interrupt?: boolean`；`function decodeSteered(meta: unknown): ClaudeSteeredMeta | undefined`。

- [ ] **Step 1: 写失败测试** — 断言 decode helper 从一个 `PromptResponse._meta` 提取 steered 结构，缺失/畸形返回 undefined：

```ts
import { describe, expect, it } from "bun:test";
import { decodeSteered } from "../src/meta-schema.ts";

describe("decodeSteered", () => {
  it("extracts a well-formed steered meta", () => {
    const meta = { claudeCode: { steered: { steered: true, byPromptUuid: "u2" } } };
    expect(decodeSteered(meta)).toEqual({ steered: true, byPromptUuid: "u2" });
  });
  it("returns undefined for missing / malformed", () => {
    expect(decodeSteered(undefined)).toBeUndefined();
    expect(decodeSteered({ claudeCode: {} })).toBeUndefined();
    expect(decodeSteered({ claudeCode: { steered: { steered: false } } })).toBeUndefined();
  });
});
```

- [ ] **Step 2: 跑验证失败** — `bun test test/meta-schema.test.ts` → FAIL（`decodeSteered` 未定义）。
- [ ] **Step 3: 最小实现** — 在 `src/meta-schema.ts` 加类型 + helper：

```ts
export interface ClaudeSteeredMeta {
  steered: true;
  byPromptUuid?: string;
  bySessionMessageId?: string;
}
// ClaudeCodeMeta: 加 `steered?: ClaudeSteeredMeta;`
// ClaudeRequestMeta.claudeCode: 加 `interrupt?: boolean;`
export function decodeSteered(meta: unknown): ClaudeSteeredMeta | undefined {
  const s = (meta as FrameMeta | undefined)?.claudeCode?.steered;
  if (s && s.steered === true) {
    return { steered: true, ...(s.byPromptUuid ? { byPromptUuid: s.byPromptUuid } : {}), ...(s.bySessionMessageId ? { bySessionMessageId: s.bySessionMessageId } : {}) };
  }
  return undefined;
}
```

- [ ] **Step 4: `capabilities.ts` 加广告** — `EnhancedCapabilities` 加 `steering: boolean`，`enhancedCapabilities()` 返回 `steering: true`；更新其现有测试（`grep -rn enhancedCapabilities test/`）。
- [ ] **Step 5: 跑验证通过** — `bun test test/meta-schema.test.ts` + 相关 capabilities 测试 → PASS；`bun run typecheck` + `bun run lint` 绿。
- [ ] **Step 6: 独立对抗复审到共识**（`ecc:typescript-reviewer` + mutation 探针验测试非空）。
- [ ] **Step 7: 提交** — `git add -- src/meta-schema.ts src/capabilities.ts test/meta-schema.test.ts test/<capabilities-test> && git commit -F -`，信息 `feat(acp-adapter): Phase E T1 — _meta.claudeCode.steered schema + steering capability`。

---

### Task 2: `setModel` 贯通（LongLivedQuery → factory → runtime + 单一真相源 `currentModel`）

**Files:**
- Modify: `src/consumer.ts`（`LongLivedQuery` 加 `setModel`；`SessionRuntime` 加 `setModel`；`CreateQueryParams` 加 `model?`；hold-pending 逻辑）
- Modify: `src/driver/local-sdk.ts`（wrapper 加 `setModel: (m) => q.setModel(m)`；`options.model` 铺线）
- Test: `test/consumer.test.ts`（FakeQuery 加 `setModelCalls`；测试）

**Interfaces:**
- Produces: `LongLivedQuery.setModel(model?: string): Promise<void>`；`SessionRuntime.setModel(model?: string): Promise<void>`（**husk 拒**（`queryClosed` → reject，spec:87）；单一真相源 `currentModel`：两条路径（首 prompt 前暂存、有 query 委托）都刷新它；首 `createQuery`/recreation 传 `options.model = currentModel`）；`CreateQueryParams.model?: string`。

- [ ] **Step 1: 写失败测试**（FakeQuery 先加 `setModelCalls: Array<string|undefined> = []; async setModel(m){this.setModelCalls.push(m);}`）：

```ts
it("setModel before first prompt holds pending → applied as options.model at first createQuery", async () => {
  const { runtime, ... } = makeRecordingRuntime(); // 用 makeRecordingFactory 变体，可读 calls[0].model
  await runtime.setModel("claude-opus-4-8");
  const p = runtime.submit("hi");
  const fq = await firstQuery;
  expect(calls[0].model).toBe("claude-opus-4-8");
  // settle 收尾略
});
it("setModel mid-session delegates to the live query (affects next turn)", async () => {
  const { runtime, firstQuery } = makeRuntime();
  const p = runtime.submit("hi"); const fq = await firstQuery;
  const u = await fq.takeInput(); fq.emit(echo(u.uuid!)); fq.emit(result()); await p;
  await runtime.setModel("claude-haiku-4-5");
  expect(fq.setModelCalls).toEqual(["claude-haiku-4-5"]);
});
it("setModel on a husk (queryClosed) rejects (spec:87)", async () => {
  const { runtime, firstQuery } = makeRuntime();
  const p = runtime.submit("hi"); const fq = await firstQuery;
  const u = await fq.takeInput(); fq.emit(echo(u.uuid!)); fq.emit(result()); await p;
  fq.finish(); await tick();               // stream end → husk
  await expect(runtime.setModel("m")).rejects.toThrow(/session has ended/i);
});
it("mid-session setModel updates the last-known model so recreation does not revert it", async () => {
  // setModel("A") before prompt → first createQuery model "A"; setModel("B") mid-session;
  // trigger recreation (submit {resumeAt}) → assert the recreated createQuery got model "B", not "A".
});
```

- [ ] **Step 2: 跑验证失败** — `bun test test/consumer.test.ts -t setModel` → FAIL。
- [ ] **Step 3: 最小实现** — `consumer.ts`：加 `let currentModel: string | undefined;`（**单一真相源**）。`setModel(model)`：`if (queryClosed) throw RequestError.internalError(undefined, SESSION_ENDED_MESSAGE);`（husk 拒，spec:87）；`currentModel = model;`（**两条路径都刷新它**）；`if (query) await query.setModel(model);`（有活 query 则同时委托 SDK，作用于下一轮）。`startQuery`/`recreateQuery` 把 `model: currentModel` 传入 `createQuery`（recreation 用 last-known `currentModel`，绝不回退——复审 B 轴 6 修正：中途 setModel 已刷新 `currentModel`，无陈旧覆盖）。`local-sdk.ts` wrapper 加 `setModel: (m) => q.setModel(m)`，`options` 加 `...(params.model !== undefined ? { model: params.model } : {})`。**注意**：manager 侧的 `session.configModel`（T3）与此 `currentModel` 是两层——manager 只为 wire 回显持有，真相源是 runtime 的 `currentModel`；T3 的 `setSessionConfigOption` 经 `runtime.setModel` 收敛，不另存权威值。
- [ ] **Step 4: 跑验证通过** + typecheck + lint 绿。
- [ ] **Step 5: 独立对抗复审到共识**。
- [ ] **Step 6: 提交** — `feat(acp-adapter): Phase E T2 — setModel through LongLivedQuery + hold-pending model`。

---

### Task 3: setModel 配置项面（manager `setSessionConfigOption` + model 选项 + 晚广告）

**Files:**
- Modify: `src/session.ts`（`SessionManager` 加 `setSessionConfigOption` + `noteClientCapabilities(caps)`（记录 `configOptions` 支持 flag——复审 B 轴 5：manager 早于 `initialize` 构造，需一条显式 setter 把 `clientCapabilities` 接进来）；`ensureRuntime`/factory 引出 model list → `onModelsAvailable`；首 init 后 `config_option_update` 通知；`Session` 记录加 `configModel?: string`；manager 级 `clientSupportsConfigOptions: boolean`）
- Modify: `src/consumer.ts`（`LongLivedQuery.initializationResult` 返回类型收窄以取 `models`；`CreateQueryParams`/`SessionRuntimeDeps` 加 `onModelsAvailable?: (models: ModelInfo[]) => void`；wrapper 首 init 后回调）
- Modify: `src/driver/local-sdk.ts`（factory 从已 `await` 的 `q.initializationResult()`（`local-sdk.ts:51`，现返回值被弃）读 `models`，或改用 SDK 专用 `q.supportedModels()`（`sdk.d.ts:2269`）传 `onModelsAvailable`）
- Modify: `src/agent.ts`（`setSessionConfigOption: sessions.setSessionConfigOption` 接线；**`initialize` 里调 `sessions.noteClientCapabilities(params.clientCapabilities)`** 把能力接进 manager）
- Test: `test/session.test.ts`

**Interfaces:**
- Consumes: `ModelInfo`（`@anthropic-ai/claude-agent-sdk`，`{ value; displayName; description }`）；`ClientCapabilities`（`@agentclientprotocol/sdk`）。
- Produces: `SessionManager.setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse>`；`SessionManager.noteClientCapabilities(caps: ClientCapabilities | undefined): void`（记 `clientSupportsConfigOptions = caps?.session?.configOptions != null`）；内部 `buildModelConfigOption(models: ModelInfo[], current: string | undefined): SessionConfigOption`（`{ id:"model", type:"select", name:"Model", category:"model", currentValue, options }`）。

- [ ] **Step 1: 写失败测试** — (a) 首 prompt init 后发一条 `config_option_update` 通知含 model 选项；(b) `setSessionConfigOption({sessionId, configId:"model", value:"m2"})` → 委托 `runtime.setModel("m2")` 且响应 `{ configOptions: [model with currentValue "m2"] }`：

```ts
it("advertises the model config option after the first query initializes", async () => {
  const { sdk } = fakeSdk({ models: [{ value: "m1", displayName: "M1", description: "" }] });
  const updates: any[] = [];
  const conn = { sessionUpdate: async (p) => updates.push(p.update), requestPermission: async()=>({}), notify: async()=>{} };
  const mgr = createSessionManager(conn, sdk);
  mgr.noteClientCapabilities({ session: { configOptions: {} } } as never); // 复审 NEW-1：门控要求先 opt-in
  const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
  await mgr.prompt({ sessionId, prompt: [{type:"text",text:"hi"}] } as never); // fake settles turn
  const cfg = updates.find(u => u.sessionUpdate === "config_option_update");
  expect(cfg.configOptions[0].id).toBe("model");
  expect(cfg.configOptions[0].currentValue).toBe("m1");
});
it("neutral client (no configOptions capability) does NOT receive config_option_update", async () => {
  // 不调 noteClientCapabilities（或调 {} 无 session.configOptions）；prompt 后 updates 无 config_option_update
});
it("setSessionConfigOption('model', v) delegates to runtime.setModel + echoes currentValue", async () => {
  // ... prompt once so runtime exists, spy runtime.setModel
  const res = await mgr.setSessionConfigOption({ sessionId, configId: "model", value: "m2" } as never);
  expect(res.configOptions[0].currentValue).toBe("m2");
});
it("setSessionConfigOption before the first prompt (no runtime) holds the value (seeded at first prompt)", async () => {
  // 复审 NEW-2：runtime 未 lazy-spawn 时 setModel → 暂存 session.configModel，首 prompt 时 seed 进 runtime currentModel（不 NPE）
});
```

（`fakeSdk` 需扩展支持注入 `models` + 让 fake query 的 `initializationResult()`/`supportedModels()` 返回它——先读 `test/session.test.ts` 的 `fakeSdk` 现状再对齐。）

- [ ] **Step 2: 跑验证失败** → FAIL。
- [ ] **Step 3: 最小实现** — 详见接口块。`ensureRuntime` 传 `onModelsAvailable: (models) => { session.availableModels = models; if (clientSupportsConfigOptions) void connection.sessionUpdate({ sessionId, update: { sessionUpdate:"config_option_update", configOptions:[buildModelConfigOption(models, session.configModel)] } }); }`。model list 来源：直接捕获 factory 里已 `await` 的 `q.initializationResult()` 返回值（`local-sdk.ts:51`，现被弃）读 `.models`，或用 SDK 专用 `q.supportedModels()`（`sdk.d.ts:2269`，与 `initializationResult().models` 读同一构造期缓存，无额外 IPC/spawn——复审已核等价）。`setSessionConfigOption`：`enter(session,id,{op:"setModel"})`（**只 configBusy 串行、不拒 `runtime.isBusy()`**，复审 A 修正 B3）→ **runtime 存在则** `await runtime.setModel(value)`；**runtime 未 spawn 则**暂存 `session.configModel = value`（首 prompt `ensureRuntime` 时 seed 进 runtime `currentModel`——复审 NEW-2，不留裸 NPE）→ `session.configModel = value` → `finally` 清 configBusy → 回 `{ configOptions:[buildModelConfigOption(session.availableModels ?? [], value)] }`。**capability 门控（复审 B 轴 5 修正）**：`agent.ts` 的 `initialize` 调 `sessions.noteClientCapabilities(params.clientCapabilities)` 记 `clientSupportsConfigOptions = caps?.session?.configOptions != null`；**晚广告只在该 flag 为真时发**（中立客户端不收到 `config_option_update`，满足 spec「neutral clients unaffected」）。`setSessionConfigOption` handler 始终接线（中立客户端本就不会调它）。
- [ ] **Step 4: 跑验证通过** + typecheck + lint。
- [ ] **Step 5: 独立对抗复审到共识**（重点验：晚广告不违反 D6——只在首 prompt 已 spawn 后发；capability 门控正确）。
- [ ] **Step 6: 提交** — `feat(acp-adapter): Phase E T3 — setModel via session/set_config_option + late model advertisement`。

---

### Task 4: RC-1 gate split（`enter({op})`）+ RC-2 markActive/busy 会话跨度

**Files:**
- Modify: `src/session.ts`（`enter` 签名 + `Session.controlBusy` + `Session.promptPending`；`prompt`/`loadSession`/`resumeSession`/`unstable_forkSession` 调用点；markActive/busy finally 改会话跨度）
- Test: `test/session.test.ts`（保 `:409` 绿 + 新增 prompt-vs-prompt + control-while-turn + **control-while-prompt-admitting 竞态** + rewind 独占测试）

**Interfaces:**
- Produces: `enter(session: Session, sessionId: string, o: { op: "prompt" | "control"; rewindArmed?: boolean }): void`；`Session.controlBusy: boolean`（控制 op 在飞）；`Session.promptPending: boolean`（**同步**标志——长命 prompt 从 `enter` 进入到其 turn 真正 push 进 runtime 之间的窗口；关闭 round-1 复审 B 轴 1 的 server-mode 竞态）。

**语义表（写死；round-1 复审 B 轴 1 修正——控制 op 必须查同步 `promptPending`，不能只查异步 `runtime.isBusy()`；round-2 复审 A 修正——setModel 是独立 gate，不拒 `runtime.isBusy()`）**：

| 调用者 | op | 入口设置（同步，await 前） | 拒绝条件（长命） | 拒绝条件（MA/per-turn） |
|---|---|---|---|---|
| `prompt`（无 rewind） | `prompt` | `promptPending=true` | `controlBusy` | `controlBusy \|\| promptPending`（MA 无 steer，串行拒） |
| `prompt`（rewind-armed，`resumeAt`≠undefined） | `control` | `controlBusy=true` | `controlBusy \|\| promptPending \|\| runtime.isBusy()` | 同左 |
| `loadSession`/`resumeSession`/`forkSession` | `control` | `controlBusy=true` | `controlBusy \|\| promptPending \|\| runtime.isBusy()` | `controlBusy \|\| promptPending` |
| `setSessionConfigOption`（setModel） | `setModel` | `configBusy=true` | `configBusy`（**仅串行化并发 setModel，绝不拒 `runtime.isBusy()`**——B3：轮中 setModel 合法、委托活 query、作用于下一轮） | 同左 |

- **关键**：长命 prompt-op **同步**置 `promptPending=true`（任何 `await`、含 `admitSpawn` 之前），持有至 prompt 的 `finally` 才清（覆盖整个 prompt 跨度，含 `admitSpawn`→`ensureRuntime`→`runtime.submit` push turn 之前那段——复刻旧 `session.busy=true` 同步栅栏）。控制 op 查 `promptPending || runtime.isBusy()` 堵住竞态窗口（复审 B 轴 1）。
- **setModel 独立 gate（复审 A 修正）**：`setSessionConfigOption` 走 `op:"setModel"`，只对 `configBusy`（并发 setModel）串行化，**绝不拒 `runtime.isBusy()`**——否则轮中 setModel 被拒，违反已定决策 B3。它委托**活** query 的 `query.setModel`（作用于下一轮），本就设计为可在活跃轮期间发生。
- **rewind-armed prompt 走 `op:"control"`**（A1 RC-4 决策）：对并发 prompt/control 独占，重建窗口内无并发 steer 压入旧 input。
- 长命 prompt-vs-prompt（都非 rewind）**不拒**——留给 consumer steer；MA prompt-vs-prompt 仍拒。

- [ ] **Step 1: 写失败测试** — (a) 长命第 2 prompt **不再 reject busy**（先断言「不抛 busy」，steer 落地 T5/T7）；(b) 长命在飞 prompt 时 fork **仍 reject busy**（`:409` 保留）；(c) **竞态（B 轴 1）**：注入一个挂起的 `registry.admitSpawn` 使首 prompt 停在 admit await、turn 未 push，并发 fork **仍 reject busy**（证 `promptPending` 堵窗口，非靠 `runtime.isBusy()`）；(d) rewind-armed prompt 在飞时并发 steer prompt **reject busy**——**让 rewind 阻塞在 `recreateQuery` 内**（慢 `createQuery`）再发 steer，断言仍 reject（复审建议：避免 rewind 太快完成使测试平凡通过）；(e) RC-2：steer 两并发 prompt 期间 `registry.markActive` 不被前轮 finally 置 false：

```ts
it("long-lived: a 2nd prompt while a turn is in flight is NOT busy-rejected (routed to steer)", async () => {
  const p2 = mgr.prompt({ sessionId, prompt:[{type:"text",text:"two"}] } as never);
  // Promise.race + 短 tick 断言未 reject busy
});
it("long-lived: a fork while a prompt is in flight STILL rejects busy (control op)", async () => { /* :409 语义 */ });
it("race: a fork arriving while a prompt is mid-admitSpawn STILL rejects busy (promptPending)", async () => {
  // 注入挂起的 registry.admitSpawn；首 prompt 停在 admit；并发 fork 断言 rejects /busy/
});
it("rewind-armed prompt is exclusive: a concurrent steer prompt rejects busy", async () => { /* RC-4 独占；rewind 阻塞在 recreateQuery 内时 */ });
it("mid-turn setModel is NOT busy-rejected (B3): setModel during an active turn delegates + affects next turn", async () => {
  // gated fake：turn-1 active 未 settle；mgr.setSessionConfigOption({configId:"model",value:"m2"}) 不抛 busy，
  // 委托活 query.setModel("m2")，turn-1 不受影响；断言 op:"setModel" gate 不查 runtime.isBusy()
});
it("RC-2: markActive stays true across a steer (no mid-steer false)", async () => {
  // spy registry.markActive；两并发 prompt，turn-1 finally 不得置 false while turn-2 在飞
});
```

- [ ] **Step 2: 跑验证失败** → FAIL。
- [ ] **Step 3: 最小实现** — `enter` 按语义表（`rewindArmed` → control 分支；`setModel` → configBusy-only）；长命 prompt 入口**同步** `session.promptPending = true`（任何 await 前），`finally`：`session.promptPending = false; if (!session.runtime?.isBusy()) registry?.markActive(id, false);`（会话跨度）。控制 op 的 `controlBusy`、setModel 的 `configBusy` 各自独立 set/clear。MA `op:"prompt"` 同步 set `promptPending`。**注意（复审 A2 NEW-B）**：`resumeAt` 在 `prompt` 里只**peek**（读不清）以决定 `rewindArmed` 传 `enter`；`session.resumeAt = undefined` 的**清**保留在 `enter` 成功之后的 try 内——否则被 busy-reject 的 rewind-armed prompt 会在抛错前清掉截断点，客户端重试静默丢失 rewind（[[never-swallow-errors]]）。**绝不**把 `session.ts:404-405` 的「读+清」整块前移到 `enter` 之前。
- [ ] **Step 4: 跑验证通过** — 全 `test/session.test.ts` 绿（尤其 `:409` fork-while-busy + R4）。
- [ ] **Step 5: 独立对抗复审到共识**（重点：MA 非回归——per-turn prompt-vs-prompt 仍拒；`:409` 绿；RC-2 markActive 跨 steer 不 false）。
- [ ] **Step 6: 提交** — `refactor(acp-adapter): Phase E T4 — split enter() prompt vs control gate + session-span markActive (RC-1/RC-2)`。

---

### Task 5: A1 turn 状态机重写 + `settleSteered`（RC-5 + DE-1 push/steer）— consumer 核心

**这是最难最险的任务。** 先在 `test/consumer.test.ts` 建富 fake steer 帧型 helper，再重写 orphan 核心。

**Files:**
- Modify: `src/consumer.ts`（`Turn` 加 `state`；`submit` 去 D3 硬拒；`activateTurn` steer 分支；`settleSteered`；orphan 记账重推）
- Test: `test/consumer.test.ts`（富 fake helper + 5 组对抗交错）

**Interfaces:**
- Produces: `Turn.state: "queued" | "active" | "settled"`；`function settleSteered(superseded: Turn, superseder: Turn): void`（settle `{ stopReason:"cancelled", _meta:{ claudeCode:{ steered:{ steered:true, byPromptUuid: superseder.promptUuid } } } }`，**不** `pendingOrphanResults++`）。
- Consumes: `decodeSteered`（T1，用于测试断言）。

- [ ] **Step 1: 富 fake steer 帧型 helper** — 在 `test/consumer.test.ts` 加一个 helper 复现 PoC #2 形状（assistant + tool_use + tool_result 部分 turn-1 → steer echo → assistant(steer) → 一个 result）：

```ts
function toolUse(id: string, uuid: string, name = "Write"): SdkMessage { /* assistant with tool_use block */ }
function toolResult(id: string, uuid: string): SdkMessage { /* user tool_result (NOT isReplay) */ }
// 使 fake 能 emit：echo(u1) → assistant(partial) → toolUse → toolResult → echo(u2) → assistant(steer) → result
```

- [ ] **Step 2: 写失败测试（steer merge）** — 关键契约：

```ts
it("steer merge: turn-1 settles cancelled+steered (no usage), turn-2 gets the single result", async () => {
  const { runtime, firstQuery } = makeRuntime();
  const p1 = runtime.submit("write files"); const fq = await firstQuery;
  const u1 = await fq.takeInput();
  fq.emit(echo(u1.uuid!)); fq.emit(toolUse("t1","a1")); // turn-1 partial, active
  const p2 = runtime.submit("APPLE now"); const u2 = await fq.takeInput();
  fq.emit(echo(u2.uuid!)); // steer echo BEFORE any result → supersede turn-1
  fq.emit(assistant("msg_s","as","APPLE"));
  fq.emit(result({ input_tokens: 50, output_tokens: 10 })); // ONE result → turn-2
  const s1 = await p1, s2 = await p2;
  expect(s1.stopReason).toBe("cancelled");
  expect(decodeSteered(s1._meta)).toEqual({ steered: true, byPromptUuid: u2.uuid });
  expect(s1.usage).toBeUndefined();          // 被取代轮不报 usage
  expect(s2.stopReason).toBe("end_turn");
  expect(s2.usage?.totalTokens).toBe(60);    // 合并 usage 归取代者（B2）
});
it("FIFO: two prompts, echo-1/result-1/echo-2/result-2 → both end_turn with own usage", async () => { /* PoC #3 shape; 显式断言两轮各自 usage 数值 */ });
it("steer then cancel the steering turn: turn-1 stays steered, turn-2 cancels", async () => { /* 断言 s1 steered+无 usage、s2 cancelled */ });
it("cancel then steer: cancelled queued turn + a later steer both settle correctly, no hang", async () => {
  /* orphan(cancel-queued) 必须按真 SDK FIFO 排在后续 echo 之前；显式断言三轮各自 stopReason+usage，非仅 no-hang */
});
it("process death mid-steer: both deferreds reject, session evicts", async () => { /* throwNext during steer */ });
it("stray result after merge (no active turn) is scrubbed, not attributed", async () => { /* extra result → 无 double settle、后续轮 usage 不含它 */ });
it("BA-1 divergence: a superseded turn that ALSO emits its own result does not double-settle or hang", async () => {
  // 富 fake 发「steer echo 后 2 个 result」的偏差型：断言两 deferred 都 settle、无挂起、无 double-settle。
  // （usage 归属在此偏差下可能不精确——B2 接受；此测试只钉「安全性」：不挂、不 double。）
});
```

- [ ] **Step 3: 跑验证失败** → FAIL。
- [ ] **Step 4: 最小实现** — `consumer.ts`：
  - `submit`：删掉 `if (activeTurn || turnQueue.some(!settled)) throw busy`（D3 硬拒）；保留 `queryClosed` husk 拒。push-always。
  - `Turn` 加 `state`；`activateTurn(turn)` 开头：`if (activeTurn && activeTurn !== turn && !activeTurn.settled) { settleSteered(activeTurn, turn); }` 然后照常 `activeTurn = turn; ...`。
  - `settleSteered(superseded, superseder)`：`superseded.settled = true; superseded.state="settled"; turnQueue = turnQueue.filter(t=>t!==superseded); superseded.resolve({ stopReason:"cancelled", _meta:{ claudeCode:{ steered:{ steered:true, byPromptUuid: superseder.promptUuid } } } });` — **绝不 `pendingOrphanResults++`**，**不** `resetTurnScratch`（steer 的合并 usage 要留给取代者；`activateTurn` 随后对新轮 reset——见 D2 验证：reset 发生在 activate 新轮时，被取代轮的部分 usage 已在 `accumulated`，合并归取代者是 B2 接受的规则）。
  - **D2 校验**（spec 点名）：steer 的 mid-turn `resetTurnScratch`（在 activate turn-2 时）不得破坏 `streamedBlocks`/`currentStreamMessageId` 去重（这两者 `resetTurnScratch` 正确地**不**碰）——加一个断言 steer 后合并 assistant 文本不重复的测试。
- [ ] **Step 5: 跑验证通过** — 全 `test/consumer.test.ts` 绿（含既有 21 测试非回归）。
- [ ] **Step 6: 独立对抗复审到共识** — **重点对抗**：让复审者构造未覆盖交错（steer 后立即 process death、两次连续 steer、steer 之后 FIFO、queued 轮 steer 另一 queued 轮）攻击 orphan 记账；验 fake 非空（mutation：把 `settleSteered` 改成 `expectOrphanIfUnconsumed` 应让 steer 测试红）。
- [ ] **Step 7: 提交** — `feat(acp-adapter): Phase E T5 — multi-turn state machine + settleSteered orphan rewrite (A1/RC-5)`。

---

### Task 6: RC-4 recreation × steer（drain-then-recreate + 陈旧注释）

**Files:**
- Modify: `src/consumer.ts`（`recreateQuery` / `takeAbortPath` 的 quiescing 分支 + `submit({resumeAt})` 入口）
- Test: `test/consumer.test.ts`（recreation-while-turn-active + steer-during-recreation）

**Interfaces:**
- Consumes: `settleSteered`（T5）、既有 `recreateQuery`、T4 的 `rewindArmed → op:"control"` 独占（**主防线**）。
- Produces: `submit({resumeAt})` 语义 —— in-place rewind 在 session 层已是**控制类独占**（T4：`rewindArmed` 走 `op:"control"`，拒并发 prompt/control），故重建窗口内**不会**有并发 steer 压入旧 input；consumer 层的 drain（settle 残留 active/queued 轮为 `cancelled`）是**双保险**。

- [ ] **Step 1: 写失败测试**：

```ts
it("recreation while a turn is active settles that turn cancelled (no hang) before recreating", async () => {
  // submit turn-1 → active（echo+assistant）；submit({resumeAt}) → 断言 turn-1 settled cancelled，新 query 创建，rewind prompt 到达新 input
});
it("recreation carries the last-known model (currentModel) to the recreated query", async () => {
  // setModel("B") → submit({resumeAt}) → 断言重建 createQuery 的 model === "B"（复审 B 轴 6：不回退）
});
```

（注：session 层独占的「并发 steer 打进重建窗口被拒」测试在 T4（rewind 独占）已覆盖；此处 consumer 层只验 drain 双保险 + no-hang + model 携带。）

- [ ] **Step 2: 跑验证失败** → FAIL（当前 quiescing 分支 `return true` 不 settle → turn-1 挂）。
- [ ] **Step 3: 最小实现** — `submit` 中 `opts.resumeAt !== undefined && query` 分支：`recreateQuery` 前先 drain（settle 现存 active/queued 轮为 `cancelled`——双保险，session 层已独占）。`recreateQuery`/`startQuery` 传 `model: currentModel`（last-known，复审 B 轴 6：不回退）。`takeAbortPath` 的 `if (quiescing)` 分支：若有 `activeTurn` 则 `settleActive({stopReason:"cancelled"})` 再 return（防御性 settle）。**修正陈旧注释**（`consumer.ts:294-297`「D3 guarantees no active turn」→「rewind is a session-level exclusive control op + drains in-flight turns before recreating (Phase E)」）。
- [ ] **Step 4: 跑验证通过** — 全绿（含既有 recreation 契约测试非回归）。
- [ ] **Step 5: 独立对抗复审到共识**（重点：drain 不吞帧、rewind prompt 不丢、注释与实现一致）。
- [ ] **Step 6: 提交** — `fix(acp-adapter): Phase E T6 — settle active turn on recreation quiesce (RC-4) + stale comment`。

---

### Task 7: steer cutover（manager `prompt` 端到端 + D-E 真-`claude` 门）

**这是 steer 真正端到端可达的提交。** T4 已让 `enter` 不拒第 2 prompt，T5 已让 consumer steer，本任务把 manager `prompt` 与 runtime steer 完全接通并做真门。

**Files:**
- Modify: `src/session.ts`（`prompt` 长命分支：第 2 个并发 prompt 走 `runtime.submit` 而非拒；确认 markActive 会话跨度 + registry 不驱逐 mid-steer）
- Create: `scenarios/steer-de-gate.ts`（D-E 真门脚本）
- Test: `test/session.test.ts`（manager 级 steer 端到端）+ 可选 `test/connection.test.ts`

- [ ] **Step 1: 写失败测试（manager 级 steer 端到端）** — 两个并发 `mgr.prompt`，fake 发 PoC #2 帧型 → 第 1 个 settle `cancelled`+steered、第 2 个 settle `end_turn`；且期间 `registry.markActive` 未被置 false：

```ts
it("manager: a 2nd prompt while turn-1 is mid-tool steers turn-1 (cancelled+steered), turn-2 gets the result", async () => {
  // createSessionManager + steer fake；p1/p2 并发；断言两 settle + registry.markActive never false while busy
});
```

- [ ] **Step 2: 跑验证失败** → FAIL（若 T4/T5 已让部分通过，则此测试补齐 manager 接线缺口）。
- [ ] **Step 3: 最小实现** — 确认 `prompt` 长命分支对第 2 并发调用不经 `enter` 拒（op:"prompt" + 长命 → 只 controlBusy 拒）、直接 `runtime.submit`；registry `markActive(true)` 在每个 prompt 入口调、`markActive(false)` 仅在会话跨度空时（T4 已实现，此处验证 + 补 manager 测试）。
- [ ] **Step 4: 跑验证通过** — 全 `bun test` 绿 + typecheck + lint。
- [ ] **Step 5: 写 D-E 真门脚本** `scenarios/steer-de-gate.ts` — 基于 `createSessionManager(realConn, defaultAgentSdk)` 或直接 `createSessionRuntime` + `createLocalQueryFactory`，种子 `steer-poc2.ts`（tool 轮 steer）+ `steer-poc3.ts`（原子轮 FIFO）：

```ts
// 隔离 CLAUDE_CONFIG_DIR + intercom namespace。
// A) tool 轮 steer：prompt-1「create step1..step10 one at a time」→ ~3s 后 submit「reply APPLE」
//    断言：1 合并 result（turn-2 end_turn）+ turn-1 settle cancelled + decodeSteered != undefined。
//    探针（BA-1）：记录 tool 轮 steer 的 result 计数是否恒为 1（若观测到 ≥2 → 记入门结果，触发 BA-1 偏差分支复核）。
// B) 原子轮 FIFO：prompt-1「haiku about sea」→ 800ms 后 submit「haiku about mountains」
//    断言：2 results，两 turn 各 end_turn（FIFO）。
// C) 探针（BA-2，cancel×steer）：prompt-1 tool 轮 → cancel → 立即 redirect prompt-2
//    记录：turn-1 是否发自己的收尾 result + turn-2 result 归属，验 orphan 记账不串（不入硬断言，作行为观测记入门结果）。
```

- [ ] **Step 6: 跑 D-E 真门**（**不入 CI**）— `CLAUDE_CONFIG_DIR=/tmp/steer-de CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-de bun scenarios/steer-de-gate.ts` → A/B 硬断言 PASS + C 观测记录。记录结果到计划的「D-E 门结果」小节（仿 Phase-C 的 D-C 门记录）。**若 A 探针观测到 tool 轮 steer 产 ≥2 result（BA-1 偏差成真）**，则回 T5 补偏差分支的 usage 归属处理再 cutover。
- [ ] **Step 7: 独立对抗复审到共识**（重点：真门断言的是**属性**非帧型字节；manager steer 不破坏 registry 驱逐安全）。
- [ ] **Step 8: 提交** — `feat(acp-adapter): Phase E T7 — steer cutover (2nd prompt steers, D-E real-claude gate passed)`。**这是 steer cutover 提交，D-E 门必须先绿。**

---

### Task 8: B4 forced interrupt-and-redirect（`_meta.claudeCode.interrupt`）

**Files:**
- Modify: `src/consumer.ts`（`submit` 的 `opts.interrupt`：先 `query.interrupt()` 再 push）
- Modify: `src/session.ts`（`prompt` 解析 `params._meta.claudeCode.interrupt` → 传 `runtime.submit(text, { interrupt: true })`）
- Test: `test/consumer.test.ts` + `test/session.test.ts`

**Interfaces:**
- Consumes: `ClaudeRequestMeta.claudeCode.interrupt`（T1 已加类型）、`LongLivedQuery.interrupt`。
- Produces: `submit(text, { interrupt?: boolean })` —— `interrupt:true` 时先 `await query.interrupt()`（取消当前活跃轮，走 user-cancel 路径 settle `cancelled`），再 push 新 prompt（作为下一轮运行）。

- [ ] **Step 1: 写失败测试** — 一个原子轮在飞（push-only 只会 FIFO），带 `interrupt:true` 的第 2 prompt → 当前轮**立即** cancel（不等 tool 边界）、第 2 prompt 作为新轮运行：

```ts
it("forced interrupt: a 2nd prompt with interrupt:true cancels the current atomic turn NOW then runs", async () => {
  const p1 = runtime.submit("count to 100"); const fq = await firstQuery;
  const u1 = await fq.takeInput(); fq.emit(echo(u1.uuid!)); fq.emit(assistant("m1","a1","1 2 3"));
  const p2 = runtime.submit("APPLE", { interrupt: true });
  expect(fq.interruptCalls).toBe(1);                 // 立即 interrupt，不等边界
  fq.emit(idle());                                   // interrupt 的 trailing idle → turn-1 cancelled
  const s1 = await p1; expect(s1.stopReason).toBe("cancelled");
  const u2 = await fq.takeInput(); fq.emit(echo(u2.uuid!)); fq.emit(result()); 
  const s2 = await p2; expect(s2.stopReason).toBe("end_turn");
});
it("manager: _meta.claudeCode.interrupt:true on a prompt threads through to runtime", async () => { /* session-level */ });
```

- [ ] **Step 2: 跑验证失败** → FAIL。
- [ ] **Step 3: 最小实现** — `submit`：`if (opts?.interrupt && (activeTurn || query)) { cancelled = true; await query?.interrupt(); }` 在 push 前（复用既有 cancel/interrupt 的 settle 路径——turn-1 走 user-cancel（有自己的 orphan result），**非** steer）。`session.ts` `prompt`：`const interrupt = (params._meta as ClaudeRequestMeta)?.claudeCode?.interrupt === true;` → `runtime.submit(text, { ...(resumeAt...), ...(interrupt ? { interrupt: true } : {}) })`。**注意 interrupt+push 与 orphan 记账的交错**——turn-1 是 user-cancel（`expectOrphanIfUnconsumed`），turn-2 是正常轮：这落在 T5 状态机的「user cancel active turn」+「新 echo activate」路径，需一条测试验 orphan 不吃 turn-2 result。
- [ ] **Step 4: 跑验证通过** — 全绿 + typecheck + lint。
- [ ] **Step 5: 独立对抗复审到共识**（重点：interrupt 路径与 steer 路径的 orphan 记账不冲突；forced-interrupt 的 turn-1 **确实**期待自己的 orphan（与 steer 相反））。
- [ ] **Step 6: 提交** — `feat(acp-adapter): Phase E T8 — forced interrupt-and-redirect (_meta.claudeCode.interrupt)`。

---

## 收尾（verify 阶段 — 全仓合并态审 + 活文档）

- [ ] **全绿总门** — `bun test`（exit 0，每文件 ≥80%）+ `bun run typecheck` + `bun run lint`；`git diff src/reducer/reduce.ts` 为空（逐字不动）。
- [ ] **合并态全面收尾 subagent** — 8 任务全落地后派一道独立「全面收尾」审：跨任务遗漏（orphan 记账在 steer/cancel/interrupt/recreation 四路径是否自洽）、集成接缝、死代码、commit 声称与代码相符、docs/记忆对账。
- [ ] **D-E 真门复跑确认**（若中途 fake 改动）。
- [ ] **活文档回写** — steer/setModel/forced-interrupt 机制写入常驻活文档：更新 `docs/long-lived-query-phase-c-cutover.md` 的后继或新建 `docs/steering-setmodel-as-built.md`（A1 状态机 + orphan 四路径 + setModel 面 + 客户端指引 B1/B2/RC-7），并把本计划从 `~/.claude/plans/abundant-juggling-hinton.md` 移入 `docs/steering-setmodel-plan.md`（`git mv` 式：先提交计划、再引指针）。README 加 steer/setModel 客户端指引（B1 prompt-1 settle 不可预测、B2 合并 usage 归取代者、RC-7 usage 显示非单调）。
- [ ] **记忆/索引对账** — 若产出跨会话可复用经验（如 steer orphan 记账坑），写 `docs/memory/` + `MEMORY.md` 指针。

## 客户端指引（README，收尾写入 — 来自 spec B1/B2/RC-7）

- **B1**：同一动作（忙时发第 2 prompt）settle prompt-1 可能是 `end_turn`（FIFO/原子轮）**或** `cancelled`+steered（merge/tool 轮），客户端无法预测——两种都要处理。
- **B2**：合并 usage 归**拥有 result 的轮**（取代者）；被取代轮不报 usage。
- **RC-7**：steer 后 `usage_update` 的 `used` 会先回落再爬升（`resetTurnScratch` 所致），合并 usage 仍正确，仅显示瑕疵。
- **forced interrupt**：带 `_meta.claudeCode.interrupt:true` 的 prompt 会立即取消当前轮（不等 tool 边界），当前轮 settle `cancelled`（user-cancel，非 steered）。

## 验证（端到端）

1. **单元/契约**：`bun test`（consumer 富 fake steer/FIFO/interrupt/orphan 交错 + session manager 级 steer/setModel/gate + meta-schema decode）。
2. **集成**：`test/connection.test.ts` 经 `serve()` + `ClientSideConnection` 跑一条 steer + 一条 setModel（可选但推荐）。
3. **真-`claude`（不入 CI）**：`scenarios/steer-de-gate.ts` — tool 轮 steer（1 合并 result + cancelled+steered）+ 原子轮 FIFO（2 result），隔离 config dir + intercom namespace。
4. **门**：每阶段 `bun test` exit 0 + typecheck + lint + `reduce.ts` verbatim；steer cutover(T7) 提交前 D-E 门必绿。

## 记录：未采纳的选项（record-not-adopted）

- **A2 eager-spawn / static list** — 未采纳：eager-spawn 破坏 D6 惰性 spawn（为未 prompt 会话起子进程）+ 同步 newSession；static list 有漂移风险。采纳 advertise-after-first-init。
- **B3 reject-before-first-prompt** — 未采纳：客户端应能在首 prompt 前选模型；采纳 hold-pending。
- **RC-1 两独立 gate** — 未采纳：两调用面 + 重复 busy 记账；采纳单点 `enter({op})`。
- **B4 defer forced-interrupt** — 未采纳：原子轮不可打断会让 steer 对该类轮「不响应」，与 meaningful-complete 冲突；纳入 Phase E 末。

## D-E 门结果 — 真-`claude` steer smoke PASSED（2026-07-07，claude 2.1.186）

在 steer cutover(T7) 提交前跑 `scenarios/steer-de-gate.ts`（隔离 `CLAUDE_CONFIG_DIR=/tmp/steer-de-cfg` + `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-de`，不入 CI），`RESULT: PASS`：

- **A — tool 轮 steer（承重）**：prompt-1「逐个 Write step1..step10」→ ~3s 后 push「reply APPLE」→ **turn-1 settle `cancelled` + `_meta.claudeCode.steered`**（`byPromptUuid` 指向 turn-2）、**turn-2 `end_turn`** 带真 usage（totalTokens 24876）。该 settle 组合（turn-1 cancelled+steered ⟹ 唯一 result 归 turn-2）**推断**出 1 个合并 result——契约（DE-2）对真 claude 成立。**BA-1 探针**：本次 tool 轮 steer 的 settle 组合与「1 合并 result」一致（探针从 settle 组合反推而非直接计 result 帧；如需精确计数需在 connection 侧计帧）。
- **B — 原子轮 FIFO**：prompt-1「haiku about sea」→ 800ms 后 push「haiku about mountains」→ **两轮各 `end_turn`**、无 steered meta——2 个干净 result（FIFO），判别子（echo 晚于 result-1）对真 claude 成立。
- **C — BA-2 cancel×redirect 观测**：cancel 一个计数轮 → turn-1 `cancelled` → 立即 redirect「reply DONE」→ turn-2 `end_turn`。无挂起、无 double-settle（观测项，非硬断言）。

**结论**：steer 的 wire 契约（tool 轮合并 + cancelled+steered、原子轮 FIFO）+ 判别子 + `_meta` 端到端贯通（含 T7 修复的 manager `_meta` 转发）均对真 claude 验证通过。`scenarios/steer-poc{,2,3}.ts` 为种子；`steer-de-gate.ts` 为可复用门工具。
