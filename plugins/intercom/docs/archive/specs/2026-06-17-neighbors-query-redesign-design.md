# read → query 重构设计（分页 / 游标 / 富过滤）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定下把只读历史工具 `read` 重命名为 `query` 并增强（渠道分离、双模式分页、富过滤）。
> **现状：已实现且仍为当前设计——`query` 是现行只读历史查询工具（`read` 已彻底消失）。后续仅命名/路径迁移：产品改名后工具 id 为 `mcp__plugin_intercom_chat__query`，路径 `common/lib/messages.mjs`/`neighbors-server.mjs` → `plugins/intercom/lib/messages.mjs`/`intercom-server.mjs`，且 bundle/镜像管线已随「无 bundle」改造删除；`query` 的 `channel` 现支持 `room:<rid>` 三选一（房间模型扩展）、`as`/`sender` 接受别名或 sid。** 当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §7 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> **状态：✅ 已实现并落 main（564/564 绿，经最终独立对抗复审 SHIP）。** 实现见 commits 3cfc1a5（querycore）→302df14/667b345（repliedRefsBy + GC 回归）→7d1db36（query 文案）→d8facc1（read→query handler+改名）→e79989e（删 read*）→ build/doc 收尾。实现计划：[`docs/archive/plans/2026-06-17-neighbors-query-redesign.md`](../plans/2026-06-17-neighbors-query-redesign.md)。
>
> **复审纳入（见 §4.3/§6/§7/§9/§10）：** BLOCKER-1 重命名漂移面（SKILL allowed-tools 能力门 + commands + 三测试）已补入 §9；BLOCKER-2 unanswered 的 GC 假阳性已降级为 best-effort 并加回归测试；MAJOR `queryLine` 去 `⏳`（避免与 `deliverLine` 揉）、unanswered 扫描收紧为「候选发件人信箱+广播」、before/after 互斥与钳位移入 handler、`_order` 独立 oracle 升为硬要求。
>
> **作者：** crimson-hawk ｜ **日期：** 2026-06-17
>
> **关联：** [`docs/ARCHITECTURE.md`](../../ARCHITECTURE.md)；[`docs/archive/specs/2026-06-17-messages-template-engine-design.md`](./2026-06-17-messages-template-engine-design.md)（messages 双语/模板法则，本设计沿用其「语境变体存具名常量、绝不揉」纪律）；[`common/lib/deliver.mjs`](../../../common/lib/deliver.mjs)（`hasReply` 回复定位机制，unanswered 判定复用其思路）。

---

## 1. 背景与动机

当前 `read` 工具是邻居消息历史的手动回看入口。它与自动投递（cursor-based、一次性消费）互补、不冗余：自动投递只覆盖「会话启动后到达且未消费」的新消息，而 `read` 是回看已消费消息、入场前广播历史、compact 后恢复的**唯一**路径（见保留决策讨论）。

但现有 `read` 的查询能力很薄：仅 `as` / `channel(all|broadcast|inbox)` / `limit`，且 `channel=all` 会把广播与私人信箱揉在一起。本设计把 `read` 重构为 `query`，提供：

- **渠道分离**：广播与私人信箱不再混查（去掉 `all`）。
- **双模式分页**：游标（稳定相对翻页）+ 偏移（直接跳位）。
- **富过滤**：发件人、待回应、文本子串。

动机痛点：①回看历史只能拉最近 N 条、无法翻页到更早；②广播与信箱混排难辨；③无法定向「谁发的 / 我还欠谁回复 / 谁提过某关键词」。

## 2. 目标 / 非目标 / 不变式

### 目标
- `read` → `query` 重命名，单一只读历史查询入口。
- 渠道二选一（`broadcast` | `inbox`），不混。
- 游标分页（`before`/`after` 按 `#ref`）+ 偏移分页（`offset`）共存，互斥择一生效。
- 三个可选过滤维度：`sender` / `unanswered` / `contains`，AND 组合。
- 排序与切片一律按存储层 `_order` 令牌——FS（`_order===id`）/ Redis（`_order=seq`）皆正确。

