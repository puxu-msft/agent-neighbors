# codex 高层意图面 + pull/push 模式化 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在已交付的两层化基础上,补齐 codex-subagent 的高层意图面(6 裸名)+ pull/push 运行时模式化 + message/text 分流 + completion 生产者唯一化。

**Architecture:** 低层 11 原语(ll_open[原 ll_start]/ll_send/ll_answer/ll_interrupt/ll_poll/ll_recv_mode/ll_status/ll_await/ll_stop/ll_list/ll_resume)+ 高层 6 裸名(spawn/send/poll/recv/stop/resume)= 低层组合。push 唯一高层异步交付;`ll_recv_mode` 运行时切 pull/push + 设通道级 categories 过滤(handle 持久状态);message=带 sentinel 定向恒送 / text=非定向(尾部=结论)/ completion=每 turn 结论帧(通用 TURN_COMPLETED 路径唯一生成、写 ring)。改动落 broker 源,sync-core 再生成 vendored。

**Tech Stack:** Node/Bun ESM(.mjs),sdk/zod-free 核心;broker `test-selfcheck.mjs` 分层自检 + `scenarios/*.mjs` 契约。

**Spec:** [claude-remote-3rd/docs/spec/2026-07-12-codex-highlevel-face-pullpush.md](../spec/2026-07-12-codex-highlevel-face-pullpush.md)

## Global Constraints

- **改 broker 源,不改 vendored**:改 `claude-remote-3rd/codex-broker/src/{codex,mcp}/*.mjs`;每 Phase 收尾 `cd plugins/codex-subagent && bun scripts/sync-core.mjs` 再生成。
- **核心文件 sdk/zod-free**:events/handle/manager/tools/_build-server 只 import `node:` 与相对模块。
- **共享 worktree**:精确 pathspec,`git add -- <paths>`,禁 `-A`/`-am`;提交前 `git diff --cached --name-status` 验暂存;绝不碰 peer 文件(SKILL.md/docs/memory/oma/teleport/intercom)。
- **grep 用 `rg -uu` 或 `grep -a`**(manager.mjs 含 NUL,ugrep/rg 默认跳过;用 `grep -a` 或 `cat`)。
- **TDD**:每单元先写失败测试→验证失败→实现→验证通过→再生成→提交。
- **工具总数 11 低层 + 6 高层 = 17**;所有「N tools」断言更新。
- **message/text/completion 分类语义 + message_refs 双通道 = 硬契约**;产生分类的信号(sentinel)可换但须保等价。

## 现状锚点(已核实,plan 各 Phase 引用)

- `events.mjs`:`CATEGORY`(35)、`ITEM_TYPE_CATEGORY`(48)、`categoryFor`(211,MESSAGE→CATEGORY.MESSAGE:214 硬编码)、`hasSentinel`/`CLAUDE_SENTINEL ⟦to-claude⟧`、`normalizeNotification` 的 `agentMessage→EVENT.MESSAGE`。
- `handle.mjs`:构造器(77,`emitPush`/`pushFilter`/`pushBody`/`ingestCategories`/`pushCategories`)、`_onEvent` 四段(347-388:①累积 359-364 键 EVENT.MESSAGE、②nudge 370-373、③入口 gate 377-381、④body-push 386-388)、`_filterAllows`(408,pushFilter all/tagged/gated-only)、`poll`(读 ring、deliveredSeq)、`collected`(124)、`isReapEligible`(236,`collected || grace`)、`BUFFERED_KINDS`(63)。
- `manager.mjs`:`start`(517 构造 handle)、`resume`(545/580)、`poll(handleId, categories)`(689)、`spawn`(721,私有完成 listener + `_pushCompletion` 768、`suppressNudge` 745、`_spawnTurnId` 749、`_backgroundSnapshot` 766)、`_pushCompletion`(786)、`await`(823,`collected=true` 837/850)、reap-persist(401 `upsertSnapshot`)、`upsertSnapshot`(193)/`getSnapshot`(209)、`list`(707)。
- `tools.mjs`:当前 11 工具(9 ll_* + spawn/await),`ll_start`/`ll_poll(categories)`/`ll_await`/`_build-server` instructions。

---

## ⚠️ Plan-review 修订原则(Claude 技术评审 3 BLOCKER + 4 MAJOR,实施必守)

评审揪出两类真缺陷,以下原则贯穿所有 Phase:

