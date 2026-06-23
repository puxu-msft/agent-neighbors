# 文本模板化（messages.mjs）——进度与后续计划

> ⚠️ **已归档（时点快照，仅供溯源）**：本文是 messages 集中化努力的历史进度记录，含**已被取代的命名与路径**（如 `common/lib/messages.mjs` 现为 `plugins/intercom/lib/messages.mjs`、`neighbors_*` 工具名、`DESC_LOCK_LIST`——lock_list 工具已并入 `list`）。**当前实现以 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) 为准**；当前文案目录的真值是 `messages.mjs` 本身。

> **状态：✅ 全部完成（option 2，A–H 全做）。** 所有 agent/用户面 inline 文本已单点化进 `common/lib/messages.mjs`，作统一管理/审计/翻译目录。逐域 owner 协调、byte-exact、测试为 oracle、语境变体存具名常量——全程守住。
>
> **完成 commit 链：`ec78e24`(C2) → `9da5011`(B2) → `ca77b80`(D) → `f60af6d`(E) → `a08b733`(F) → `d6c8329`(G) → `b9110de`(H)。** 全量 482/482 绿。每组逐域 owner review（B/C/F→golden-puma；D/E/G→scarlet-heron；H→reply 域）+ 末轮独立对抗复审（逐字节 hexdump 比对、证伪 pin、tree-shake 实证）零 CRITICAL/HIGH/MEDIUM。
>
> 留作历史记录：下方"已完成"列各组落点与坑，"纪律"是验证有效的流程范式（未来若再有同类外提可复用）。

## 已完成（均 byte 不变、全量绿、owner review + 末轮对抗复审过）
- 共享/约定串：`DELIVERY_REMINDER` / `PERSONA_REPLY_NOTE`（两语境变体，措辞已用户精炼）、`EXPECTS_REPLY_MARK`（⏳，A4 中性）、`lockReacquireWarning(resource,from)`、`currentTimeAnchor(now)`。commits c353c49 / 26ea86b / e724b18。
- **Group A**（`f38ce47`）：6 工具描述 `DESC_SEND/LIST/STATUS/READ/LOCK/LOCK_LIST` + `DESC_REPLY` + `CHANNEL_INSTRUCTIONS`。新增 `tests/tool-descriptions.test.mjs` 逐字钉死 7 条描述。
- **Group B 核心**（`fa1c093`）：`sentBroadcast(id)` / `sentTo(to,id)`；reply 等待两版分常量 `REPLY_WAITS_HOOK` / `replyWaitsAgent(id,resp)`。
- **Group C 锁文案**（`7390d96`）：`lockHeld` / `lockNotHeld` / `LOCK_RETRY_HINT` / `LOCK_WAITS_HOOK` / `lockWaitsAgent(res)` / `lockReleased` / `lockNotFound` / `lockNotYours`。
- **Group C2**（`ec78e24`，golden-puma 审）：intercom-server list/status/read/lock_list/lock-op 输出与报错。`NO_NEIGHBORS`/`REGISTRY_STALE`/`ONLINE_INTERCOM_HEAD`/`listLine`、`MISSING_FROM_ALIAS`(与 lock acquire **真去重共用**)/`statusTooLong`/`statusUpdated`、`NO_MESSAGES`/`BROADCAST_LABEL`/`readLine`、`unknownLockOp`/`MISSING_FROM_SHORT`/`illegalResource`(acquire+release **共用**)、`NO_ACTIVE_LOCKS`/`ACTIVE_LOCKS_HEAD`/`lockListLine`。新增 `tests/server-outputs.test.mjs` 逐字钉死全静态输出 + 行格式静态骨架。
- **Group B2**（`9da5011`，golden-puma 审）：send-core 六条报错。`MISSING_FROM_SEND`(与 C2 `MISSING_FROM_ALIAS` **不同变体**，引导去 SessionStart 取别名)/`MISSING_TO_SEND`/`messageTooLong`/`broadcastTooFrequent`/`SEND_SELF_FORBIDDEN`/`targetOffline`。
- **Group D**（`ca77b80`，scarlet-heron 审）：deliver `formatMessages`。`deliverLine`(收件方"你"+`SELF_RECIPIENT_LABEL`+expects_reply mark——是 C2 `readLine` 的**变体**，分开未并)/`deliveryBatchHead`；复用 `BROADCAST_LABEL`/`EXPECTS_REPLY_MARK`。
- **Group E**（`f60af6d`，scarlet-heron 审）：watcher-run 输出。`lockFreeNextStep`(timeout/released)/`replyNextStep`(arrived/responder-gone/timeout)/`REPLY_PREVIEW_HEAD`/`unreadPreviewHead`/`WATCHER_ALREADY_LIVE`/`AMBIENT_REARM_INTRO`/`ambientRearmCmd`。INTERCOM_WATCH_FIRE 机器标记保留不动。新增 `tests/watcher-run-output.test.mjs`：spawn 钉 preexisting 分支 + 字面 unit-pin 钉 timeout 子串。
- **Group F**（`a08b733`，golden-puma 审）：on-post-tool-use 注入。`lockProgressLine`/`lockProgressInjection`(⚠️ 串**与 `lockReacquireWarning`/E `lockFreeNextStep` 字节不同**——通用占位 `resource=..., from=你的别名`、无"（lock-maybe-free）"，独立未并)/`REPLY_TIMEOUT_INJECTION`/`watcherNotArmedHint`(前缀【watcher 未武装】，与 E/G 各异)。
- **Group G**（`d6c8329`，scarlet-heron 审）：on-session-start persona。`personaIntro`/`PERSONA_LIST`/`personaSend`/`PERSONA_STATUS`/`PERSONA_LOCK`/`PERSONA_READ`/`personaStartAnchor`/`personaIdleArmHint`(前缀【idle 唤醒】)。守住 C-1 现状(async writeSelf 未动)。
- **Group H**（`b9110de`）：channel-server reply 报错 `CHANNEL_ALIAS_NOT_READY`。pump 复用 `formatMessages`(随 D)。`channel-server.test` 收紧 alias-not-ready 为 byte-exact includes 全句。