### 非目标 / 范围约束（KISS）
- 不做线程追踪（`reply_to` 链遍历）——本轮砍掉。
- 不做时间范围过滤（`since`/`until`）——游标已覆盖「翻更早」，YAGNI。
- 不做后端原生游标下推——handler 内存切片即可（advisory 邻居协作量级，渠道全量 `list` 已是现状）。
- 不保留 `read` 别名——MCP 工具仅供同仓邻居会话用、无外部消费者，直接换。

### 不变式
- **只读**：`query` 不写、不动游标、不 claim、不锁——纯查询，零并发副作用（保持 `read` 现有性质）。
- `queryLine` 与 `deliverLine` / 既有 `readLine` 是**语境变体**：各守字节、各带「别并」注释（沿用 messages.mjs 既有纪律）。
- 渲染按 `_order` 排序，**绝不**按 `msg.id` 直排（Redis 下 id≠order）。

## 3. 参数模型

```
query(
  channel:     'broadcast' | 'inbox',   // 必填,二选一,不混
  as?:         alias,                    // 视角(默认=本会话自己);见 §4.1
  sender?:     alias,                    // 过滤:只看该邻居发的(from===sender)
  unanswered?: boolean,                  // 过滤:只看 expects_reply 且 as 尚未回复的;见 §4.3
  contains?:   string,                   // 过滤:正文子串,大小写不敏感
  // —— 分页两模式,互斥;都不给 = 最近一页 ——
  before?:     ref,                      // 游标:早于该 #ref(更旧方向)
  after?:      ref,                      // 游标:晚于该 #ref(更新方向)
  offset?:     number,                   // 偏移:从最近端跳过 N 条
  limit?:      number,                   // 页大小,默认 20,上限 100
)
```

协议层（zod，沿用现有 per-field shape-map 形态、不引入 `z.object().refine`）：`channel` 为**必填** enum（**语义翻转**：旧 `read` 的 `channel` 是 optional 且默认 `all`，新 `query` 去掉 `all`、改必填——schema 与 `descQuery` 文案都要同步去掉「默认 all」措辞）；`as`/`sender` 为别名正则 `^[a-z0-9-]+$` 的 `.optional()`；`before`/`after`/`contains` 为 `.optional()` 字符串；`offset`/`limit` 为 `.int().nonnegative().optional()`。

**跨字段约束放 handler**（避开 `.refine` 对 `registerTool` shape-map 形态的结构改动与 SDK 接受性未验风险）：`before` 与 `after` 同给 → 抛错（互斥）；`limit` 钳到 `[1, 100]`（默认 20）；`offset` 越界（≥ 集合大小）→ 空结果 `noMessages()`。

## 4. 语义细节

### 4.1 `as` —— 统一的「以谁的视角在看」（默认 = 本会话别名）

| 渠道 | `as` 对**视图**的作用 | `as` 对 **unanswered** 的作用 |
|------|----------------------|------------------------------|
| `inbox` | 读 `as` 的信箱（默认自己；填别名 = 看该邻居信箱） | 基准回复者 = `as` |
| `broadcast` | 忽略（广播无按人分箱，恒显示全部、含自己发的） | 基准回复者 = `as` |

要点：`as` 是单一概念「视角」。inbox 渠道它决定看谁的信箱；broadcast 渠道视图不分箱（显示全部），但 `unanswered` 的「谁该回复」始终以 `as` 为基准。默认 `as` = 发起查询的本会话别名（handler 自动解析，与现有 send 别名解析同源）。

### 4.2 `sender` —— 发件人过滤

`from === sender`。两渠道通用、可选。命名为 `sender`（非 `from`）以避免与 `as`（视角/收件方）在心智上混淆。

### 4.3 `unanswered` —— 「as 视角的回复欠账」（best-effort over GC'd 历史）