**A. 破坏性改动 + 其打红的 legacy 测试,必须并入同一 Phase(消除跨阶段红)。** 「每 Phase 收尾 test-selfcheck 全绿」是硬门。故:
- **Phase 1**(categoryFor 分流:无 tag agentMessage 从 message→text): legacy 测试里所有**裸 `agentMessage`(无 sentinel)后断言 poll 拿到 message** 的用例会红。**Phase 1 必须用 `grep -a "agentMessage" scenarios/*.mjs` 全量 triage(现有 12+ 处)**,把这些用例的入参改带 sentinel(要断言 message)或改断言 text。已知 wired 面:`mcp-handle-contract.mjs:81-85`(Tier 15)、`ring-filter-contract.mjs:31-34`、`reclaim-contract`/`spawn-*` 里的裸 agentMessage。**`mcp-handle-contract.mjs` 之前 plan 全程漏列,Phase 1 起纳入。**
- **Phase 2**(删 pushFilter/_filterAllows): `spawn-async-contract.mjs:154-176`(AC16,wired,断言 push_filter all/gated-only)会红。Phase 2 必须并入 spawn-async-contract 的 push_filter 断言迁移(改为 message 恒推/text 由 categories),不能拖到 Phase 8。且 `manager.spawn:740` 的 `push_filter:"gated-only"` 传参需在 Phase 2 一并处理(否则参数悬空)。
- **Phase 3**(删 manager.await 的 collected=true): `await-contract.mjs:79/142`(Tier 24,wired,断言 await 后 collected===true)、`reclaim-contract.mjs:105-106`(wired)会红。**Phase 3 必须并入 await-contract + reclaim-contract 的 collected 断言迁移**(改为「completion 被 poll 收取后 collected」),不能拖到 Phase 4/5。
- **Phase 3+4 合并处理 reclaim-contract**: reclaim-contract 对 persist 的依赖(`:94-95/109/169/174` AC12/AC12b + getSnapshot(threadId).text)与 collected 迁移强耦合,Phase 3(collected)与 Phase 4(删 persist)的 reclaim-contract 改动一起做,避免各留红。