## 纪律（已验证、未来同类外提可复用）
1. **逐域 owner buy-in + diff review**：B/C/F → golden-puma（reply/lock 域）；D/E/G → scarlet-heron（deliver/watch/session-start 域）；A/H 视归属。改完点对点发 diff 给 owner 审。
2. **byte-exact**：先 Read 取当前原文逐字节搬（全角引号「」/标点/emoji/空格数极易错——独立比对源码）。
3. **测试作 byte-oracle**：有 snapshot/子串断言的靠它；**无测试覆盖的串先加 pin 测试**（范式 `tests/tool-descriptions.test.mjs`：build server → listTools/调 handler → 逐字 assert.equal；裸钩子脚本用 spawn/execFileSync 跑 preexisting 分支端到端钉死，timeout-only 子串对函数字面 unit-pin），提取前跑验抄录、提取后跑验 byte。
4. **语境变体存具名常量、绝不揉**（reply/lock 各两版 waits、re-acquire 三 byte-不同变体、MISSING_FROM 三变体、readLine/deliverLine、re-arm 三前缀）。
5. **共享树纪律**：`lock(op="acquire", resource=<file>)` 再编辑；**细粒度 `git commit -- <精确路径>`，绝不 `git add -A`**；不 sweep 同伴未提交改动；`npm run build` 后连 bundle/scripts-lib 镜像一起提交；改完释锁。裸钩子脚本(watcher-run/on-post/on-session-start)新增的 message 函数经 tree-shake 不进 MCP bundle——bundle 未变属预期。
6. **流程**：每组 = 锁 → byte-exact 提取 → oracle(测试/新 pin) → `npm run build` → `npm test`（482/482）→ 细粒度提交 → 释锁 → diff 给 owner。一组一提交。**完成前末轮独立对抗复审**（逐字节 hexdump、证伪 pin、tree-shake 实证）。

