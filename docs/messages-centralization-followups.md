# 文本模板化（messages.mjs）——进度与后续计划

> **状态：进行中（option 2，用户决定做全 A–H）。** 把**所有 agent/用户面文本**集中进 `common/lib/messages.mjs`，作统一管理/审计/翻译目录。代价（局部性下降 + 热文件 byte 风险）已知并接受。逐域 owner 协调、byte-exact、测试为 oracle、语境变体存具名常量。
>
> **当前 main：`687d946`（451/451 全绿）。** scarlet-heron 已根治 find-session 时间炸弹 + build.mjs bundle 漂移（`absWorkingDir:ROOT`）——`npm run build` 现产 canonical bundle，改源后照常连 bundle 提交即可、不再有 cwd 漂移。

## 已完成（均 byte 不变、全量绿、owner review 过）
- 共享/约定串：`DELIVERY_REMINDER` / `PERSONA_REPLY_NOTE`（两语境变体，**措辞已经用户精炼**，现版本在 messages.mjs）、`EXPECTS_REPLY_MARK`（⏳，A4 中性）、`lockReacquireWarning(resource,from)`、`currentTimeAnchor(now)`（list/read/lock_list 已 wire）。commits c353c49 / 26ea86b / e724b18。
- **Group A**（`f38ce47`）：6 工具描述 `DESC_SEND/LIST/STATUS/READ/LOCK/LOCK_LIST` + `DESC_REPLY` + `CHANNEL_INSTRUCTIONS`。**新增 `tests/tool-descriptions.test.mjs`** 逐字钉死 7 条描述（描述原本零测试覆盖，现防漂移 + 作提取 oracle）。
- **Group B 核心**（`fa1c093`）：`sentBroadcast(id)` / `sentTo(to,id)`；reply 等待**两版分常量**：`REPLY_WAITS_HOOK`（hook）/ `replyWaitsAgent(id,resp)`（agent，含 `--reply-to` snapshot 子串）。
- **Group C 锁文案**（`7390d96`）：`lockHeld` / `lockNotHeld` / `LOCK_RETRY_HINT` / `LOCK_WAITS_HOOK` / `lockWaitsAgent(res)`（含 `--lock-free` snapshot 子串）/ `lockReleased` / `lockNotFound` / `lockNotYours`。

## 剩余（逐组，含 oracle 与坑）

### C2 — neighbors-server list/status/read/lock_list 输出（golden-puma 域）
- `list`：`当前没有其他在线邻居。`（mcp-server.test 钉死）、注册表失效提示串、`- ${alias}：${text??'（无任务简述）'}（${label}）` 行格式。
- `status`：`已更新 ${from} 的任务简述。`
- `read`：`没有消息。`、每条 `[#${shortRef(id)} ${from}→${广播|to}${· label}${↩#reply}] ${body}` 行格式。
- `lock_list`：`当前没有活动的资源锁。`、`- ${res} ← ${holder}（${state}；${note}）` 行格式。
- `lock` op 错误：`未知 op="${op}"：…`。
- **真·去重（非纯目录）**：`缺少 from：请填入本会话别名。` 在 `status` 与 `lockAcquireText` **重复**；`非法 resource：${e.message}` 在 acquire/release **重复**——单点化这两条有防漂移价值。
- **oracle**：list 空态 + lock_list 已部分钉死；status 返回 / read 没有消息 / 各行格式**未测**→ **像 group A 那样加 handler-output pin 测试**再提取。

### B2 — send-core 报错（golden-puma 域）
- `缺少 from：请填入你在 SessionStart 收到的本会话别名。` / `缺少 to：填 "broadcast" 或某邻居别名。` / `消息过长（${len}>${max} 字符）；…` / `广播过于频繁：请再等约 ${wait}s（已设 ${min}s…）；…` / `to 不能是你自己（from）——…` / `目标邻居 "${to}" 不在线或不存在；…`。
- **oracle**：多未钉死 → 带 pin（或经 mcp-server/ratelimit 测试触发路径断言）。强耦合校验，提取为具名常量 + 就近注释。

