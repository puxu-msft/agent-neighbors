# 文本模板化（messages.mjs）——进度与后续计划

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
- **Group C2**（`ec78e24`，golden-puma 审）：neighbors-server list/status/read/lock_list/lock-op 输出与报错。`NO_NEIGHBORS`/`REGISTRY_STALE`/`ONLINE_NEIGHBORS_HEAD`/`listLine`、`MISSING_FROM_ALIAS`(与 lock acquire **真去重共用**)/`statusTooLong`/`statusUpdated`、`NO_MESSAGES`/`BROADCAST_LABEL`/`readLine`、`unknownLockOp`/`MISSING_FROM_SHORT`/`illegalResource`(acquire+release **共用**)、`NO_ACTIVE_LOCKS`/`ACTIVE_LOCKS_HEAD`/`lockListLine`。新增 `tests/server-outputs.test.mjs` 逐字钉死全静态输出 + 行格式静态骨架。
- **Group B2**（`9da5011`，golden-puma 审）：send-core 六条报错。`MISSING_FROM_SEND`(与 C2 `MISSING_FROM_ALIAS` **不同变体**，引导去 SessionStart 取别名)/`MISSING_TO_SEND`/`messageTooLong`/`broadcastTooFrequent`/`SEND_SELF_FORBIDDEN`/`targetOffline`。
- **Group D**（`ca77b80`，scarlet-heron 审）：deliver `formatMessages`。`deliverLine`(收件方"你"+`SELF_RECIPIENT_LABEL`+expects_reply mark——是 C2 `readLine` 的**变体**，分开未并)/`deliveryBatchHead`；复用 `BROADCAST_LABEL`/`EXPECTS_REPLY_MARK`。
- **Group E**（`f60af6d`，scarlet-heron 审）：watcher-run 输出。`lockFreeNextStep`(timeout/released)/`replyNextStep`(arrived/responder-gone/timeout)/`REPLY_PREVIEW_HEAD`/`unreadPreviewHead`/`WATCHER_ALREADY_LIVE`/`AMBIENT_REARM_INTRO`/`ambientRearmCmd`。NEIGHBORS_WATCH_FIRE 机器标记保留不动。新增 `tests/watcher-run-output.test.mjs`：spawn 钉 preexisting 分支 + 字面 unit-pin 钉 timeout 子串。
- **Group F**（`a08b733`，golden-puma 审）：on-post-tool-use 注入。`lockProgressLine`/`lockProgressInjection`(⚠️ 串**与 `lockReacquireWarning`/E `lockFreeNextStep` 字节不同**——通用占位 `resource=..., from=你的别名`、无"（lock-maybe-free）"，独立未并)/`REPLY_TIMEOUT_INJECTION`/`watcherNotArmedHint`(前缀【watcher 未武装】，与 E/G 各异)。
- **Group G**（`d6c8329`，scarlet-heron 审）：on-session-start persona。`personaIntro`/`PERSONA_LIST`/`personaSend`/`PERSONA_STATUS`/`PERSONA_LOCK`/`PERSONA_READ`/`personaStartAnchor`/`personaIdleArmHint`(前缀【idle 唤醒】)。守住 C-1 现状(async writeSelf 未动)。
- **Group H**（`b9110de`）：channel-server reply 报错 `CHANNEL_ALIAS_NOT_READY`。pump 复用 `formatMessages`(随 D)。`channel-server.test` 收紧 alias-not-ready 为 byte-exact includes 全句。

## 纪律（已验证、未来同类外提可复用）
1. **逐域 owner buy-in + diff review**：B/C/F → golden-puma（reply/lock 域）；D/E/G → scarlet-heron（deliver/watch/session-start 域）；A/H 视归属。改完点对点发 diff 给 owner 审。
2. **byte-exact**：先 Read 取当前原文逐字节搬（全角引号「」/标点/emoji/空格数极易错——独立比对源码）。
3. **测试作 byte-oracle**：有 snapshot/子串断言的靠它；**无测试覆盖的串先加 pin 测试**（范式 `tests/tool-descriptions.test.mjs`：build server → listTools/调 handler → 逐字 assert.equal；裸钩子脚本用 spawn/execFileSync 跑 preexisting 分支端到端钉死，timeout-only 子串对函数字面 unit-pin），提取前跑验抄录、提取后跑验 byte。
4. **语境变体存具名常量、绝不揉**（reply/lock 各两版 waits、re-acquire 三 byte-不同变体、MISSING_FROM 三变体、readLine/deliverLine、re-arm 三前缀）。
5. **共享树纪律**：`lock(op="acquire", resource=<file>)` 再编辑；**细粒度 `git commit -- <精确路径>`，绝不 `git add -A`**；不 sweep 邻居未提交改动；`npm run build` 后连 bundle/scripts-lib 镜像一起提交；改完释锁。裸钩子脚本(watcher-run/on-post/on-session-start)新增的 message 函数经 tree-shake 不进 MCP bundle——bundle 未变属预期。
6. **流程**：每组 = 锁 → byte-exact 提取 → oracle(测试/新 pin) → `npm run build` → `npm test`（482/482）→ 细粒度提交 → 释锁 → diff 给 owner。一组一提交。**完成前末轮独立对抗复审**（逐字节 hexdump、证伪 pin、tree-shake 实证）。

## 决策（已定）
用户选 **option 2**：所有 A–H 都做。**已全部完成。**