定义：候选 `m` 为 unanswered ⟺ `m.expects_reply === true` **且** `m.from !== as`（不欠自己回复，自发的 expects_reply 不计）**且** `as` 尚未回复它（不存在一条 `from === as 且 shortRef(reply_to) === shortRef(m.id)` 的消息）。

**回复定位**（按 `send-core.mjs:38` 实证）：回复经 `send`/`reply` 写入，P2P 回复落在 **`to`（= 原发件人）的信箱**，广播回复落在广播渠道。据此**收紧扫描**为「候选发件人集 + 广播」、而非全部信箱：

1. 取候选集（已定界 + `expects_reply` + `from!==as`），收集其**去重发件人集** `senders`。
2. 跨「`senders` 中每个别名的信箱 new∪cur」+「广播渠道」，收集所有 `from === resolve(as)` 的消息的 `shortRef(reply_to)`，构成「as 已回复集」`S`。
3. 候选 `m` 为 unanswered ⟺ `shortRef(m.id) ∉ S`。

这比「扫全部 `listInboxAliases` 信箱」窄得多（界于候选发件人数,非邻居总数），也避免无谓读遍全体邻居信箱。

**已知局限（必须在工具描述里点明、不可假装精确）**：
- **GC 假阳性**：`gcInboxCur`（7 天回收 `cur` 已读私信）/ `gcBroadcast`（删水位线下广播）会把 `as` 的旧回复物理删除，而原 `expects_reply` 消息可能存活于另一 box/渠道 → 该问题**重新显示为未回复**。故 `unanswered` 是**近期历史的 triage 辅助、非持久欠账账本**；早于 `cur` 保留期（7 天）的条目其判定不可靠。**不**声称与 `hasReply` 同级正确（`hasReply` 的正确性是 reply-wait 窗口内的、不迁移到历史回看）。
- **shortRef 碰撞假阴性**：`S` 用末 6 位归一，若 `as` 对**另一条**末 6 位相同的消息回过，会把本候选误判为已回复（漏报欠账）。此为系统 shortRef 线程化的固有限制，记录在案、不在本设计消除。

triage 用例：
- `query(channel="inbox", unanswered=true)` → 「我还欠谁的回复」。
- `query(channel="inbox", as="jade-vole", unanswered=true)` → 「jade-vole 还欠谁的」。
- `query(channel="broadcast", unanswered=true)` → 「我没接的、求回应的广播」。

### 4.4 `contains` —— 文本子串

对 `m.body` 做大小写不敏感子串匹配。

### 4.5 过滤组合

`sender ∧ unanswered ∧ contains`，全部可选、AND 叠加；在「定界（channel + as）」之后、「分页」之前作用于消息集。

## 5. 处理管线

```
定界(channel + as)            // inbox: 读 as 的 new∪cur; broadcast: 读广播全量
  → 过滤(sender ∧ unanswered ∧ contains)
  → 排序(按 _order 升序)
  → 分页(见 §6)
  → 渲染(锚点 + queryLine[] + 页脚)
```

排序：始终用存储层 `_order` 升序（不透明、单调；FS 串比较 / Redis 数值比较，单部署内类型一致）。

## 6. 分页（双模式，互斥；优先级 游标 > 偏移）

| 模式 | 触发 | 语义 |
|------|------|------|
| **游标** | 给 `before` 或 `after` | 解析该 `#ref` 对应消息的 `_order` 作边界；`before` 取 `_order < 锚点` 中**最接近锚点的较旧** `limit` 条，`after` 取 `_order > 锚点` 中**最接近锚点的较新** `limit` 条 |
| **偏移** | 给 `offset`（且无 `before`/`after`） | 从最近端跳过 `offset` 条，再取 `limit` 条 |
| **默认** | 三者皆不给 | 等价 `offset=0`：最近 `limit` 条 |

