# codex-subagent — a Claude session's private, task-scoped, steerable codex subagent
# codex-subagent —— Claude 会话的私有、task-scoped、可 steer 的 codex subagent

一个与 `intercom` 平行的 MCP-server 插件。Claude Code 按会话启动 stdio server；每个 handle 直驱一个私有、task-scoped、运行中可 steer 的 Codex thread。行为源在 [`claude-remote-3rd/codex-broker/`](../../claude-remote-3rd/codex-broker/)，插件提交 drift-guarded vendored 拷贝。

## 最终工具面：11 个低层原语 + 6 个高层意图

共 **17 个工具**。

| 低层工具 | 职责 |
|---|---|
| `ll_open` | 开一个 pull-mode handle，不起 turn；透传完整身份、sandbox、approval、label、reap 与 ingest 参数。 |
| `ll_send` | idle 时 `turn/start`，running 时 `turn/steer`。 |
| `ll_answer` | 结构化回答 held gate。 |
| `ll_interrupt` | 取消当前 turn，保留 thread。 |
| `ll_poll` | 按 handle 当前 receive policy 拉取一次；不改变 mode。 |
| `ll_recv_mode` | 运行时切换 pull/push，并持久设置共享 `categories` 与 `push_body`。 |
| `ll_status` | 读取单 handle 的状态、mode、categories、turn 年龄与 gates。 |
| `ll_await` | 阻塞等待下一次 accepted 状态变化；不返回结论。 |
| `ll_stop` | 关闭 handle/thread；共享 app-server 留给其他 handle。 |
| `ll_list` | 枚举全部 handle。 |
| `ll_resume` | 按 `thread_id` 或 durable `label` 重挂 thread，默认 pull。 |

| 高层工具 | 组合意图 |
|---|---|
| `spawn` | `ll_open + ll_recv_mode(push)`，可选首轮 prompt；立即返回，completion 经 push 或 poll 交付。 |
| `send` | 在 text、gate answer、interrupt 三种互斥意图间分派。 |
| `poll` | 切 pull、按需设置 categories、拉取一次。注意：共享 handle 切 pull 会停掉其他角色的 push。 |
| `recv` | 切 push、按需设置 categories/push_body、返回状态。 |
| `stop` | 高层关闭 handle。 |
| `resume` | 重挂持久 thread 并进入 push。 |

`ll_await` 只属于低层面；高层没有裸 `await`。常用交互优先使用高层 6 工具，需要全参数面或精确控制时使用 `ll_*`。

## pull/push、过滤与输出分类

- `ll_open`/`ll_resume` 总以 pull 初始化。`ll_recv_mode` 是运行时 receive policy 的唯一所有者；`poll` 切 pull，`recv`/高层 `spawn`/高层 `resume` 切 push。
- `categories` 是 handle 级持久状态，pull 与 push 共用。默认出口含 `message`、`completion`、`gate`、`error`、`lifecycle`；`text`、`reasoning`、`command`、`file-change`、`mcp-tool`、`plan` 为 opt-in 富内容。
- `message` 是带 `⟦to-claude⟧` sentinel、定向给 Claude 的消息，属于强制核心、恒送。
- `text` 是非定向 Codex 工作输出；accepted `TURN_COMPLETED` 或 synthetic timeout 生成的 `completion` 以该 turn 的 text 尾部为结论，成功 interrupt 不生成 completion。若结论为空但本轮有 directed message，completion 带 `message_refs` 指向对应 message blocks。
- 每个 accepted `TURN_COMPLETED` 或 synthetic timeout 都生成 `completion` 并无条件写 ring；成功 interrupt 只产生状态变化，不生成 completion。push mode 同时经可靠 `claude/channel` 主通道交付 completion；子代理受路由墙限制，使用 pull/poll 获取 ring completion。
- push 与 poll 统一渲染为归属明确的 `<codex handle="…">` 结构化块，内含 `<message>`、`<text>`、`<gate>`、`<completion>` 或 `<status>`。Codex 可控正文和属性会 entity-escape，不能伪造控制块。

同会话内 handle 状态可被多个角色共享，因此 mode/categories/游标也共享。一个角色调用高层 `poll` 会停掉该 handle 的 push；共享 handle 时应先约定由谁管理 receive mode，并用 `ll_status` 诊断。

