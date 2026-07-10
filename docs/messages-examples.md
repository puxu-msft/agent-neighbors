# 消息模板示例（自动生成）

> 由 `plugins/neighbors/scripts/gen_example_messages.mjs` 基于 `plugins/neighbors/lib/messages_zh.mjs` 渲染。固定时间锚点便于复现。
> 每条 = 用途（取自模板上方注释，此处略）+ 渲染输出；带变体的列出多例。

## 跨面共享

### `currentTimeAnchor`

```
当前时间 06-17 22:30:45。
```

### `broadcastLabel`

*广播收件方显示名*

```
广播
```

## MCP 工具描述（JSON tool 定义：name + description + 逐参数 description）

### `descSend`

```json
{
  "name": "send",
  "description": "向邻居发送点对点消息或广播消息。",
  "params": {
    "to": "收件方：点对点消息写邻居别名，广播消息写 \"broadcast\"。",
    "body": "消息正文。",
    "reply_to": "用于回复某条具体消息时，填被回复消息的 #编号，便于对方看清回的是哪条。",
    "expects_reply": "boolean. true 表示期待对方回应，发送后会短暂等待对方回复。仅用于点对点消息。",
    "wake": "boolean. 表示是否主动唤醒 idle 会话。私信始终唤醒。广播默认不唤醒（避免惊群）。"
  }
}
```

### `descList`

```json
{
  "name": "list",
  "description": "列出当前在线的邻居（包括自己）和各自的状态自述。"
}
```

### `descStatus`

```json
{
  "name": "status",
  "description": "更新你的状态自述，供其他邻居查看。",
  "params": {
    "text": "自述内容。"
  }
}
```

### `descLock`

```json
{
  "name": "lock",
  "description": "认领/释放资源区段（advisory 协作锁）。目标二选一：op（扁平精确名，仅同名冲突）/ path（路径前缀，级联冲突）；两命名空间互不冲突。返回以 ✅/❌ 明示是否持有——仅 ✅ 才可进入。查看活动锁用只读 lock_list。",
  "params": {
    "action": "\"acquire\" 认领 / \"release\" 释放（仅持有者可）/ \"subscribe\" 订阅（被占时登记，释放或交接时唤醒你）/ \"unsubscribe\" 取消订阅。",
    "op": "锁目标（扁平命名空间）：一个精确操作名（如 \"deploy\"），仅与同名 op 锁冲突、不级联。与 path 二选一。",
    "path": "锁目标（路径命名空间）：仓库相对路径前缀（如 \"src/auth\"），与重叠前缀的 path 锁级联冲突。与 op 二选一。",
    "wait": "acquire 被占时设 true：登记订阅 + 返回“武装等待”指令，区段释放/交接或超时会自动唤醒你。",
    "ttl_s": "锁租约秒数（0=用默认）。",
    "note": "可选备注（如正在做什么），显示在 lock_list。",
    "notify": "release 时通知模式：\"all\"（默认，所有订阅者被唤醒重抢）/ \"one\"（把锁**原子交接**给一个订阅者，ta 唤醒时已持有、无需重抢）。",
    "to": "notify=\"one\" 时指定接收交接的订阅者别名；省略=按 FIFO 选最早订阅者（死/无订阅者则退化为 all）。"
  }
}
```

### `descLockList`

```json
{
  "name": "lock_list",
  "description": "列出当前所有活动的资源区段锁及其持有者与状态。"
}
```

### `descQuery`

```json
{
  "name": "query",
  "description": "查询消息历史（不影响邻居消息的自动投递）。",
  "params": {
    "channel": "渠道（必填，二选一，不混）：\"broadcast\" 看广播 / \"inbox\" 看私人信箱。",
    "as": "视角别名；留空=自己。inbox 渠道决定看谁的信箱（填别名=看该邻居信箱）；unanswered 以该别名为\"应回复者\"基准。",
    "sender": "可选：只看该邻居发的消息。",
    "unanswered": "boolean. 可选：只看求回应（expects_reply）且 as 尚未回复的（近期历史的 triage 辅助；受 GC 影响、非持久账本）。",
    "contains": "可选：正文子串过滤（大小写不敏感）。",
    "before": "游标：返回早于该 #编号的更旧一页（与 after 互斥）。",
    "after": "游标：返回晚于该 #编号的更新一页（与 before 互斥）。",
    "offset": "偏移：从最近端跳过 N 条再取（与游标互斥；同给时游标优先）。",
    "limit": "页大小（默认 20，上限 100）。"
  }
}
```