- **方向精确语义**（升序排列后）：`before` = 取「`_order < 锚点`」子集的**末** `limit` 条（紧邻锚点的更旧一页）；`after` = 取「`_order > 锚点`」子集的**首** `limit` 条（紧邻锚点的更新一页）。两者展示仍升序。
- **游标锚点**用 agent 全程熟悉的 `#ref`（短 ref）。锚点在**定界后、过滤前**的渠道集合中按 `shortRef` 定位、取其 `_order` 作边界——锚点解析独立于 `sender`/`unanswered`/`contains` 过滤，这样改过滤条件不会让游标失效（过滤只作用于取出的页窗）。因比较恒用 `_order`，FS/Redis 都正确（已对 Redis `_order=seq` 核验：`list` 返回即按 seq 排序，锚点对象携带自身 `_order`，解析与排序一致）。
- **锚点找不到 / 歧义**：`#ref` 在定界集合中无匹配 → 报错「ref 失效，可不带游标重查」。短 ref 碰撞（末 6 位相同）有 >1 匹配 → **报错「ref 歧义」**，不静默取一条（静默会翻错页、跳过历史，对"稳定翻页"是隐性正确性缺陷）。
- **翻进 GC 区是历史到底的终止信号**：页脚给出的 `before=<ref>` 在下次调用前可能已被 `gcBroadcast`/`gcInboxCur` 回收，届时该 ref 触发「ref 失效」报错——这是**预期的历史触底**，非缺陷；工具描述应如此说明，避免读成异常。
- **游标优先**：`before`/`after` 与 `offset` 同给时，以游标为准（offset 忽略）。
- **偏移不稳定性**（已知、可接受）：并发插入新消息会令 `offset` 第二页错位（重复/漏）。游标无此问题。文档/描述里点明偏移适合「快速跳位粗看」、稳定翻页用游标。
- **显示顺序**：每页内按时间升序（像聊天记录，最旧在上、最新在下），与现有 `read` 的 `slice(-n)` 后升序展示一致。
- **`limit`**：默认 20、上限 100（防把整条渠道灌进上下文）；越界钳到 100。

## 7. 输出格式

复用现有渲染原语，**重命名**（不改字段集，避免与 `deliverLine` 揉）：

- `readLine` → `queryLine`：保持现有 `[#ref from→to · label ↩#replyRef] body` 字段集**不变**——**不加** `⏳` mark。理由（MAJOR-6）：`deliverLine` 与 `readLine` 的**定义性差异**正是「`deliverLine` = `你`/`selfRecipientLabel` + `mark`」对「`readLine` = 真实 `to` + 无 mark」。给 `queryLine` 加 mark 会令其字段集与 `deliverLine` 完全重合、退化成近重复，违反 `messages.mjs:14`「语境变体绝不揉」。故 `queryLine` 就是「真实 `to` + 无 mark」的 `readLine` 改名版，与 `deliverLine` **别并**注释保留。"待回应"语义由 `unanswered` 过滤在**集合层**表达（整页即欠账集），不靠逐行标记。
- **`to` 渲染**：`m.to === 'broadcast' ? broadcastLabel() : m.to`——inbox 渠道 `as=别人` 时 `to` 就是该邻居真实别名（如 `jade-vole`），**不**用 `selfRecipientLabel()`（"你"）。这是 `query` 与 `deliver` 的唯一渲染分歧点，实现时勿照搬 deliver。
- `readBlock` → `queryBlock`：锚点 + 行 + **页脚**。
- **新增页脚串**：当所选方向仍有更多消息时，给出下一页锚点提示，如：
  `更早 → query(channel="broadcast", before="xyz789")`（`before` 翻页时）/ 对称的 `更新 →`（`after` 翻页时）。无更多则不出页脚。
- 空结果 → 复用 `noMessages()`。

页脚是新的具名双语导出（`queryPageFooter` 之类）——新表面、非任何函数的变体，不触发字节变体规则；遵循 messages.mjs 决策框架（带变量的 JS 文本函数，解构参数）。

## 8. 错误 / 边界