## 驱动方式

- **主会话高层直驱。** 使用 `spawn/send/poll/recv/stop/resume`，低噪音地完成大多数交互与异步委派。
- **低层精确直驱。** 使用 11 个 `ll_*` 原语控制 ingest、receive mode、状态等待、gate 与生命周期。
- **`codex-driver` 子代理。** [`agents/codex-driver.md`](agents/codex-driver.md) 必须保持 `ll_open` 的 pull 模式，以 `ll_send + ll_poll` 驱动，也可用 `ll_await` 等状态后再 poll 结论；绝不使用会切 push 的高层 `spawn`/`recv`。channel push 只落会话顶层，子代理触发的完整 push 会进入 `pushedFullSeqs` 并从它自己的 poll 隐藏，因此 push 仅适用于顶层内联直驱，直至底层支持 subagent push 路由。

消费侧详细纪律见 skill [`driving-codex-subagent`](skills/driving-codex-subagent/SKILL.md)。该文件当前是用户 WIP，本轮未覆盖；活文档和 driver 已同步到最终工具面。

## Durable resume 与生命周期

- `label` 写入 per-session durable label→thread registry；`ll_resume`/`resume` 可按 `thread_id` 或 label 重挂，恢复 conversation context，不恢复已经丢失的 in-flight turn。
- `after-completion` handle 在 completion 被完整 push 或 poll 收取后可回收；未收取时至少保留 `IDLE_STALE_MS` grace。需要长期保留时用 `keep_alive`/`until-stop`。
- `codex app-server` 首次 open 时 lazy spawn，跨 handle 共享；`ll_stop` 只 detach thread。MCP 断开时整进程组回收，SIGKILL 窗口由 pidfile + SessionStart orphan sweep 处理。
- Codex 的 login、`CODEX_HOME`、`model_provider`、endpoint/API key 均由使用者在插件外配置；插件不做 auth precheck，首个真实 turn 暴露权威错误。

## Vendored — edit in codex-broker, not here

行为源码在 `claude-remote-3rd/codex-broker/src/{codex,mcp}/`。修改后运行：

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs
bun plugins/codex-subagent/test-selfcheck.mjs
```

当前 drift-guard 覆盖 11 个 vendored 文件：`codex/{protocol,events,session,transport,connection}.mjs` 与 `mcp/{manager,handle,presentation,tools,_build-server,_exit-on-disconnect}.mjs`。插件 selfcheck 同时验证 17-tool boot smoke、metadata/config、orphan sweep；完整行为契约在 broker 的 29 Tier selfcheck。

## 安装与配置

仓库 marketplace 已注册 `codex-subagent`：

```text
/plugin marketplace add <this repo URL or local path>
/plugin install codex-subagent@xps-marketplace
```

主要 `userConfig`：`RUNTIME`、`MAX_HANDLES`、`MAX_BUFFERED`、`STALE_HANDLE_MS`、`TURN_STALLED_MS`、`IDLE_STALE_MS`、`IDLE_REAP`、`PUSH_BODY`、`PUSH_BODY_MAX`、`GATE_TIMEOUT_MS`。旧的全局 `PUSH_NUDGES` 已删除：它在 `ll_open`/`ll_resume` 固定 pull、`ll_recv_mode` 独占 receive policy 后不再影响任何 handle，是无效配置。Resume 的同步 session-before-RPC 接缝保证 provisional handle 在 replay 前已订阅；成功发布同一实例，失败执行 unsubscribe、session close、compare-delete 与 reservation 释放。`GATE_TIMEOUT_MS` 保留为 orphan/unmanaged gate 的 safe-default backstop，默认 30 分钟；正常 attached gate 会立即 pin，不受该 timeout 控制。pinned gate 必须由 Claude/用户显式回答，`STALE_HANDLE_MS`/`TURN_STALLED_MS` 看门狗不会自动 decline 或中止它。是否 push 由高层组合或 `ll_recv_mode` 显式决定；`PUSH_BODY` 仅提供 push body 的默认值。

现状权威见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，变更史见 [CHANGELOG.md](CHANGELOG.md)，里程碑与候选方向见 [docs/ROADMAP.md](docs/ROADMAP.md) / [docs/BACKLOG.md](docs/BACKLOG.md)。
