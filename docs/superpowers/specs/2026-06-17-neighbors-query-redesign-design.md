# read → query 重构设计（分页 / 游标 / 富过滤）

> **状态：草案（spec-first）。** 基线：messages.mjs 双语模板化 + MCP 工具描述结构化已落 main（indigo-bear / violet-finch，06-17 上午）。开工前 re-verify：当前 main 仍含 `readLine`/`readBlock`/`descRead`/`noMessages` 与 `read` handler；动手前重跑 `list`/`lock_list` 核实无人占 `common/lib/messages.mjs` 或 `plugins/neighbors/mcp/neighbors-server.mjs`。
>
> **作者：** crimson-hawk ｜ **日期：** 2026-06-17
>
> **关联：** [`docs/ARCHITECTURE.md`](../../ARCHITECTURE.md)；[`docs/superpowers/specs/2026-06-17-messages-template-engine-design.md`](./2026-06-17-messages-template-engine-design.md)（messages 双语/模板法则，本设计沿用其「语境变体存具名常量、绝不揉」纪律）；[`common/lib/deliver.mjs`](../../../common/lib/deliver.mjs)（`hasReply` 回复定位机制，unanswered 判定复用其思路）。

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

协议层（zod）校验：`channel` 为必填 enum；`as`/`sender` 为别名正则 `^[a-z0-9-]+$`；`before`/`after`/`contains` 为字符串；`offset`/`limit` 为非负整数。`before` 与 `after` 同给 → 报错（互斥）。

## 4. 语义细节

### 4.1 `as` —— 统一的「以谁的视角在看」（默认 = 本会话别名）

| 渠道 | `as` 对**视图**的作用 | `as` 对 **unanswered** 的作用 |
|------|----------------------|------------------------------|
| `inbox` | 读 `as` 的信箱（默认自己；填别名 = 看该邻居信箱） | 基准回复者 = `as` |
| `broadcast` | 忽略（广播无按人分箱，恒显示全部、含自己发的） | 基准回复者 = `as` |

要点：`as` 是单一概念「视角」。inbox 渠道它决定看谁的信箱；broadcast 渠道视图不分箱（显示全部），但 `unanswered` 的「谁该回复」始终以 `as` 为基准。默认 `as` = 发起查询的本会话别名（handler 自动解析，与现有 send 别名解析同源）。

### 4.2 `sender` —— 发件人过滤

`from === sender`。两渠道通用、可选。命名为 `sender`（非 `from`）以避免与 `as`（视角/收件方）在心智上混淆。

### 4.3 `unanswered` —— 「as 视角的回复欠账」

定义：`expects_reply === true` **且** `as` 邻居尚未回复它——即不存在一条 `from === as 且 reply_to === 本条 ref` 的消息。

**回复定位**（本系统约定）：回复经 `send`/`reply` 写入，落点为「原请求方信箱」或「广播」。判定按**单趟扫描**实现，避免逐候选 N 次扫：

1. 跨「所有信箱（`listInboxAliases`）的 new∪cur」+「广播渠道」，收集所有 `from === resolve(as)` 的消息的 `reply_to`（短 ref 归一），构成「as 已回复集」`S`。
2. 候选消息 `m` 为 unanswered ⟺ `m.expects_reply === true && shortRef(m.id) ∉ S`。

短 ref 归一：与 `hasReply` 一致——回复方写入的 `reply_to` 是短 ref，候选 `m.id` 是完整 ULID，两侧取 `shortRef` 才命中。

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
- **游标锚点**用 agent 全程熟悉的 `#ref`（短 ref）。锚点在**定界后、过滤前**的渠道集合中按 `shortRef` 定位、取其 `_order` 作边界——锚点解析独立于 `sender`/`unanswered`/`contains` 过滤，这样改过滤条件不会让游标失效（过滤只作用于取出的页窗）。因比较恒用 `_order`，FS/Redis 都正确。锚点 `#ref` 在定界集合中找不到 → 报错（提示 ref 失效，可不带游标重查）。短 ref 碰撞（末 6 位相同）概率极低且非灾难：取最新匹配项作锚点。
- **游标优先**：`before`/`after` 与 `offset` 同给时，以游标为准（offset 忽略）。
- **偏移不稳定性**（已知、可接受）：并发插入新消息会令 `offset` 第二页错位（重复/漏）。游标无此问题。文档/描述里点明偏移适合「快速跳位粗看」、稳定翻页用游标。
- **显示顺序**：每页内按时间升序（像聊天记录，最旧在上、最新在下），与现有 `read` 的 `slice(-n)` 后升序展示一致。
- **`limit`**：默认 20、上限 100（防把整条渠道灌进上下文）；越界钳到 100。

## 7. 输出格式

复用现有渲染原语，**重命名 + 微调**：

