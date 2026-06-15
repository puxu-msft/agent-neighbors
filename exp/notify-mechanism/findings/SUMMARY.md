# Claude Code 通知/唤醒机制 — 源码级剖析

> 对象:`~/.vscode-server/extensions/anthropic.claude-code-2.1.175-linux-x64/resources/native-binary/claude`
> 类型:**Bun 编译单文件 ELF**(249MB,未 strip),JS 以**明文**嵌在 `.bun` 段 → 可 grep。
> 方法:`exp/notify-mechanism/scripts/ctx.sh <字面串> <窗口>` 按字节偏移抽取代码上下文。
> 证据偏移见各 `findings/0x-*.txt`。

## 1. 统一注入模型(高置信,直接读到源码)

所有"你工作时被注入的消息"——后台任务通知、coordinator、peer、channel、teammate_mailbox、
忙时人类键入、loop 自续——**走同一条管道**:

- 载体:`queued_command`(一种 attachment),带 `mode`/`commandMode` 与 `origin`。
- 队列:`queuedCommands`(主输入处理器里的 `L`/`R`)。
- 渲染:`tN$(text, origin)` 按 `origin.kind` 套前缀(见 `findings/02`,offset 241700777):
  - `task-notification` → `[SYSTEM NOTIFICATION - NOT USER INPUT] / automated background-task event ...`
  - `coordinator` → `The coordinator sent a message while you were working: ... carries no user authority`
  - `channel` → `ln4(...)`
  - `peer` → `xN$(...)`
  - `human`/`auto-continuation`/undefined → `The user sent a new message while you were working: ...`
- 落地:`role:"user"` 的回合,非 human 来源标 `promptSource:"system"` / `isMeta`。
- 处理:`query_process_user_input`(offset 245159548)遍历队列,
  `c = g.origin ?? (g.mode==="task-notification" ? {kind:"task-notification"} : void 0)`,经 `El8(...)` 入回合。

**结论:`task-notification` 不特殊,只是队列里的一个 `kind`。** "唤醒"= 某事件**向 `queuedCommands` 入队**一条
`commandMode:"task-notification"` 的 queued_command,主循环 drain 之。

## 2. origin 来源种类的权威 schema(zod `ad6`,offset 237738672)

```
discriminatedUnion("kind", [
  {kind:"human"},
  {kind:"channel", server},
  {kind:"peer", from, name?, inbound_origin?},   // @internal Server-asserted ingest path...
  {kind:"task-notification"},
  {kind:"coordinator"},
  {kind:"auto-continuation"},
])
```
- `inbound_origin`:"@internal **Server-asserted** ingest path... **Not settable by clients.**"
- `client_platform`:"Injected **server-side by CCR ingress** from the request header."
- `shouldQuery:false` → 仅追加 transcript **不触发回合**(即不唤醒);true → 触发回合(唤醒)。

**结论:peer/coordinator/channel 是服务端(CCR/远程)注入,客户端不可伪造(反伪造安全设计)。
本地插件/hook 无法产生这些 kind。**

## 3. 传输面(census,`findings/06`/`09`)

`bridge`×1217、`SessionBridge`×22、`IPC`×74、`unix socket`×12、`createServer`×56、
`remoteIngressUrl`、`internalEventReader/Writer`、`internalSubagentEventReader`。
SessionBridge 主要是**会话镜像 + 远程链接**(sessionFile/mirrors/flush、bridge-session/seq),
`.sock` 多为 pty/child 管理。→ 没有发现"本地 IPC 投消息唤醒 idle 会话"的插件可达入口。

## 4. 对 neighbors 插件的可达杠杆(决定性)

本地插件能产生、且能唤醒 idle 会话的 origin 只有:

| kind | 本地可达? | 触发方式 | 证据 |
|---|---|---|---|
| `task-notification` | ✅ | **完成一个 harness 跟踪的 background task**(`Bash(run_in_background)` 等) | POC 实证 idle 唤醒 + §1 映射 |
| `auto-continuation` | ✅(自驱) | `/loop` + `ScheduleWakeup`(定时自醒) | offset 235522415 等 |
| `peer`/`coordinator`/`channel` | ❌ | 服务端 CCR ingress,`inbound_origin` 不可由客户端设置 | §2 schema 注释 |

### 实证锚点:真实 `<task-notification>`(本会话 b4t2km9uc)
只带 `task-id` / `tool-use-id` / `output-file` / `status` / `summary`,**不带 stdout 正文**。

### 由此 refine 的 watcher 设计
watcher 的唯一职责 = **在有未读时 exit**(完成 → 入队 task-notification → 唤醒);
**无需搬运消息内容**。会话醒来后下一个工具调用触发 PostToolUse → 现有 `deliver` 注入真正的邻居消息。
即:**唤醒走 background-task,内容走现有 hook 投递**,职责分离、改动最小。

## 5. 安全旁注
harness 对 task-notification/coordinator 等非 human 来源刻意标注 "NOT USER INPUT / carries no user
authority"。task-notification 是**被认可的本地唤醒通道**,且被正确当作"非权威"——契合 neighbors
"不强迫、仅在需要时回应"的定位。peer/coordinator 不可本地伪造,反向印证 neighbors 不应也无法去伪造它们。