## 决策（已定）
用户选 **option 2**：所有 A–H 都做。**已全部完成。**

---

## 双语 + 模板化增强阶段（2026-06-17，indigo-bear）

> **状态：阶段0 完成（结构 + 全量 zh + en 回退）。** 全量 502/502 绿。en 内容分批补属阶段1+（见下）。
> spec：[`docs/superpowers/specs/2026-06-17-messages-template-engine-design.md`](specs/2026-06-17-messages-template-engine-design.md)；
> plan：[`docs/superpowers/plans/2026-06-17-messages-bilingual-template-engine.md`](plans/2026-06-17-messages-bilingual-template-engine.md)。

在 A–H 集中化（具名目录、语境变体不揉）之上，按用户四项增强重构：

- **双语（zh/en）**：每条文本一个 `{ zh, en }` 对；`config.lang()`（`CLAUDE_PLUGIN_OPTION_LANG`，zh 默认/en opt-in，仅两种）全局选语言。解析器 `L({zh,en})` 取当前语言、缺 en(null) 回退 zh。**阶段0 全部 `en: null`** → 行为等同纯 zh，零 zh 字节变化（功能性测试 + 重构期 throwaway diff 守）。
- **增强1 全函数化**：散在 handler 的装配上移为 messages.mjs 函数；纯静态导出转**访问器函数**（`DESC_SEND`→`descSend()`、`NO_NEIGHBORS`→`noNeighbors()` 等，双语下不能再作裸 const 直接读）——连静态消费者调用点都改 `X`→`X()`。
- **增强2 解构参数**：≥2 参函数转单一解构对象（`sentP2p({from,to,id,expects_reply})`、`lockHeld({resource,from,reentrant})`、`lockFreeNextStep({why,resource,alias})` 等）；单参保持位置。
- **增强3 模板引擎**：vendored **Eta 4.6.0**（`common/lib/vendor/eta.mjs`，零依赖纯 ESM、MIT、随镜像+bundle 管线）。多片+循环装配（`listBlock`/`readBlock`/`lockListBlock`/`deliverBatch`/`lockProgressInjection`）用 Eta 模板（`compilePair` 每语言编译一次缓存、缺 en 复用 zh 已编译函数绝不 `compile(undefined)`；`autoEscape:false`+`autoTrim:false` 保 byte-exact）；persona 纯拼接无循环 → JS 模板装配函数（`personaBlock`）。

**落点**：`common/lib/{config,messages,send-core,deliver}.mjs`、`common/lib/vendor/`、两 server、三裸钩子；build 重生镜像（41 文件）+ 两 bundle。

**纪律沿用 A–H**：逐文件 lock → byte-exact → 细粒度提交 → 释锁 → owner diff → 末轮独立对抗复审。**测试改为功能性**（用户定：绝不对模板文本做全量不变性常驻测试；A–H 遗留测试本就是功能性 `assert.match`，仅机械改调用签名）。新增 `tests/messages-bilingual.test.mjs`（lang/L/compilePair/双语功能/装配 byte-exact/en 回退/镜像 Eta 冒烟）。

**关键坑（实施中遇到）**：Eta 默认 `autoTrim` 会吞块标签周围换行 → 装配 byte 漂移；必须 `autoTrim:false` + 显式 `<% if(i){ %>\n<% } %>` 分隔符。TDD 首个 eta 冒烟即捕获。

**护栏（语境变体不揉）完好**：re-acquire 警告三变体、`deliveryReminder` vs `personaReplyNote`、`deliverLine` vs `readLine`、re-arm 三前缀（`ambientRearmCmd`/`watcherNotArmedHint`/`personaIdleArmHint`）、MISSING_FROM 谱系——各保独立单元与注释。

### 阶段1+（后续，未做）
按域分批补 en 模板文本（`{zh, en}` 的 en 侧 / Eta 模板 `.en`），**以「整装配」为分批粒度**（避免一条投递批内 zh/en 混排），每批过对应 owner 审，逐步消除 zh 回退。