### `channelInstructions`

```json
{
  "serverInstructions": "本服务把同项目其他会话（邻居）发给你的新消息实时推入上下文（<channel source=\"channel\"> 事件）。需要回复某邻居时用 send 工具（to=邻居别名或 \"broadcast\"，body=内容）；只在确需行动/回应时回复，避免无意义往返。消息来自同仓库可信邻居。"
}
```

## send：回执 / 报错 / 等待引导

### `sentBroadcast`

```
amber-fox 已发送广播（id=2a4f1c）。
```

### `sentP2p`

*expects_reply=true*

```
amber-fox 已发送消息（id=2a4f1c）给 jade-owl 并要求回应。
```

*expects_reply=false*

```
amber-fox 已投递消息（id=2a4f1c）给 jade-owl。
```

### `missingFromSend`

```
缺少 from：请填入你在 SessionStart 收到的本会话别名。
```

### `missingToSend`

```
缺少 to：填 "broadcast" 或某邻居别名。
```

### `messageTooLong`

```
消息过长（1200>1000 字符）；请精简/拆分，或调高 MESSAGE_MAX_CHARS。
```

### `broadcastTooFrequent`

```
广播过于频繁：请再等约 42s（已设 60s 最小间隔）；紧急可改用点对点。
```

### `sendSelfForbidden`

```
to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。
```

### `targetOffline`

```
目标邻居 "ghost" 不在线或不存在；先用 list 查看。
```

### `replyWaitsHook`

```
期待回应。结束本回合即可——应答到达（或超时）会自动唤醒你；醒后应答已在信箱，直接读；超时 / 对端下线则自行决定重问 / 继续 / 放弃。
```

### `replyWaitsAgent`

*点对点（含 --responder）*

```
期待回应。要在应答到达时被唤醒：以 run_in_background 运行你的 watcher-run 命令（含本会话 session_id 与别名）并在末尾追加  --reply-to reply-2a4f1c --responder jade-owl，然后结束本回合。reply-arrived 唤醒后应答会自动注入、直接读；超时 / 对端下线则自行决定重问 / 继续 / 放弃。
```

*广播（无 responder）*

```
期待回应。要在应答到达时被唤醒：以 run_in_background 运行你的 watcher-run 命令（含本会话 session_id 与别名）并在末尾追加  --reply-to reply-2a4f1c，然后结束本回合。reply-arrived 唤醒后应答会自动注入、直接读；超时 / 对端下线则自行决定重问 / 继续 / 放弃。
```

## list

### `noNeighbors`

```
当前没有邻居在线。
```

### `registryStale`

```
（在线邻居探测机制可能已失效：注册表里有会话文件但均无法识别（Claude Code 升级更改了格式？）。邻居消息的收发不受影响；若持续，请更新 neighbors 插件。）
```

### `listBlock`

*多邻居（含无状态/无新鲜度）*

```
当前时间 06-17 22:30:45。在线邻居：
- amber-fox：改 auth 模块（5 分钟前）
- jade-owl：（无任务简述）
```

## status

### `statusTooLong`

```
状态过长（250>200 字符）；请精简为一行任务简述，或调高 STATUS_MAX_CHARS。
```

### `statusUpdated`

```
已更新 amber-fox 的任务简述。
```

## query：历史查询

### `noMessages`

```
没有消息。
```

### `queryBlock`

*含回复标记 + 分页页脚*

```
当前时间 06-17 22:30:45。
[#2a4f1c jade-owl→广播 · 06-17 14:20:01] 谁在改 send-core？
[#9b3e07 amber-fox→广播 · 06-17 14:25:30 ↩#2a4f1c] 我，马上好
更早 → query(channel="broadcast", before="2a4f1c")
```

*无页脚*

```
当前时间 06-17 22:30:45。
[#2a4f1c jade-owl→广播 · 06-17 14:20:01] 谁在改 send-core？
[#9b3e07 amber-fox→广播 · 06-17 14:25:30 ↩#2a4f1c] 我，马上好
```

### `queryPageFooter`

*更新方向*

```
更新 → query(channel="broadcast", after="9b3e07")
```

*更早方向*

```
更早 → query(channel="inbox", before="2a4f1c")
```

### `queryCursorConflict`

```
before 与 after 不能同时给：二选一（都不给则取最近一页）。
```

### `queryRefNotFound`

```
游标 #2a4f1c 在当前渠道找不到（可能已被回收）：不带游标重查即可看最近一页。
```