| 情形 | 行为 |
|------|------|
| `channel` 缺失/非法 | zod 协议层拒（结构化报错） |
| `before` 与 `after` 同给 | handler 抛错（互斥） |
| 游标 `#ref` 在定界集合找不到 | 报错（ref 失效，建议不带游标重查） |
| 游标 `#ref` 在定界集合 >1 匹配（末 6 位碰撞） | 报错（ref 歧义），不静默取一 |
| `as`/`sender` **格式非法**（含路径穿越字符） | zod 正则 + handler `assertAlias` 纵深拒（抛错） |
| `as`/`sender` **格式合法但邻居不存在 / 无信箱** | 空结果 `noMessages()`（FS `listMessages` 缺目录返 `[]`；两路径不同、测试都覆盖） |
| `limit` 越界 | 钳到 `[1,100]`，默认 20 |
| `offset` ≥ 集合大小 | 空结果 `noMessages()` |
| 自发的 `expects_reply` 消息（`from===as`） | 不计入 `unanswered`（不欠自己回复，见 §4.3） |
| 过滤后空集 | `noMessages()` |

## 9. 触达文件 / build / 时序

### 文件

**A. 运行时（messages + server）**
- [`common/lib/messages.mjs`](../../../common/lib/messages.mjs)：
  - `descRead` → `descQuery`：summary 改「查询消息历史」，params 补 `channel`/`as`/`sender`/`unanswered`/`contains`/`before`/`after`/`offset`/`limit` 的 `.describe()` 文案（双语成对，en 可后补 `null` 回退）；`channel` 文案**去掉「默认 all」**（已必填、无 all）。
  - `readLine` → `queryLine`（**字段集不变、不加 mark**），`readBlock` → `queryBlock`（+页脚孔）；更新「别并」注释指向 `queryLine`（与 `deliverLine` 仍是「真实 to/无 mark」对「你/有 mark」的变体）。
  - 新增 `queryPageFooter`（分页提示，带变量）。
  - persona（`personaBlock`，`messages.mjs:230`）内 `read 手动翻看…` → `query …` 措辞调整。
- [`plugins/neighbors/mcp/neighbors-server.mjs`](../../../plugins/neighbors/mcp/neighbors-server.mjs)：
  - `read` handler → `query`：实现定界 / 过滤 / 排序 / 双模式分页 / 渲染；handler 内做 before/after 互斥 + limit 钳位 + offset 越界判定。
  - `registerTool('read', …)` → `registerTool('query', …)`：inputSchema 扩展（per-field shape-map，**不**用 `.refine`）。
  - 复用 `getMessageStore().list`、`shortRef`、`assertAlias`、`broadcastLabel`、`currentTimeAnchor`、`timeLabel`。
- unanswered 收紧扫描 helper：在 deliver.mjs 旁新增只读 `repliedRefsBy(as, senders)`（扫 `senders` 信箱 + 广播收 `from===as` 的 `shortRef(reply_to)` 集）——与 `hasReply` 同族、可单测。

**B. 重命名漂移面（BLOCKER：缺则工具不可用 / 测试红）**
- [`plugins/neighbors/skills/neighbors-coordination/SKILL.md`](../../../plugins/neighbors/skills/neighbors-coordination/SKILL.md)：
  - **`allowed-tools:`（第 4 行）** `…_chat__read` → `…_chat__query`——这是**能力门**：不改则 `query` 未被 whitelist、协调 skill 里**不可调用**。且有严格相等测试钉死（见下）。
  - 正文 §22-23：`read({ as })` → `query({ channel, as })`，「read/注入里…#xxxxxx」措辞更新。
