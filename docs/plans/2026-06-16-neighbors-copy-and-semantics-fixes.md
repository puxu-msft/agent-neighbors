# Plan: neighbors 文案/语义修复（文案 6 项 + #1 死角单函数修复）

## Context
对 neighbors 插件的全部 agent 面向用语（Skills 描述、工具描述、消息投递/接收反馈）做了准确/精炼/信息充足三轴审计。两个独立 subagent **独立确认 4/4 核心问题** + 若干附加项。

**关键协作约束 + 用户决策：**
- **golden-puma** 主导 lock/reply 统一重设计，曾请求把 **#1/#3/#4** 全留给其重设计。
- **scarlet-heron** 正在独立 worktree 做 storage 重构，**会移动/重写** `send-core.mjs`/`deliver.mjs`/`locks.mjs`/`cursor`/`heartbeat`/`sessions`/`watch`/`idle-rewake`。
- **用户决策（覆盖 golden-puma 请求）：现在就在 main 上修 #1 死角。** 用户为最高权威。故 **#1 纳入本计划**；#3/#4 仍**留给 golden-puma**（用户只点了 #1，且 #3/#4 在 send-core/watcher-run，用户未授权动）。
- **#1 的修法恰好 == golden-puma 自己计划的方向**（"hasReply 按 shortRef 比"），且**仅触及 `deliver.mjs` 的 `hasReply` 一个函数**——碰撞面最小，golden-puma 可直接 rebase 采纳。

因此本计划 = **纯文案/描述/persona/SKILL（Scope 1–6）+ #1 单函数修复（Scope 7，仅 deliver.mjs::hasReply）**。其余契约项（#3/#4、deliver 内 A4 冗余）留给 golden-puma 重设计。

## Scope —— 现在做（无重叠）

### 1. `list` 工具描述：消除"其他邻居"误导（准确性 #2）
- 文件：`plugins/neighbors/mcp/neighbors-server.mjs:115`
- 现状：描述说"列出当前在线的**其他**邻居"，但 `onlineAliases()`（`sessions.mjs`）含自己，靠 agent 呈现时排除。
- 改法：仅改**描述串**，说明含自己、呈现时自行排除。**不动 handler、不动空态串**（`mcp-server.test.mjs:143` 钉了 `/没有其他在线邻居/`）。

### 2. `read` 工具描述：纠正"或"低估全通道合并（准确性 A1）
- 文件：`neighbors-server.mjs:122`
- 现状："广播**或**你自己信箱"暗示二选一，实际默认 `channel='all'` 返回 广播∪inbox(new∪cur)。
- 改法：描述串改为反映默认合并行为。

### 3. `send` 工具描述：补 `expects_reply` 文档（充足性，review Top1）
- 文件：`neighbors-server.mjs:111`
- 现状：schema 有 `expects_reply` 但描述只字未提，agent 无从知道何时设。
- 改法：加一句**行为轻量**的说明（"确需对方回应再继续时设 true，会触发等待引导"），不绑定具体等待机制（机制由 golden-puma 重写）。

### 4. channel `INSTRUCTIONS`：全角标点统一（精炼/一致 #LOW）
- 文件：`plugins/neighbors-channel/mcp/channel-server.mjs:18`
- 现状：半角 `()` `;` `,`，与全仓全角风格不一致。
- 改法：改全角；内容不变。

### 5. persona 注入：补 `lock`/`lock_list`（充足性，review Top3）
- 文件：`plugins/neighbors/scripts/on-session-start.mjs:28-33`
- 现状：persona 只列 list/send/status，漏 lock —— 唯一保证在场的面却不提冲突规避原语。
- 改法：加一行高层提示（"`lock`/`lock_list` 认领/查看区段锁，避免与邻居改同一文件"）。高层措辞，不绑 lock 细节（golden-puma 重设计 lock UX 时再细化）。

### 6. SKILL.md：补"区段锁"小节（充足性，review Top4）
- 文件：`plugins/neighbors/skills/neighbors-coordination/SKILL.md`
- 现状：frontmatter `allowed-tools` 授予 lock/lock_list，正文"怎么用"却止于 read，从不解释锁。
- 改法：在"怎么用"后加一节，简述 `lock(op=acquire/release)` 与 `lock_list`，呼应已有 ✅/❌ 约定。

## Scope 7 —— #1 死角修复（用户决策，仅 deliver.mjs::hasReply）

### 根因链（双 subagent 已确认）
- agent 全程只见 `shortRef(id)`（ULID 末 6 位），工具描述也让它把 `#xxxxxx` 填进 `reply_to` → 回复方写入的 `reply_to` 是 6 位短 ref。
- `expects_reply` 武装 watcher 用 `--reply-to ${row.id}`（**完整 26 位 ULID**，`send-core.mjs:38`），predicate 调 `hasReply(alias, replyTo)`（`watcher-run.mjs:56`）。
- `hasReply` 做全等 `m.reply_to === reqId`（`deliver.mjs:49`）→ 6 位 ≠ 26 位 → **精确匹配永不命中**；只剩 `hasFromAfter(responder)` 兜底，而 responder 仅点对点才加（`send-core.mjs:37`）→ **broadcast+expects_reply 只能 timeout**（结构死角）。