- `readLine` → `queryLine`：在现有 `[#ref from→to · label ↩#replyRef] body` 基础上**补 `⏳` expects_reply 标记**（仅该条 `expects_reply` 时），便于 unanswered 三态一眼可辨。仍是 `deliverLine` 的语境变体（收件方用真实 `to`、`as` 视角；与 deliver 的「你」+尾标变体**别并**）。
- `readBlock` → `queryBlock`：锚点 + 行 + **页脚**。
- **新增页脚串**：当所选方向仍有更多消息时，给出下一页锚点提示，如：
  `更早 → query(channel="broadcast", before="xyz789")`（`before` 翻页时）/ 对称的 `更新 →`（`after` 翻页时）。无更多则不出页脚。
- 空结果 → 复用 `noMessages()`。

页脚是新的具名双语导出（`queryPageFooter` 之类），遵循 messages.mjs 决策框架（带变量的 JS 文本函数，解构参数）。

## 8. 错误 / 边界

| 情形 | 行为 |
|------|------|
| `channel` 缺失/非法 | zod 协议层拒（结构化报错） |
| `before` 与 `after` 同给 | 报错（互斥） |
| 游标 `#ref` 在定界集合找不到 | 报错（ref 失效，建议不带游标重查） |
| `as` 是别名但该邻居无信箱 | 空结果 `noMessages()` |
| 非法 alias / 含路径穿越字符 | zod 正则 + handler `assertAlias` 纵深防御（沿用现有） |
| `limit` 越界 | 钳到 [1,100]，默认 20 |
| 过滤后空集 | `noMessages()` |

## 9. 触达文件 / build / 时序

### 文件
- [`common/lib/messages.mjs`](../../../common/lib/messages.mjs)：
  - `descRead` → `descQuery`：summary 改「查询消息历史」，params 补 `channel`/`as`/`sender`/`unanswered`/`contains`/`before`/`after`/`offset`/`limit` 的 `.describe()` 文案（双语成对，en 可后补 `null` 回退）。
  - `readLine` → `queryLine`（+`mark`），`readBlock` → `queryBlock`（+页脚孔）；更新「别并」注释指向 `queryLine`。
  - 新增 `queryPageFooter`（分页提示，带变量）。
  - persona（`personaBlock`）内 `read 手动翻看…` → `query …` 措辞调整。
- [`plugins/neighbors/mcp/neighbors-server.mjs`](../../../plugins/neighbors/mcp/neighbors-server.mjs)：
  - `read` handler → `query`：实现定界 / 过滤 / 排序 / 双模式分页 / 渲染。
  - `registerTool('read', …)` → `registerTool('query', …)`：inputSchema 扩展 + zod 校验（含 before/after 互斥的 refine）。
  - 复用 `getMessageStore().list`、`listInboxAliases`、`shortRef`、`assertAlias`、`broadcastLabel`、`currentTimeAnchor`、`timeLabel`。
- unanswered 单趟扫描：可在 deliver.mjs 旁新增只读 helper（如 `repliedRefsBy(alias)`），或在 handler 内联——倾向放 deliver.mjs（与 `hasReply` 同族、可单测）。

### build
改动 `common/lib/messages.mjs` 后：`node build/build.mjs` 重新生成两个 `*.bundle.mjs` 与 `plugins/neighbors/scripts/lib/` 镜像。提交时按 fine-grained staging：源与重生成的 bundle/镜像一并提交（无邻居未提交的 messages.mjs 源时才提 bundle）。

### 时序
1. re-verify 门控（`list`/`lock_list` 无人占目标文件）。
2. acquire `common/lib/messages.mjs` + `plugins/neighbors/mcp/neighbors-server.mjs` 锁。
3. TDD：先写 `query` 行为测试（红）→ 实现（绿）→ build → 全量绿。
4. 独立对抗复审（完成/报告前，无条件）。
5. 提交（conventional commits，分阶段）；释放锁；更新 ARCHITECTURE/相关索引文档。

## 10. 测试策略

按维度测**行为/结构**，**不**逐字钉模板文案（沿用 violet-finch 落地的 prose→behavior 纪律）：

- **渠道定界**：`broadcast` 只出广播；`inbox` 只出信箱；二者不混；`as` 切换看到不同信箱。
- **过滤**：`sender` 只剩该发件人；`unanswered` 命中「as 未回复的 expects_reply」、排除「as 已回复的」（构造 reply_to 命中/不命中两例）；`contains` 大小写不敏感子串。
- **分页**：游标 `before` 取更旧页、`after` 取更新页、锚点失效报错、`before`+`after` 互斥报错；`offset` 跳位；游标优先于 offset；`limit` 钳位；默认最近页。
- **排序正确性**：用独立 oracle 验「按 `_order` 升序」（构造 id 与 order 不一致的 Redis-like 场景，确认不按 id 直排）。
- **边界**：空结果、无信箱别名、非法 alias 协议层拒。
- **渲染结构**：`queryLine` 含 `#ref`/发件方/收件方/可选 `↩#replyRef`/可选 `⏳`；页脚在有更多时出现、无更多时不出现——断言**结构与变量接线**，非字节文案。