- [`plugins/neighbors/commands/neighbors.md`](../../../plugins/neighbors/commands/neighbors.md)：第 3 行 `argument-hint` 的 `read`、第 15 行 `read({ as })`、第 19 行用法串里的 `read` → `query`。
- **测试（重命名即红，必须同改）**：
  - `tests/plugin-assets.test.mjs`：`['send','list','status','read']` 两处 `.includes` 循环（SKILL + command 正文）→ `query`；`allowed-tools 严格相等` 测试（`actual deepEqual mcp__plugin_<plugin>_chat__<handler键>`）随 handler 键 `read→query` + SKILL 改名自动对齐，须一并核。
  - `tests/mcp-server.test.mjs:177`：硬编码 `['list','lock','lock_list','read','send','status']` → 把 `read` 换 `query` 重排序。
  - `tests/server-outputs.test.mjs:64-83`：`read` handler 行为测试 → `query`（并扩展为新维度，见 §10）。

**C. 复核无遗漏**：实现前 `grep -rn "\bread\b\|__read\|handlers.read\|'read'" plugins/ tests/ common/ docs/` 兜底，确认无其他引用（watcher-run 预览、ARCHITECTURE 等）漏改。

### build
~~改动 `common/lib/messages.mjs` 后：`node build/build.mjs` 重新生成两个 `*.bundle.mjs` 与 `plugins/neighbors/scripts/lib/` 镜像。提交时按 fine-grained staging：源与重生成的 bundle/镜像一并提交（无邻居未提交的 messages.mjs 源时才提 bundle）。~~（现：bundle/镜像/`build/build.mjs` 已随「无 bundle」改造删除——改 `plugins/intercom/lib/messages.mjs` 直接提交即可、无派生物需重建）

### 时序
1. re-verify 门控（`list`/`lock_list` 无人占目标文件）。
2. acquire `common/lib/messages.mjs` + `plugins/neighbors/mcp/neighbors-server.mjs` 锁。
3. TDD：先写 `query` 行为测试（红）→ 实现（绿）→ build → 全量绿。
4. 独立对抗复审（完成/报告前，无条件）。
5. 提交（conventional commits，分阶段）；释放锁；更新 ARCHITECTURE/相关索引文档。

## 10. 测试策略

按维度测**行为/结构**，**不**逐字钉模板文案（沿用 violet-finch 落地的 prose→behavior 纪律）：

- **渠道定界**：`broadcast` 只出广播；`inbox` 只出信箱；二者不混；`as` 切换看到不同信箱（含 `as=别人` 看他人信箱）。
- **过滤**：`sender` 只剩该发件人；`unanswered` 命中「as 未回复的 expects_reply」、排除「as 已回复的」（构造 reply_to 命中/不命中两例）、排除「`from===as` 自发的」；`contains` 大小写不敏感子串。
- **unanswered 的 GC 假阳性（硬要求，BLOCKER-2 回归）**：构造「原 expects_reply 存活 + as 的回复已被 `gcInboxCur` 回收」的 fixture，断言该条**重新显示为未回复**——以此固化「best-effort、非持久账本」契约（防未来误以为精确）。
- **分页**：游标 `before` 取紧邻锚点更旧页、`after` 取紧邻锚点更新页、锚点失效报错、锚点歧义（末 6 位碰撞）报错、`before`+`after` 互斥报错；`offset` 跳位、越界返空；游标优先于 offset；`limit` 钳位；默认最近页。
- **排序正确性（独立 oracle，硬要求）**：注入一个 `list` 返回「`_order` 与 `id` 词序相反」的 fake store，断言输出跟随 `_order`、**非** `id`。**FS-only 测试不算数**（FS `_order===id`，无法区分二者，是自洽非独立 oracle）——必须显式制造 id≠order 分歧。
- **边界**：空结果；`as`/`sender` **格式合法但不存在**→空、**格式非法**→协议层/`assertAlias` 抛——两路径分别测。
- **重命名漂移闸**：依赖现有 `plugin-assets`/`mcp-server` 测试（allowed-tools 严格相等、工具名清单）作改名一致性闸——改完跑全量须绿。
- **渲染结构**：`queryLine` 含 `#ref`/发件方/收件方（`as=别人` 时为真实别名、非「你」）/可选 `↩#replyRef`，**无 ⏳ mark**；页脚在有更多时出现、无更多时不出现——断言**结构与变量接线**，非字节文案。
