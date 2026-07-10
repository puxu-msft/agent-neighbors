# 为 query 增加时间区间过滤(since / until)

## Context

`query` 工具当前只能按**条目**过滤(sender / contains / unanswered)和按 **#编号游标**翻页(before / after / offset)。用户需要**按时间**查询:看「某日以后」「某几天之间」的消息,用**标准时间(ISO 8601)**表达边界。

消息已存 `ts`(ISO 8601,`lib/send-core.mjs:40` 用 `new Date().toISOString()`),展示标签由 `lib/timefmt.mjs` 渲染为**本地时间**。新增两个互不互斥、可与现有所有过滤/游标 AND 叠加的参数 `since` / `until`。

**边界语义(已与用户确认:本地·含整日):**
- 裸日期 `2026-06-25` → `since` 取**本地当天 00:00:00.000**、`until` 取**本地当天 23:59:59.999**(下界含当天起、上界含当天末)。
- 带时间但无时区(`2026-06-25T14:00`)→ 按 JS 本地解释。
- 带 `Z` 或 `±HH:MM` 的完整时间戳 → 按其绝对语义。
- 比较两端**闭区间**:`sinceMs <= Date.parse(m.ts) <= untilMs`。
- 这样 `since=2026-06-24, until=2026-06-26` 恰好覆盖 24~26 三个**整天**,且与用户看到的本地标签一致。

## 共享树协调(动手前必做)

- `lib/messages_zh.mjs`、`scripts/gen_example_messages.mjs` 是邻居(ivory-finch)**未跟踪草稿**(`git status` 为 `??`)——**不碰**;它们是 legacy doc-gen,不被 server 加载。
- canonical 文案模块是 `lib/messages.mjs`(已跟踪、当前干净);`messages.mjs` 近期由 teal-ibis 提交过 → 动手前 `send` 预告将碰 `lib/messages.mjs` 的 `descQuery`/新错误文案,确认零重叠(带 `expects_reply: true`)。
- 提交一律 pathspec `git add -- <精确文件>`,落绿即按 conventional commits 提交。

## 附带需求:时间标签总是显示全日期(含年份)

当前 `lib/timefmt.mjs` 的 `fmt()` 仅在 `now` 处于 1 月/12 月(跨年边界)时带年份(`yearNeeded`),其余月份省略年份。用户要求**放开此自定义、一律显示全日期** `YYYY-MM-DD HH:MM:SS`。

- `fmt()` 去掉 `yearNeeded` 条件,固定前缀 `${d.getFullYear()}-`;删除 `yearNeeded` 函数。
- 这是全局展示变更,影响所有时间标签(query / deliver 行、list peers、status、nowStamp)——只改渲染、行为骨架不变。
- 仅 `tests/timefmt.test.mjs` 钉了该格式:`ABS` 正则改为强制全年份 `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$`;删除/重写「年份随 now 月份」用例为「总是带全年份(各月份一致)」。已 grep 确认无其他测试 pin 此渲染格式。

## 实现

### 0. 全日期渲染 — `lib/timefmt.mjs`(见上「附带需求」)

### 1. 纯解析 helper — `lib/timefmt.mjs`
新增零依赖、可独立单测的 `parseTimeBound(str, { end })`:
- `null`/空串 → 返回 `null`(表示「未给」)。
- 匹配 `^\d{4}-\d{2}-\d{2}$` 的裸日期 → 校验月 1-12、日 1-31,合法则 `new Date(y, mo-1, d, end?23:0, end?59:0, end?59:0, end?999:0).getTime()`(本地);非法 → `NaN`。
- 否则 `Date.parse(s)`(本地/绝对按串自身);非法 → `NaN`。
- 返回 `number | NaN | null`(`NaN`=非法、`null`=未给,handler 据此分流)。

### 2. 纯过滤 — `lib/querycore.mjs`
`selectMessages` opts 增加 `sinceMs = null, untilMs = null`(已解析的 epoch number,核保持纯数值便于独立 oracle 单测)。在 contains 过滤后追加:
```js
if (sinceMs != null) f = f.filter((m) => { const t = Date.parse(m.ts); return !Number.isNaN(t) && t >= sinceMs })
if (untilMs != null) f = f.filter((m) => { const t = Date.parse(m.ts); return !Number.isNaN(t) && t <= untilMs })
```
(无/非法 `ts` 的消息在启用时间过滤时被排除——合理。)游标锚点解析在过滤前、不受影响。

### 3. handler 边界 — `mcp/intercom-server.impl.mjs` `query()`
解构新增 `since = null, until = null`;在现有 `before && after` 冲突检查附近:
```js
let sinceMs = null, untilMs = null
if (since != null) { sinceMs = parseTimeBound(since, { end: false }); if (Number.isNaN(sinceMs)) throw new Error(queryTimeInvalid('since', since)) }
if (until != null) { untilMs = parseTimeBound(until, { end: true }); if (Number.isNaN(untilMs)) throw new Error(queryTimeInvalid('until', until)) }
if (sinceMs != null && untilMs != null && sinceMs > untilMs) throw new Error(queryTimeRange(since, until))
```
透传 `sinceMs, untilMs` 给 `selectMessages`。import 增补 `parseTimeBound`(timefmt)与两个新错误文案。

### 4. 工具 schema — `mcp/intercom-server.impl.mjs` 注册块(~442 行)
`inputSchema` 增 `since: z.string().optional().describe(dQuery.params.since)`、`until: z.string().optional().describe(dQuery.params.until)`。

### 5. 文案(双语) — `lib/messages.mjs`
- `descQuery().params` 增 `since` / `until` 两条(说明:标准时间 ISO 8601;裸日期按本地含整日;可与游标/sender/contains 叠加)。
- 新增 `queryTimeInvalid(field, value)`、`queryTimeRange(since, until)` 两个错误 prose(沿 `queryCursorConflict` 风格,`L({ zh, en: null })`)。

## 测试

- `tests/timefmt.test.mjs`(已存在):**(a)** 改 `ABS` 正则为强制全年份、重写「年份随 now 月份」为「总是带全年份」;**(b)** 为 `parseTimeBound` 加用例 — 裸日期下界/上界(本地 00:00 / 23:59:59.999)、带时区绝对、非法串→NaN、空/`null`→null、`2026-13-45`→NaN。
- `tests/querycore.test.mjs`:用独立 oracle(`ts` 与 `_order` 解耦)验 `sinceMs`/`untilMs` 闭区间过滤、与 sender/contains AND 叠加、无 ts 消息被排除。
- `tests/mcp-server.test.mjs`:集成验 `query(since/until)` 走通、`since>until` 与非法串各抛对应错误。

## 文档(收尾回写,CLAUDE.md 活文档纪律)

- `docs/ARCHITECTURE.md` 若列了 query 参数轴 → 增「时间轴 since/until」。
- 工具描述已随 `descQuery` 自动生效(MCP 工具 doc 即 descQuery),无需额外改 README 表则跳过;若 README 有 query 参数表则同步。

## 验证

1. `cd plugins/intercom && bun test`(全绿,见 storage 记忆:用 bun test 非 node --test)。
2. `node --check` 三个改动的 .mjs。
3. 完成前派独立对抗 subagent 复审(review-on-completion 纪律):重点核 (a) 本地 vs UTC 边界对不对、(b) 闭/开区间、(c) `since>until` 与非法串的报错路径、(d) 是否误碰 messages_zh 草稿。
4. 落绿 pathspec 提交。