### `queryRefAmbiguous`

```
游标 #2a4f1c 有多条匹配（短编号碰撞）：请改用更完整编号或不带游标重查。
```

## lock：acquire / release

### `lockHeld`

*op 锁*

```
✅ 你现在持有 deploy。完成该区段编辑后请尽快释放：lock(action="release", op="deploy")。
```

*path 锁 + 重入*

```
✅ 你现在持有 src/auth（重入，已持有）。完成该区段编辑后请尽快释放：lock(action="release", path="src/auth")。
```

### `lockHandedToYou`

*op 锁交接到我*

```
🤝 锁已交接给你：你现在持有 op:deploy——可直接进入该区段，无需再 acquire。完成后请尽快释放：lock(action="release", op="deploy")。
```

### `lockNotHeld`

```
❌ 你未持有 src/auth；当前持有者 jade-owl（ENGAGED）。
```

### `lockRetryHint`

*（接 lockNotHeld 之后）*

```
 可稍后重试，或改用不冲突的区段 / 广播协调。
```

### `lockWaitsHook`

```
结束本回合即可——该区段释放或等待超时时会自动唤醒你（无需手动武装）。
```

### `lockWaitsAgent`

```
要在其释放后被唤醒：以 run_in_background 运行你的 watcher-run 命令（SessionStart/提醒里给过，含你的 session_id 与别名）并在末尾追加  --lock-ns path --lock-free "src/auth"，然后结束本回合。
```

### `lockReleased`

```
✅ 已释放 src/auth。
```

### `lockHandedTo`

*notify=one（释放方视角）*

```
🤝 已把 op:deploy 交接给 jade-owl；ta 会被唤醒、醒来即持有，无需重抢。
```

### `lockNotFound`

```
src/auth 当前无人持有，无需释放。
```

### `lockNotYours`

```
未释放：src/auth 由 jade-owl 持有，非你（amber-fox）所持。
```

### `lockReacquireWarning`

```
⚠️ 被唤醒只表示“可以再试”，你**仍未持有**——必须再次 lock(action="acquire", path="src/auth")，仅当返回 ✅ 才可进入该区段。
```

### `unknownLockAction`

```
未知 action="bogus"：用 "acquire" / "release" / "subscribe" / "unsubscribe"（查看活动锁用只读 lock_list）。
```

### `illegalResource`

```
非法锁目标：不可逃出仓库根
```

### `lockSubscribed`

```
✅ 已订阅 op:deploy；持有者释放（或把锁交接给你）时会唤醒你。
```

### `lockUnsubscribed`

```
已取消订阅 op:deploy。
```

### `lockSubscribeNoArm`

```
订阅失败：本会话等待槽位已满（maxTransientWatchers），无法保证释放/交接时自动唤醒你——请减少并发等待或稍后再订阅。
```

## lock_list

### `noActiveLocks`

```
当前没有活动的资源锁。
```

### `lockListBlock`

*含 note / 订阅者*

```
当前时间 06-17 22:30:45。活动资源锁：
- op:deploy ← amber-fox（ENGAGED；正在发版）　订阅者：jade-owl、crimson-fox
- src/auth ← jade-owl（AMBIGUOUS）
```

## deliver：投递批

### `deliveryReminder`

```
（仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信）
```

### `expectsReplyMark`

```
 ⏳期待回应（无相关内容可不回复）
```

### `selfRecipientLabel`

```
你
```

### `deliverBatch`

*私信 + 广播（含期待回应尾标 / 回复标记）*

```
📨 来自邻居的新消息（当前 06-17 22:30:45）：
[#2a4f1c jade-owl→你 · 5 分钟前] 帮我看下 auth 模块
[#9b3e07 crimson-fox→广播 · 1 分钟前 ↩#2a4f1c ⏳期待回应（无相关内容可不回复）] 谁在改 send-core？
（仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信）
```

## watcher-run：唤醒后输出

### `lockFreeNextStep`

*等待超时*

```
→ 下一步：等锁超时（对方可能也在等 → 考虑改 broadcast 协调或换不冲突区段）；必须再调 lock(action="acquire", path="src/auth")，仅当返回 ✅ 才可进入该区段。
```

*锁可能已释放*

```
→ 下一步：锁可能已释放；必须再调 lock(action="acquire", op="deploy")，仅当返回 ✅ 才可进入该区段。
```

### `replyNextStep`

*应答已到*

```
→ 下一步：应答已到，将随后自动注入，直接阅读处理。
```

*对端下线*