### 修法（== golden-puma 计划方向；subagent review: APPROVE-WITH-CHANGES，已纳入 4 项调整）
**同一个 full-vs-short id 比较 bug 出现在两处，须一并归一（review 第 1 项：漏了第二处）：**
- **(A)** `common/lib/deliver.mjs::hasReply`：`m.reply_to === reqId` → `m && m.reply_to && shortRef(m.reply_to) === shortRef(reqId)`。`shortRef` 已在 `deliver.mjs:2` import。**这处关闭死角**——predicate 命中、watcher 唤醒。
- **(B)** `plugins/neighbors/scripts/watcher-run.mjs:64`：reply-**预览**过滤 `m.reply_to === replyTo` 同样全等 full id → broadcast 场景预览恒空（唤醒仍工作，但预览静默无内容）。同样 `shortRef` 归一，避免"半修"陷阱。（注：这是预览过滤式，**非** golden-puma 保留的两条"下一步反馈串"——那两条不碰。）
- 效果：reqId 完整、reply_to 短 → 末 6 位相等即命中。p2p 精确路径恢复；**broadcast 期待回应只要回复线程化了该 shortRef 即命中，不依赖 responder → 死角消除**。
- **不动 `send-core.mjs`**（`--reply-to ${row.id}` 保持完整，归一在比较侧吸收）。
- null 安全：`shortRef(null)→''`，reqId 恒非空 → 不会误配；末 6 位碰撞概率 32^6≈1.07e9 可忽略（advisory）。
- **残留边界（commit 注明）**：回复方完全不线程化 `reply_to` 的 broadcast 回复仍无法匹配（无 responder 即无 `hasFromAfter` 兜底）——by design，超出 #1 范围。

### 测试
- 现有 `request-reply.test.mjs`（查 `--reply-to`/`--responder` 串）、`deliver.test.mjs`（formatMessages）、`condwatch.test.mjs`（≤6 字符 id，shortRef 幂等）**均不受影响**（review 第 5 项逐条核验通过；`hasReply('jade-owl','nope')` 仍 false）。
- **新增回归**（入 `request-reply.test.mjs`）：inbox 存一条 `reply_to = shortRef(fullId)` 的消息 → `hasReply(alias, fullId)` 为 **true**（正是修前不可能的短-vs-全场景）；附 broadcast 无 responder 也命中一例。**不可**写成 ≤6 字符全等（那种修前也过）。

## 协作动作（执行期，按序）
1. **认领锁**：分别 `lock(op=acquire, resource="common/lib/deliver.mjs", from="cobalt-raven")` 与 `lock(op=acquire, resource="plugins/neighbors/scripts/watcher-run.mjs", from="cobalt-raven")` —— 向 scarlet-heron worktree 重构示警这两处我在动。
2. **回 golden-puma**（其 ⏳ 待确认）：用户覆盖了"全留给你"，#1 现在 main 修；修法 == 你计划的 shortRef 归一，触及**两处比较式**：`deliver.mjs::hasReply` + `watcher-run.mjs:64`（reply 预览过滤，subagent review 发现的第二处同 bug）；**不碰**那两条 watcher-run 下一步反馈串、不碰 send-core 返回串；#3/#4 仍归你；你重设计直接 rebase 这两处即可。请 scarlet-heron 合回时留意这两处。
3. 实施 Scope 1–7 → `npm run build` → `npm test` → 细粒度提交。
4. 完成后 `status` 更新 + 释放两把锁。

## 留给 golden-puma（本计划不碰）
- **#3** watcher-run **下一步反馈串**（`send-core.mjs:38`、`neighbors-server.mjs:27`）——注意与本计划碰的 `watcher-run.mjs:64` 预览过滤是不同行。
- **#4** send 回执改 shortRef（`send-core.mjs:28,33`）。
- **A4** deliver.mjs 内 `⏳期待回应` 与 REMINDER 冗余。
- 均在 storage 重构合回后由 golden-puma 于新结构上做。

## 验证
1. 改 #1–#4（MCP 源描述/INSTRUCTIONS）或 Scope 7（common/lib/deliver.mjs）后**必须** `npm run build`：重生成 bundle + 重镜像 common/lib→scripts/lib（`bundle-freshness.test.mjs` 钉 bundle==源现编字节、scripts/lib==common/lib 字节）。persona(#5)/SKILL(#6) 直接运行/读取，无需 build。
2. `npm test` 全绿（重点：`deliver`、`request-reply`（含新增 #1 回归）、`bundle-freshness`、`mcp-server`、`plugin-assets`、`hook-session-start`）。
3. 经 MCP 协议 `listTools` 抽查 send/list/read 描述文本已更新（参照 bundle-freshness 隔离握手用例）。
4. 提交：源 + 重生成的 `*.bundle.mjs` + scripts/lib 一并 stage，`git add -- <paths>` 细粒度（共享工作树，见 memory）。

## 风险
- #1：两处同一比较式（`deliver.mjs::hasReply` + `watcher-run.mjs:64` 预览过滤），各一行 + null 安全；shortRef 末 6 位碰撞概率可忽略（advisory），与 golden-puma 既定方向一致。碰撞面 = 与 scarlet-heron worktree 的 deliver/watch 重构在这两处可能冲突 → 已用两把锁 + 通知缓解。subagent review 已核验：无误配、无其他 hasReply 消费者受影响、现有测试全活。
- 其余：纯文案/描述，不改 handler 行为。机械耦合：MCP 描述/deliver 改动需 `npm run build` 重建 bundle + 重镜像 scripts/lib 并一起提交（freshness 测试 a/b），否则红。
