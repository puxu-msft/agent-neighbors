# 文本模板化（messages.mjs）——可选待办

> **状态：可选 / 未决。** agent/用户面文本的"统一位置"`common/lib/messages.mjs` 已建成并接入了**真正有去重/防漂移价值**的串（见下"已完成"）。本文件列出**剩余仍 inline 的 agent 面文本**——把它们也搬进 `messages.mjs` 属 **option 2（穷尽目录）**：价值是"翻译/审计时一处看全"，**代价是局部性下降**（串与其逻辑分家）+ 热文件 byte 风险。多数是**单用语境变体、非跨文件重复**，故收益主要是目录化、非去重。**是否做、做多少，由用户/各域 owner 定。**

## 已完成（messages.mjs 已接入，均 byte 不变、owner review 过）
- `DELIVERY_REMINDER` / `PERSONA_REPLY_NOTE`（消除 deliver 批尾 vs persona 两处措辞漂移）— `deliver.mjs`、`on-session-start.mjs`（c353c49）
- `EXPECTS_REPLY_MARK`（⏳ 尾标，A4 中性措辞）— `deliver.mjs`
- `lockReacquireWarning(resource, from)`（锁 re-acquire 强约定，canonical 形）— `neighbors-server.mjs`（26ea86b）

## 立即可清的小尾巴
- **`currentTimeAnchor(now)` 已定义但未 wire**（`messages.mjs:18`）。`neighbors-server.mjs` 的 `list`/`read` 仍 inline `当前时间 ${nowStamp(now)}。`。**决定二选一**：① wire list/read 用它（byte 不变）；② 或删掉这个未用导出。当前是 dead export。

## 剩余 inline（option-2 穷尽范围，按域/owner 分组）

### A. 工具描述（静态串，翻译/审计价值最高、无 byte 测试钉死）
- `neighbors-server.mjs` registerTool 描述：`send` / `list` / `status` / `read` / `lock` / `lock_list`（注：`plugin-assets` 测试只查 handlers 键，不查描述文本）。
- `channel-server.mjs`：`reply` 描述 + `INSTRUCTIONS` 常量。
- **注**：`send` 与 `reply` 的"#编号→reply_to"提示是**不同 verbosity 的两版**（send 详、reply 简），非同款——目录化时存两常量，别强并。

### B. send-core 返回 / 报错（golden-puma reply 域 + 核心）
- 返回：`已发送广播（id=…）。` / `已发送给 X（id=…）。`
- reply-waits 引导**两版**（hook `:44` "结束本回合即可…"；agent fallback `:47` watcher-run 指令——**后者 snapshot 钉死,改需 byte-equivalent**）。
- 报错：`缺少 from…` / `缺少 to…` / `消息过长…` / `广播过于频繁…` / `to 不能是你自己…` / `目标邻居 "X" 不在线或不存在…`（多与本地校验强耦合，抽离伤可读性——**建议留 inline**）。

### C. neighbors-server handler 输出 / 锁文案（golden-puma lock 域 + 核心）
- `list`：`当前没有其他在线邻居。` / 注册表失效提示 / `- alias：text（time）` 行格式 / `当前时间 X。在线邻居：`。
- `status`：`已更新 X 的任务简述。`
- `read`：`没有消息。` / `当前时间 X。` / 每条 `[#xxx from→to · time ↩#xx] body` 行格式。
- 锁：`lockReleaseText` 的 `✅ 已释放 X。` / `X 当前无人持有…` / `未释放：X 由 Y 持有…`；lock-waits 引导 hook `:31`（"结束本回合即可——该区段释放或等待超时…"）+ agent `:33`（watcher-run `--lock-free`,**snapshot 钉死**）；`lock_list` 的 `当前没有活动的资源锁。` / `当前时间 X。活动资源锁：` / 行格式；`未知 op…` / `非法 resource…`。

### D. deliver formatMessages（scarlet-heron deliver 域）
- 批头 `📨 来自邻居的新消息（当前 X）：`、每条 `[#xxx from→(广播|你) · time ↩#xx mark] body` 行格式（**`formatMessages` 测试钉死部分子串**）。

### E. watcher-run 输出（agent 模式；scarlet-heron watch 域）
- lock-free "下一步"（更短、含 timeout/released 分支）、reply "下一步"（reply-arrived/responder-gone/timeout 三分支）、ambient re-arm 引导、未读/应答预览头。**多被 snapshot 钉死,改需 byte-equivalent。**

### F. on-post-tool-use 注入（golden-puma 域）
- lock-free resolved 注入（`🔓 你在等的区段锁有进展…` + 通用占位 re-acquire 串,与 `lockReacquireWarning` **字节不同的变体**）、reply-timeout 注入（`⏳ 你在等的应答已超时…`）。

### G. persona 注入其余（scarlet-heron session-start 域）
- `on-session-start.mjs` ctx 里除 `PERSONA_REPLY_NOTE` 外的工具清单描述（list/send/status/lock/read 各一句）+ `（会话启动时间 X；…）` 尾注。**整条 persona 文案,翻译时值得集中,但与生成逻辑耦合。**

### H. channel
- `channel-server.mjs`：`reply` 懒解析错误 `本会话别名尚未就绪，请稍后重试。`；pump 复用 `formatMessages`（已随 D）。

## 做的话——纪律（沿用本轮已验证的流程）
1. **逐域 + owner buy-in**：B/C/F 找 golden-puma，D/E/G 找 scarlet-heron，A/H 视归属；先要授权再动其热文件。
2. **byte-exact + 测试为 oracle**：每串原文逐字节搬（**全角引号/标点易错**，独立比对源码、别凭记忆）；改完 `npm run build` + 全量绿（snapshot/子串断言是 byte oracle）。
3. **语境变体存具名常量、别强并**（如两版 waits、两版 #编号提示、两版 re-acquire）。
4. **共享树纪律**：锁、细粒度 pathspec 提交、改完 diff 给 owner review。
5. **判断保留 inline**：与本地校验强耦合的一次性报错（B 的多数）抽离反伤可读性,建议留原处。

## 决策
- **option 1（推荐,默认）**：到此收口。`messages.mjs` 作活目录,新增**共享**串往里加;上面单用变体留 inline。
- **option 2**：要"所有 agent 面文本进一处便于整体翻译/审计"则按本清单逐域穷尽搬迁(纯目录化)。