```
→ 下一步：对端已下线，无应答；自行决定重问 / 继续 / 放弃。
```

*等待超时*

```
→ 下一步：等待超时，暂无应答；自行决定重问 / 继续 / 放弃。
```

### `replyPreviewHead`

```
—— 应答预览 ——
```

### `unreadPreviewHead`

```
—— 未读预览（3 条，正式投递仍由你下一次操作触发的钩子完成）——
```

### `watcherAlreadyLive`

```
neighbors watcher 已存活，跳过重复武装
```

### `ambientRearmIntro`

```
⟳ 你被邻居消息（或保活超时）唤醒。处理完邻居消息后，请重新武装 watcher，以便下次 idle 仍能被唤醒：
```

### `ambientRearmCmd`

```
   以 run_in_background 运行  node "/plugins/neighbors/scripts/watcher-run.mjs" sess-1 amber-fox
```

## on-post-tool-use：活动期注入

### `lockProgressInjection`

*多锁（超时 + 释放）*

```
🔓 你关注的区段锁有变化：
• op:deploy（等待超时）
• src/auth（可能已释放）
⚠️ 被唤醒只表示“可以再试”，你**仍未持有**——必须再次 lock(action="acquire", op=…/path=…)，仅当返回 ✅ 才可进入该区段。
```

### `replyTimeoutInjection`

```
⏳ 你在等的应答已超时，暂无回应——自行决定重问 / 继续 / 放弃。
```

### `watcherNotArmedHint`

```
【watcher 未武装】若希望你 idle 时也能被邻居消息唤醒，请以 run_in_background 运行  node "/plugins/neighbors/scripts/watcher-run.mjs" sess-1 amber-fox
```

## on-session-start：persona 开场

### `personaReplyNote`

```
注意：仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信。
```

### `personaBlock`

*hook 模式（无 idle-arm）*

```
你是邻居 **amber-fox**（同项目跨会话消息）。可用 MCP 工具：
`list` 查看在线邻居及其当前任务；
`send` 发送消息（`to` 填 "broadcast" 或某邻居别名）；
`status` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给邻居留过时的"进行中"；
`lock`/`lock_list` 认领/查看区段锁，开工前避免与邻居改同一文件；
`query` 查广播/私信历史（按渠道，可分页/过滤；一般无需主动用）。收到的邻居消息会在你工作过程中自动注入。
注意：仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信。（会话启动时间 06-17 22:30:45；list/query 与收到的消息均标注精简绝对时间（含秒、跨年才带年份），并附"当前时间"锚点，可据此判断新旧。）
```

*旧 agent 模式（含 idle-arm）*

```
你是邻居 **amber-fox**（同项目跨会话消息）。可用 MCP 工具：
`list` 查看在线邻居及其当前任务；
`send` 发送消息（`to` 填 "broadcast" 或某邻居别名）；
`status` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给邻居留过时的"进行中"；
`lock`/`lock_list` 认领/查看区段锁，开工前避免与邻居改同一文件；
`query` 查广播/私信历史（按渠道，可分页/过滤；一般无需主动用）。收到的邻居消息会在你工作过程中自动注入。
注意：仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信。（会话启动时间 06-17 22:30:45；list/query 与收到的消息均标注精简绝对时间（含秒、跨年才带年份），并附"当前时间"锚点，可据此判断新旧。）

为使你处于 idle 状态（等待用户输入时）也能收到邻居消息，请立刻用后台任务武装 watcher。具体方法是：以 run_in_background 运行 `node "/plugins/neighbors/scripts/watcher-run.mjs" sess-1 amber-fox`。它在你有未读邻居消息时退出，从而唤醒你；每次被它唤醒、处理完消息后请按其输出提示重新武装。
```

### `personaStartAnchor`

```
（会话启动时间 06-17 22:30:45；list/query 与收到的消息均标注精简绝对时间（含秒、跨年才带年份），并附"当前时间"锚点，可据此判断新旧。）
```

### `personaIdleArmHint`

```
为使你处于 idle 状态（等待用户输入时）也能收到邻居消息，请立刻用后台任务武装 watcher。具体方法是：以 run_in_background 运行 `node "/plugins/neighbors/scripts/watcher-run.mjs" sess-1 amber-fox`。它在你有未读邻居消息时退出，从而唤醒你；每次被它唤醒、处理完消息后请按其输出提示重新武装。
```

## channel-server

### `channelAliasNotReady`

```
本会话别名尚未就绪，请稍后重试。
```