### D — deliver formatMessages（scarlet-heron 域）
- 批头 `📨 来自邻居的新消息（当前 ${nowStamp(now)}）：`、每条 `[#${shortRef(id)} ${from}→${广播|你}${· label}${↩#reply}${mark}] ${body}` 行格式。`formatMessages`/deliver.test 钉死部分子串。**注意 read 的行格式与此近似但不同（read 用真实 to、deliver 用"你"）——是两个变体，别强并。**

### E — watcher-run 输出（agent 模式；scarlet-heron 域）
- lock-free "下一步"（timeout/released 分支）、reply "下一步"（reply-arrived/responder-gone/timeout）、ambient re-arm 引导、未读/应答预览头。**多被 snapshot 钉死，byte 务必等价。**

### F — on-post-tool-use 注入（golden-puma 域）
- lock-free resolved 注入 `🔓 你在等的区段锁有进展：…⚠️ 被唤醒只表示"可以再试"…resource=..., from=你的别名…`。**坑：此串与 `lockReacquireWarning` 字节不同**（无"（lock-maybe-free）"、用通用占位而非插值）——golden-puma 几次说"复用 lockReacquireWarning"，但 byte 不同，**须存独立常量、勿强并**，否则改措辞破 byte。
- reply-timeout 注入 `⏳ 你在等的应答已超时，暂无回应——自行决定重问 / 继续 / 放弃。`（另一支，分开存）。

### G — persona 注入其余（scarlet-heron 域）
- `on-session-start.mjs` ctx 里除 `PERSONA_REPLY_NOTE` 外的工具清单各句（list/send/status/lock/read）+ `（会话启动时间 ${nowStamp}；…）` 尾注。与生成逻辑耦合，存具名常量。**注意 scarlet-heron 的 C-1 已动过此文件（删 beat 行、async writeSelf），改前重读。**

### H — channel
- `channel-server.mjs` 的 `本会话别名尚未就绪，请稍后重试。`。pump 复用 `formatMessages`（随 D）。

## 纪律（已验证、务必沿用）
1. **逐域 owner buy-in + diff review**：B/C/F → golden-puma（reply/lock 域）；D/E/G → scarlet-heron（deliver/watch/session-start 域）；A/H 视归属。先要授权再动其热文件，改完点对点发 diff 给 owner 审。
2. **byte-exact**：**先 Read 取当前原文逐字节搬**（全角引号「」/标点极易错——曾把直引号误当全角，靠独立比对源码才发现）。
3. **测试作 byte-oracle**：有 snapshot/子串断言的（lock-tools/request-reply/deliver/mcp-server）靠它；**无测试覆盖的串（描述、handler 输出、报错）先加 pin 测试**（见 `tests/tool-descriptions.test.mjs` 范式：build server → listTools/调 handler → 逐字 assert.equal），提取前跑验抄录、提取后跑验 byte。
4. **语境变体存具名常量、绝不揉**（reply/lock 各两版 waits、两版 #编号提示、re-acquire 的三个 byte-不同变体）。golden-puma 4 点验收：byte-unchanged / agent snapshot 子串（`--reply-to`/`--responder`/`--lock-free`）/ hook 文案 / A4（⏳ 不带"超时自决"）。
5. **共享树纪律**：`lock(op="acquire", resource=<file>)` 再编辑；**细粒度 `git commit -- <精确路径>`，绝不 `git add -A`**；不 sweep 邻居未提交改动；`npm run build` 后连 bundle/scripts/lib 镜像一起提交；改完释锁。
6. **流程**：每组 = 锁 → byte-exact 提取 → oracle(测试/新 pin) → `npm run build` → `npm test`（应 451/451+，唯一历史红 find-session 已根治）→ 细粒度提交 → 释锁 → diff 给 owner。一组一提交，别堆。

## 决策（已定）
用户选 **option 2**：所有 A–H 都做。逐组推进至全部 inline 串入 messages.mjs。