**B. 三条契约接线 step 必须显式补(之前 plan 只散文提):**
- **B3 — `CATEGORY.COMPLETION` 加进 `FORCED`(handle.mjs:34)**: 现 `FORCED = {MESSAGE, ERROR, GATE}`、`CONSUME_ALWAYS = FORCED + LIFECYCLE`,**都不含 COMPLETION**。不加则 subagent `poll()`(空 requested)被出口门 `_consumeAllows`(:459)跳过 completion → BLOCKER-2 能力真空复活。**Phase 3 必须有一条 step:`FORCED` 或 `CONSUME_ALWAYS` 加入 `CATEGORY.COMPLETION`**(completion 是「模型的答案」,与 message 同属 forced-core);`CATEGORY.TEXT` 明确**不**加(默认关、opt-in)。
- **M1 — handle 层 completion push seam**: 现 push 出口只有 `pushFn=_pushNudge`(formatNudge)、`bodyFn=_pushBody`(formatBody),**无 formatCompletion 通道**(富格式 status/tokens/errors 由 manager `_pushCompletion`→`formatCompletion` :786/926 渲染,manager 层)。completion 生成下沉到 handle._onEvent 后,**须新增 `completionFn` seam**(manager 注入,渲染 formatCompletion 式富帧),否则用 bodyFn 推会丢 status/tokens/errors。Phase 3 补此 seam。
- **M2 — 跨层 completion seq 去重(spec §10.4 契约#3)**: completion「写 ring 分配 seq」与「push 该帧」须在**同一路径**把该 seq 记入 `pushedFullSeqs`(handle.mjs:98/102/425/498),否则内联 driver 既 push 又 poll 重复呈现 completion。Phase 3 明确:哪个 seq、谁记、何时记。

**C. 内部 poll 方法签名(m2)**: Phase 5「ll_poll 去 categories」指**工具 param**去掉;**内部 `handle.poll(requested)` 仍接受 requested**(由 recv_mode 的 handle categories 态注入),否则 `ring-filter-contract` 等直调 `handle.poll(["reasoning"])` 的回归面全断。plan 明确:工具面去参、内部方法保留。

> 下面各 Phase 段已按上述原则补充关键 step;实施者务必先读本节。

## Phase 划分(依赖顺序,每 Phase 独立可测)

- **Phase 1 — events.mjs:message/text 分流 + completion 类别**。`agentMessage` 按 sentinel 分流 `message`(带)/`text`(不带);新增 `CATEGORY.TEXT`/`CATEGORY.COMPLETION`;`categoryFor` 去 MESSAGE 硬编码、按分流后类别。纯归一化层,单元可测。
- **Phase 2 — handle.mjs:累积器改收 text + 运行时 push 开关/categories setter**。累积器判据 `EVENT.MESSAGE`→`category==="text"`;`emitPush`/`categories`/`pushBody` 从构造 final 改运行时可变(加 setter,`ll_recv_mode` 调);删 `pushFilter`/`_filterAllows`(sentinel 判定已上移类别层);出口 filter 读 handle 持久 categories 状态。
- **Phase 3 — completion 生产者唯一化 + collected 迁移(handle+manager)**。通用 `TURN_COMPLETED` 路径合成 completion 帧(结论=text 尾部)写 ring(打 `category:"completion"`),是否 push 由 handle push 开关决定;删 `manager.spawn` 私有 `_pushCompletion` 正常完成推(只留 timeout/death backstop);`collected` 从 await 迁到「completion 被 poll/push 收取」;completion 空带 `message_refs`。
- **Phase 4 — 删 reap-persist 持久快照**。删 `upsertSnapshot`/`getSnapshot`/reap 落盘/`_backgroundSnapshot`/`_spawnTurnId`。
- **Phase 5 — 新低层原语 ll_recv_mode/ll_status + ll_start→ll_open + ll_poll 去 categories + ll_await 语义反转(manager+tools)**。manager 加 `recvMode`(切 mode+categories)、`status`(单 handle 状态);`ll_await` 反转为阻塞等状态变化;`ll_poll` 去 categories 参数。
- **Phase 6 — 高层 6 裸名(tools.mjs)**。spawn(=ll_open+recv_mode(push)+可选 prompt)/send(三合一互斥分派)/poll(recv_mode(pull)+ll_poll)/recv(recv_mode(push)+ll_status)/stop/resume(=ll_resume+recv_mode(push))。工具 17,更新断言。
- **Phase 7 — 呈现层结构化块 + 转义(_build-server/tools)**。`<codex handle><message>/<text>/<gate>/<completion>/status` 块 + 不可伪造转义。
- **Phase 8 — 全仓 sweep + 断言/文档 + instructions**。改名(ll_start→ll_open、删 push_filter、await→无)、test-selfcheck 名单+计数、活文档、迁移矩阵。三层 triage 纪律(活引用改/历史留/SKILL.md 避)。

> 各 Phase 展开如下。Phase 1 逐 step 详实;Phase 2-8 给 Files/Interfaces/实现契约锚点 + 关键代码方向(实施者按 TDD 展开,现状行号已核实)。

---

## Phase 1 — events.mjs:message/text 分流 + completion 类别

**目标:** `agentMessage` 按 sentinel 分流——带 `⟦to-claude⟧`→`message`(定向恒送)、不带→`text`(非定向,尾部=结论);新增 `CATEGORY.TEXT`/`CATEGORY.COMPLETION`。纯归一化层,单元可测。

**Files:**
- Modify: `src/codex/events.mjs`(`CATEGORY` :35;`categoryFor` :211-214)
- Modify: `src/mcp/handle.mjs`(`CLAUDE_SENTINEL`/`hasSentinel` :711-712 迁出 → re-export)
- Modify: `scenarios/events-category-contract.mjs`(:55 裸"hi"断言迁移)
- Create: `scenarios/message-text-split-contract.mjs`

**Interfaces:**
- Produces:`CATEGORY.TEXT="text"`、`CATEGORY.COMPLETION="completion"`;`categoryFor(event)` 对 `EVENT.MESSAGE` 返回 `hasSentinel(event.text) ? CATEGORY.MESSAGE : CATEGORY.TEXT`;`hasSentinel`/`CLAUDE_SENTINEL` 从 `events.mjs` 导出(handle.mjs re-export 保 `push-filter-contract.mjs:13` 的 `from handle.mjs` 导入不破)。

**决策(sentinel 分流方案,采纳 planner 判断):** **category-only**——分流点收敛在 `categoryFor`,不改 `normalizeNotification`(`agentMessage` 仍单一 `EVENT.MESSAGE` kind、留 `BUFFERED_KINDS`、入 ring 逻辑零改)。正合契约①「categoryFor 去硬编码」。normalize 层分流否决(波及面大),record-not-adopted 留待将来换 codex 原生 recipient 字段。**hasSentinel 迁移方向**:迁入 `events.mjs`(归一化层是 sentinel 语义正确归宿),`handle.mjs` 改为 `import { hasSentinel, CLAUDE_SENTINEL } from "../codex/events.mjs"` 并 re-export(反向会破坏 events 核心中立性)。

- [ ] **Step 1:写失败测试** — `scenarios/message-text-split-contract.mjs`:
```javascript
import assert from "node:assert";
import { normalizeNotification, categoryFor, CATEGORY, CLAUDE_SENTINEL } from "../src/codex/events.mjs";
// 带 sentinel → message
{
  const e = normalizeNotification({ method: "item/completed", params: { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} hi supervisor` } } });
  assert.equal(categoryFor(e), CATEGORY.MESSAGE, "sentinel-tagged → message");
}
// 不带 sentinel → text
{
  const e = normalizeNotification({ method: "item/completed", params: { item: { type: "agentMessage", text: "plain work narration" } } });
  assert.equal(categoryFor(e), CATEGORY.TEXT, "untagged agentMessage → text");
}
// completion 类别常量存在
assert.equal(CATEGORY.COMPLETION, "completion");
assert.equal(CATEGORY.TEXT, "text");
console.log("message-text-split-contract: OK");
```
- [ ] **Step 2:跑验证失败** — `cd claude-remote-3rd/codex-broker && node scenarios/message-text-split-contract.mjs` → FAIL(`CLAUDE_SENTINEL` 未从 events 导出 / `CATEGORY.TEXT` 未定义)。
- [ ] **Step 3:实现 — events.mjs**:
  - `CATEGORY`(:35)加 `TEXT: "text"`、`COMPLETION: "completion"`。
  - 从 `handle.mjs` 剪切 `CLAUDE_SENTINEL`/`hasSentinel`(:711-712)到 `events.mjs`(靠近 `categoryFor`),`export`。
  - `categoryFor` 的 `case EVENT.MESSAGE`(:213-214)改:`return hasSentinel(event.text) ? CATEGORY.MESSAGE : CATEGORY.TEXT;`
- [ ] **Step 4:实现 — handle.mjs re-export**:`import { hasSentinel, CLAUDE_SENTINEL } from "../codex/events.mjs";` + `export { hasSentinel, CLAUDE_SENTINEL };`(保 scenario 导入不破)。`_filterAllows`(:410)仍用 hasSentinel(本 Phase 不删,Phase 2 删)。
- [ ] **Step 5:迁移旧断言(⚠️ 见修订原则 A — 全量 triage,非只 :55)** — **先 `grep -a "agentMessage" scenarios/*.mjs` 全量 triage(12+ 处)**:所有裸 `agentMessage`(无 sentinel)后断言 poll 拿到 message 的用例,入参改带 `CLAUDE_SENTINEL`(要断言 message)或改断言 text。**必须纳入 `mcp-handle-contract.mjs:81-85`(Tier 15 wired,之前 plan 漏列)**、`events-category-contract.mjs:55-57`、`ring-filter-contract.mjs:31-34`。再各加一条裸→text 覆盖新分流。
- [ ] **Step 6:跑验证通过** — `node scenarios/message-text-split-contract.mjs` + `node scenarios/events-category-contract.mjs` → 均 OK。
- [ ] **Step 7:再生成 vendored** — `cd /home/xp/src/neighbors/plugins/codex-subagent && bun scripts/sync-core.mjs`。
- [ ] **Step 8:全绿验证** — `cd /home/xp/src/neighbors/claude-remote-3rd/codex-broker && bun test-selfcheck.mjs`(若 message-text-split-contract 要进 test-selfcheck,接一个 Tier;push-filter-contract 应仍绿——CLAUDE_SENTINEL re-export 保住)。
- [ ] **Step 9:提交** — `git add -- claude-remote-3rd/codex-broker/src/codex/events.mjs claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/scenarios/message-text-split-contract.mjs claude-remote-3rd/codex-broker/scenarios/events-category-contract.mjs plugins/codex-subagent/codex/events.mjs plugins/codex-subagent/mcp/handle.mjs`;`git diff --cached --name-status` 验;`git commit -m "feat(codex): split agentMessage into message(directed)/text(work) by sentinel"`。

---

## Phase 2 — handle.mjs:累积器改收 text + push 运行时可变

**目标:** 累积器判据 `EVENT.MESSAGE`→`category==="text"`(结论收 text 尾部,message 不进);`emitPush`/`categories`/`pushBody` 从构造 final 改运行时可变(加 setter,Phase 5 的 `ll_recv_mode` 调);删 `pushFilter`/`_filterAllows`(sentinel 判定已上移类别层,Phase 1)。

**Files:** Modify `src/mcp/handle.mjs`(构造器 :77;`_onEvent` ① 累积 :361、④ body-push :386;`_filterAllows` :408);Test `scenarios/accumulator-text-contract.mjs`(新)。

**实现契约锚点:**
- **累积器改收 text(契约②)**:`_onEvent` :361 `if (event.kind === EVENT.MESSAGE) this.liveAccumulator.messages.push(...)` → 改为 `if (categoryFor(event) === CATEGORY.TEXT) this.liveAccumulator.messages.push(event.text ?? "")`。**必须仍在入口 gate(:377-381)之前**(位置不动,只改判据)。message(定向)不进累积器——它走恒送。
- **push 运行时可变(契约⑤)**:构造器 :92/98/100 的 `this.emitPush`/`this.pushBody`/新的 `this.categories`(出口过滤态,取代 pushFilter)改为可运行时 set。加方法 `setRecvMode({ mode, categories, pushBody })`:`mode==="push"`→`emitPush=true`、`"pull"`→`emitPush=false`;`categories` 更新出口过滤态;`pushBody` 更新。
- **删 pushFilter/_filterAllows(契约⑤)**:删 `this.pushFilter`(:100)、`_filterAllows`(:408-412)。④ body-push(:386)的 `this._filterAllows(event.text)` 改为「message 类别恒推(定向)、text 由 categories 决定」——即 push 资格改读 category + 出口过滤态,不再 sentinel。
- **出口 filter 读 handle 持久 categories**:`poll`/push 的 `_consumeAllows` 读 `this.categories`(运行时态),默认 message+completion+gate+error+lifecycle。
- **即时视图游标(契约⑨)**:`poll` 的 `deliveredSeq` 语义**不动**(跳过即推进、不可回溯)。

**Steps(TDD):** 写 accumulator-text-contract(带 sentinel 的不进累积器 / 不带的进、结论=text 尾部;setRecvMode 切 emitPush 生效)→验证失败→改 handle.mjs→验证通过→既有 push-body/push-nudge-contract 回归(删 pushFilter 后 push 资格改判)→sync-core→test-selfcheck→提交。

**⚠️ Phase 2 并入(修订原则 A):** 删 pushFilter/_filterAllows 会打红 `spawn-async-contract.mjs:154-176`(AC16 wired,push_filter all/gated-only 断言)——**必须并入本 Phase**:改这些断言为「message 恒推 / text 由 categories」;同时 `manager.spawn:740` 传的 `push_filter:"gated-only"` 参数在本 Phase 移除(否则 Phase 2~6 悬空)。回归清单加 spawn-async-contract。

**实施状态（2026-07-12）:** Phase 2 已完成。新增 `accumulator-text-contract` 并按 TDD 验证；累积器只收 text；`setRecvMode({ mode, categories, pushBody })` 已落地；`pushFilter`/`_filterAllows` 与 spawn 的 `push_filter` 传参已删除；AC16、push body/filter/nudge 场景已迁移或回归；29 Tier `test-selfcheck` 全绿；vendored core 已同步。

---

## Phase 3 — completion 生产者唯一化 + collected 迁移

**目标:** 通用 `TURN_COMPLETED` 路径合成 completion 帧写 ring(打 `category:"completion"`);删 `manager.spawn` 私有 `_pushCompletion` 正常完成推(只留 timeout/death backstop);`collected` 从 await 迁到「completion 被 poll/push 收取」;completion 空带 `message_refs`。

**Files:** Modify `src/mcp/handle.mjs`(`_onEvent` TURN_COMPLETED 段 :354/364;`poll`;`collected` :124/236)、`src/mcp/manager.mjs`(`spawn` listener :766-768、`_pushCompletion` :786、`await` collected :837/850)。Test `scenarios/completion-per-turn-contract.mjs`。

**实现契约锚点(契约③④):**
- **通用生成**:`handle._onEvent` 的 `TURN_COMPLETED` 分支(:354),在 `finalizeDistillTurn()`(:364)后**合成 completion 帧写 ring**:`this._push({ kind:"completion", category: CATEGORY.COMPLETION, text: 结论(liveAccumulator/lastFinalizedSnapshot 的 text 尾部), tokens, errors, from_turn, message_refs: (text 空且本 turn 有 message → 那些 message 的 seq 数组) })`。这是 completion **唯一生成点**。
- **push 由开关**:completion 帧写 ring 后,若 `this.emitPush`→经 bodyFn/pushFn 推一份(内联直驱实时收);pull 则只 ring。
- **删 spawn 私有正常完成推**:`manager.spawn` listener(:766-768)删掉 `_pushCompletion` 正常调用(completion 现由 handle 通用路径产);`_spawnDeathBackstop`(:815)的 timeout `_pushCompletion` **保留**(app-server 死时兜底补帧)。`_pushCompletion`(:786)可留作 backstop 专用或并入。
- **collected 迁移**:`collected`(handle.mjs:124)改由「completion 帧被 poll 拉出(poll 时 completion 在 fresh 集)或完整 push 送达」置 true;删 `manager.await` 的 `collected=true`(:837/850,await 语义 Phase 5 改)。`isReapEligible`(:236)`collected||grace` 语义不变、读新 collected。

**⚠️ Phase 3 必补 step(修订原则 A+B,评审 B2/B3/M1/M2/M4):**
- **B3 加 forced-core**:handle.mjs:34 `FORCED` 或 :41 `CONSUME_ALWAYS` 加入 `CATEGORY.COMPLETION`(否则 subagent poll 拉不到 completion,能力真空)。有独立断言 step:空 requested `poll()` 拉到 completion。
- **M1 completion push seam**:manager 注入新 `completionFn`(渲染 formatCompletion 富帧 status/tokens/errors),handle 通用路径经它推(非 bodyFn,否则丢富格式)。
- **M2 seq 去重**:completion 写 ring 分配 seq 后,若 push 同帧则把该 seq 记入 `pushedFullSeqs`(handle.mjs:98/425/498),内联 driver poll 跳过、不重复呈现。
- **B2/M4 legacy 迁移并入本 Phase**:`await-contract.mjs:79/142`(Tier 24)、`reclaim-contract.mjs:105-106/94-95/109/169/174`(collected + persist AC12/AC12b)的 collected 断言改为「completion 被 poll 收取后 collected」;reclaim-contract 的 persist 依赖(getSnapshot)与 Phase 4 删除**一起做**(Phase 3+4 合并处理 reclaim-contract,避免各留红)。

**Steps:** completion-per-turn-contract(raw send turn 完成→ring 有 completion 帧含 text 尾部;spawn turn 同;不双推;completion 空带 message_refs;空 requested poll 拉到 completion→置 collected)→验证失败→改 events(COMPLETION 类别 Phase 1 已加)/handle(通用生成+FORCED+seq 去重)/manager(completionFn seam+删 spawn 私有正常推+collected 迁移)→迁移 await-contract/reclaim-contract 断言→验证通过→spawn-async 回归→sync-core→test-selfcheck→提交。

**实施状态（2026-07-12）:** Phase 3 已完成并经七轮复审修复。session 是唯一 turn lifecycle acceptance source：持有会话生命周期内精确 `terminalTurnIds`，正常 completion、成功 interrupt 与 synthetic death timeout 都登记 terminal；`TURN_STARTED` 仅在 id 非 terminal 且 owner idle/匹配时 accepted，`TURN_COMPLETED` 仅在匹配当前 owner时 accepted，只有 accepted transition 才向 handle/listeners `_emit`。因此 idle 后迟到旧 started 不会复活旧 owner，也不会把下一次 send 错路由为 steer；active current turn 期间被 handle 8 项窗口淘汰的旧 started 也不会穿透 session 去重置 accumulator。`session.inject()` 返回真实 turn id 后立即 `registerTurn()` 预登记 handle ownership，matching accepted started 幂等且不会清空早到输出，因此 app-server 在 start 响应后、started 通知前死亡仍能生成 timeout completion。通用 `TURN_COMPLETED` 与 timeout death-backstop 共用 handle 级唯一 terminal ownership/claim seam，manager 不再维护第二份 dedupe 状态；seam 以 `turnId === liveAccumulator.from_turn` 的结构性所有权保证 exactly-once，有界 claim 窗口仅用于近期重复吸收。`raceTurnCompletion()` 捕获 expected turn id，私有 listener 与 miss-edge 重检均只接受目标 turn。session gate 记录所属 turn id，所有 resolve/timeout/interrupt/close 都经过统一 `_closeGate()` 并发出 turn-owned `GATE_CLOSED`，handle 消费后删除对应 stable gate、清理未 poll 的 stale requires-action，并从剩余 gates 重算 `openGate`/`gatedPinned`；成功或失败 interrupt、同 turn 多 gate、跨 turn 混合 gate 与正常 `ll_answer` 均保持 session/handle 一致。`CodexSession.interrupt()` 成功返回采用 turnId compare-and-clear，失败路径仍保留 active turn 供 W8 重试。completion 强制写 ring，push 经独立 `completionFn` 富帧 seam；完整 push 的 ring seq 记入 `pushedFullSeqs`，poll 去重；仅空结论且本 turn 有 directed message 时携 `message_refs`；收取状态以 `latestCompletionSeq`/`collectedCompletionSeq` 绑定具体 completion。

---

## Phase 4 — 删 reap-persist 持久快照

**目标:** 删 `upsertSnapshot`/`getSnapshot`/reap 落盘/`_backgroundSnapshot`/`_spawnTurnId`(契约⑥,靠 resume 从上下文还原)。

**Files:** Modify `src/mcp/manager.mjs`(`upsertSnapshot` :193、`getSnapshot` :209、reap 落盘 :401-403、`_backgroundSnapshot` :766、`_spawnTurnId` :749)。Test:改 reclaim-contract 去掉 persist 断言。

**锚点:** 删这 5 处 + registry 若有 snapshot 字段清理;`getSnapshot` 无调用者(已核实)、删除面内聚。**reclaim-contract 的 persist/getSnapshot 断言已在 Phase 3 合并处理**(修订原则 A),Phase 4 只删 manager 源的 5 处 + 确认 reclaim-contract 绿。`_spawnDeathBackstop` 定义在 manager.mjs:795(:815 是其体内 timeout `_pushCompletion` 调用)。

**Steps:** 改 reclaim-contract→删 manager 5 处→跑 reclaim/spawn-async 回归绿→sync-core→test-selfcheck→提交。

**实施状态（2026-07-12）:** Phase 4 随 Phase 3 合并完成。`upsertSnapshot`/`getSnapshot`、reap 落盘、`_backgroundSnapshot`、`_spawnTurnId` 已删除；reclaim-contract 改为验证 completion 收取门、grace 回收，以及回收后直接按 `thread_id` resume，不再依赖不完整的 text 快照旁路。

---

## Phase 5 — 新低层原语 + 改名 + await 反转(manager+tools)

**目标:** manager 加 `recvMode(handleId,{mode,categories,pushBody})`(调 handle.setRecvMode)、`status(handleId)`(单 handle 状态 + 回显 mode/categories);`ll_start`→`ll_open`;`ll_poll` 去 categories 参数;`ll_await` 反转为阻塞等状态变化(不返蒸馏结论)。

**Files:** Modify `src/mcp/manager.mjs`(加 recvMode/status;await 反转 :823)、`src/mcp/tools.mjs`(ll_open 改名、ll_recv_mode/ll_status 新增、ll_poll 去 categories、ll_await 反转、描述加 B2 警告)。Test `scenarios/recv-mode-contract.mjs`/`ll-status-contract.mjs`/`ll-await-statechange-contract.mjs`。

**锚点(契约⑤⑦⑧):**
- `manager.recvMode(handleId, {mode, categories, push_body})` → `handle.setRecvMode(...)`(Phase 2 的 setter)。
- `manager.status(handleId)` → 返回单 handle 描述(复用 `handle.describe`)+ 当前 `mode`(emitPush?push:pull)+ `categories`。
- `ll_await` 反转:manager.await 现阻塞收蒸馏结论(:823 raceTurnCompletion)→改为**阻塞等下一次状态变化**(turn started/completed/gate/connection-dead),返回新状态、不返结论。raceTurnCompletion 可复用但改「等任意状态迁移」而非「等 distilled 完成收 snapshot」。
- `ll_poll` params 去 `categories`(读 handle 态);**但内部 `handle.poll(requested)` / `manager.poll(handleId, requested)` 方法签名保留 requested**(由 recv_mode 的 handle categories 态注入),否则 `ring-filter-contract` 等直调 `handle.poll(["reasoning"])` 的回归面全断(修订原则 C)。`ll_start`→`ll_open` 改名 + 所有 receipt/错误串。
- tools 描述:`ll_poll`/`poll` 加 B2 警告「切 pull 会停推、影响共享此 handle 的其他角色」。

**Steps:** 各新原语 contract→验证失败→实现 manager+tools→验证通过→sync-core→test-selfcheck→提交。

**实施状态（2026-07-12）:** Phase 5 已完成并修复行为探针发现集。`manager.recvMode/status` 与 `ll_recv_mode/ll_status` 已落地；`ll_start` 已更名为 `ll_open`；工具层 `ll_poll` 已去掉 categories 参数但内部 `manager.poll(handleId, requested)`/`handle.poll(requested)` 保留；裸 `ll_open`/`ll_resume` 无条件以 pull 初始化且 schema 不再暴露旧接收策略参数；`push_body:false` 的 completion 仅发送 `turn-completed` wake-nudge，完整帧保留给 poll 且不提前 collected/去重；成功 interrupt 由 session 发出 accepted `turn-interrupted` 状态事件唤醒 `ll_await`；stop 并发等待从已捕获 handle 构造 `stopped` 状态，不再回查已删除 manager map。新增行为级 contract 并迁移既有 await/spawn/gate/reclaim/tool/server scenario；29 Tier 全绿；vendored core 已同步；对应 mutation 均能打红。

---

## Phase 6 — 高层 6 裸名(tools.mjs)

**目标:** spawn/send/poll/recv/stop/resume 裸名 = 低层组合(契约⑧)。工具 11 低层 + 6 高层 = 17。

**Files:** Modify `src/mcp/tools.mjs`(加 6 高层)、`scenarios/mcp-tools-contract.mjs`/`mcp-server-smoke.mjs`(名单+计数 17)。

**锚点:**
- `spawn` = `ll_open + ll_recv_mode(push=true, categories=控制面默认, push_body=true)`[+可选首轮 prompt via ll_send]。参数精简。
- `send` = 三合一互斥分派:`{text}`→ll_send / `{gate_id,decision,input?}`→ll_answer / `{interrupt:true}`→ll_interrupt。**恰好一个意图参数**否则报错(零个/多个都报错);边界:`gate_id` 缺 decision 报错、`interrupt:false` 不算意图、`text:""` 算有效。
- `poll` = `ll_recv_mode(pull + 按需 categories) + ll_poll`;`recv` = `ll_recv_mode(push + 按需 categories) + ll_status`。
- `stop`=`ll_stop`;`resume`=`ll_resume + ll_recv_mode(push=true, categories=控制面默认)`(高层续聊默认 push,与 spawn 一致)。
- 断言名单 = 11 ll_* + 6 高层 = 17,排序更新。

**Steps:** 改 mcp-tools-contract 断言 17→验证失败→实现 6 高层→验证通过→sync-core→test-selfcheck→提交。

**实施状态（2026-07-13 修复后）:** Phase 6 已完成。高层 `spawn/send/poll/recv/stop/resume` 已落为低层组合；其中带 prompt 的 `spawn` 也显式执行 `start → recvMode(push) → send`，不再经 legacy `manager.spawn → session.inject` 旁路，spawn 专属的 `backgroundTurn` 与 death-backstop 改为 send 后调用 `armSpawnBackstop` 正交装配；有无 prompt 两条路径均支持 `push_body:false` 覆盖默认。`armSpawnBackstop` 的快速完成三态以 handle 已有的 terminal completion claim 为成功 no-op 判据，而不再把 session 的任意 terminal（包括不产 completion 的 interrupt）误当成功；判定顺序先检查 idle 目标 turn 的 completion claim，再只对仍需装配的 active turn 检查 connection liveness，因此 completion 已生成后 app-server 退出不会反转成功。其它 active turn、interrupt 终态或从未接受的 turn 仍报 inactive。`send` 严格执行 `text` / `gate_id+decision` / `interrupt:true` 恰好一个意图并覆盖空串、false、缺 decision 与冲突边界；`poll` 带共享 handle 切 pull 停推的 B2 警告；成功 interrupt 清理 handle 的 turn age 与 stalled debounce但不生成 completion；工具面与 server/plugin boot smoke 为 17；`highlevel-tools-contract` 覆盖调用顺序、旁路反证、`push_body` 两分支、completion-before-arm、interrupt-before-arm、completion-then-exit-before-arm 微任务反例、三态判别及真实 manager backstop 行为并接入 29 Tier 自检；vendored core 已同步。

---

## Phase 7 — 呈现层结构化块 + 不可伪造转义

**目标:** push/poll 输出为 `<codex handle><message>/<text>/<gate>/<completion>/status` 结构化块;codex 正文转义防伪造控制块(契约⑧,GPT MINOR)。

**Files:** Modify `src/mcp/tools.mjs`(formatEvent/formatAwait 等呈现)、`src/mcp/_build-server.mjs`(若呈现在 server 层)。Test `scenarios/presentation-block-contract.mjs`。

**锚点:** 每事件渲染成带 handle/类型/turn 的块;codex 正文一律转义(`<`→`&lt;` 或 JSON-string 包裹),使 codex 无法注入 `</completion>` 等伪造边界;completion 空且有 message → 渲染指引「见上方 message 块」+ message_refs。

**Steps:** presentation-block-contract(块格式;codex 输出含 `</completion>` 被转义不破结构)→验证失败→实现呈现层→验证通过→sync-core→test-selfcheck→提交。

**实施状态（2026-07-13）:** Phase 7 已完成并经真实字段投影接缝复审修复。pull/push 共用 `<codex handle="…">` 外层与 `<message>`/`<text>`/`<gate>`/`<completion>`/`<status>` 分类块，每个事件块携带归属 handle、事件 id、turn；状态与 `ll_await` 统一走 status 块。所有 codex 可控正文和属性先转义 `&`，再转义 `<`/`>`/引号，因此原始边界与预编码实体都不能闭合或伪造控制块；push body、gate/completion nudge、rich completion 与 poll 均走同一 presentation 模块。空 completion 若有 directed message，则显示“交付见上方 message blocks”并渲染 `message_refs`；富帧继续保留 status/tokens/errors/thread。字段投影修复后，poll 对所有 ring 事件保留 `seq`，held gate 重建保留 `category/from_turn`，唯一 completion ring frame 在生成点携 `thread_id`，gated status 同时兼容 manager 的 `action` 与既有 `action_type`。`presentation-block-contract` 除保留 formatter 的五类块、伪造 `</completion>`/`<codex>`/`<gate>`、双重实体逃逸外，新增真实 `CodexSession → McpCodexHandle → McpCodexManager → codexTools` 集成流，覆盖 text/lifecycle id、首次与重复 poll gate turn、poll completion thread、user-input gated await action，以及 push 的 id/turn/thread/action；选择性剥离 seq 的 mutation 会稳定打红。29 Tier broker 自检与 plugin 17-tool + 11-file vendored byte-exact 自检全绿。

---

## Phase 8 — 全仓 sweep + 断言/文档 + instructions

**目标:** 改名 sweep(ll_start→ll_open、删 push_filter、await 高层删)、test-selfcheck 名单+计数、活文档、迁移矩阵、`_build-server` instructions。

**Files:** plugin/broker test-selfcheck、plugin.json/marketplace.json、活文档(ARCHITECTURE/README/CHANGELOG/ROADMAP)、agents/codex-driver.md、`_build-server.mjs` instructions。

**锚点(三层 triage 纪律,同两层化 §7.1):** 活引用改 / 历史记录(CHANGELOG/ADR/spec/plan/archive)留 / SKILL.md 用户 WIP 避开。用 `rg -uu`/`grep -a`。instructions 串改写为高低层两面 + pull/push + message/text 说明。

**Steps:** 全类型 sweep(rg -uu 找旧名)→逐 hit triage→改活引用→test-selfcheck 两侧绿→re-grep 归零(历史/SKILL 例外)→提交。

**实施状态（2026-07-13）：** Phase 8 已完成实施。最终工具名单与两侧 boot smoke 固定为 17；broker/plugin README、plugin ARCHITECTURE/CHANGELOG/ROADMAP/BACKLOG/docs index、codex-driver、plugin/marketplace metadata 与 MCP instructions 已同步到高低层两面、pull/push、message/text/completion、`ll_await` 反转和结构化呈现。`PUSH_NUDGES` 经数据流核实已无运行时读者，删除 manager 默认、plugin userConfig 与 `.mcp.json` env，并以 plugin selfcheck 防回归。全仓旧名复扫只保留历史记录、迁移说明、测试“legacy param 不存在”反证，以及用户 WIP `SKILL.md`。

## 收尾(实施完成后)

- 合并态评审(含 GPT 异血统)。
- billed 真机验收:message/text sentinel 遵守度、completion 每 turn、pull/push 切换、呈现层。
- 活文档同步 + ROADMAP 里程碑 + MEMORY 指针。
