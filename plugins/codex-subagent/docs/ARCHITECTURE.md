# ARCHITECTURE — codex-subagent

> 常驻活文档：codex-subagent 当前架构视图。设计动机见 [高层意图面 + pull/push spec](../../../claude-remote-3rd/docs/spec/2026-07-12-codex-highlevel-face-pullpush.md)、[ADR-034](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md) 与 [ADR-0001](../../../docs/decisions/0001-channel-push-reliability.md)。变更史见 [CHANGELOG](../CHANGELOG.md)，前瞻见 [ROADMAP](ROADMAP.md) / [BACKLOG](BACKLOG.md)。源在 codex-broker，本插件是 drift-guarded vendored 拷贝。

## 1. 拓扑与生命周期

一个 Claude Code 会话启动一个 stdio MCP host；host 内的 `McpCodexManager` lazy-spawn 一个共享 `codex app-server`，每个 handle 直驱一个 task-scoped `CodexSession`/thread。

- **MCP host = Claude 会话。** stdio 断开后异步 teardown。
- **app-server = 会话内共享 plumbing。** 首次 `ll_open`/`spawn` 时启动，跨 handle 存活。
- **handle/thread = task scope。** `ll_open`/`spawn`/`resume` 创建或重挂，`ll_stop`/`stop` 关闭。
- app-server 以独立进程组运行；正常断开整组 SIGTERM→SIGKILL，host 被 SIGKILL 的窗口由 pidfile + SessionStart orphan sweep 回收。

MCP 面直驱 `src/codex/`，不经过 codex-broker 的 bus/relationship 轴。`src/codex/` 保持对 MCP、intercom 与“subagent”概念无知；`src/mcp/` 负责 handle、ring、receive policy、gate、呈现与工具组合。

## 2. 17-tool 高低层两面

### 2.1 低层 11 个 `ll_*` 原语

| 工具 | 契约 |
|---|---|
| `ll_open` | 开 handle，不起 turn；始终以 pull 初始化；暴露完整 thread/identity/sandbox/approval/reap/ingest 参数。 |
| `ll_send` | idle→`turn/start`，running→`turn/steer`。 |
| `ll_answer` | 结构化回答 stable gate id。 |
| `ll_interrupt` | 取消活跃 turn，保留 thread；accepted interrupt 会唤醒 `ll_await`。 |
| `ll_poll` | 按 handle 当前 categories 拉取一次；不改变 mode。 |
| `ll_recv_mode` | 运行时持久设置 `mode`、`categories`、`push_body`。 |
| `ll_status` | 读取单 handle 的 status/mode/categories/turn age/open gates。 |
| `ll_await` | 等下一次 accepted 状态变化，返回 status；不返回结论。 |
| `ll_stop` | 关闭 handle/thread。 |
| `ll_list` | 枚举全部 handles。 |
| `ll_resume` | 按 thread id 或 durable label 重挂，始终以 pull 初始化。 |

### 2.2 高层 6 个意图组合

```text
spawn  = ll_open + ll_recv_mode(push, control categories, body) [+ ll_send(prompt)]
send   = exactly one of ll_send / ll_answer / ll_interrupt
poll   = ll_recv_mode(pull [, categories]) + ll_poll
recv   = ll_recv_mode(push [, categories, push_body]) + ll_status
stop   = ll_stop
resume = ll_resume + ll_recv_mode(push, control categories, body)
```

高层面覆盖正常的“起任务、发消息、收取、切实时、停止、续聊”意图；低层面保留完整参数与精确控制。高层没有裸 `await`；阻塞状态等待只保留为低层 `ll_await`。

`spawn` 的 prompt 路径也严格组合 `start → recvMode → send`，没有绕过低层语义的 legacy injection path。其 death-backstop 与 completion 通用生产路径正交。

## 3. pull/push receive policy

`McpCodexHandle` 持有运行时 receive policy：

- `mode`：pull 或 push。`ll_open`/`ll_resume` 默认 pull；`ll_recv_mode` 是唯一写入口。
- `categories`：pull 与 push 共用的出口过滤，持久到下一次修改。
- `push_body`：push 携带完整结构化正文还是只发 wake nudge，不影响 pull。
- `ingest_categories`：开 handle 时的入口过滤；默认全收，保持 richest-context-flow。

默认出口 categories 为强制核心 `message/completion/gate/error` 加控制面 `lifecycle`。`text/reasoning/command/file-change/mcp-tool/plan` 是 opt-in 富内容。出口过滤是即时视图：被过滤事件仍推进单一游标，之后放宽不会回溯；需要富内容时应先设 categories 再 poll。

receive policy 属于 handle 共享状态。同会话内多个角色可以通过 `ll_list` 发现并操作同一 handle，因此一个角色调用高层 `poll` 会切 pull、停掉另一个角色依赖的 push。该已知限制按用户裁决不引入 owner/lease/per-consumer 状态；工具描述警告，`ll_status` 回显 mode/categories，协作方须约定 mode owner。

**Subagent push 路由是已知硬限制。** `claude/channel` push 只落会话顶层，触发 push 的子代理本身收不到；完整 push 的 seq 又会记入 `pushedFullSeqs`，因此该子代理之后 poll 也不会重收这份 completion。故 push 仅用于顶层内联直驱。`codex-driver` 等子代理必须保持 `ll_open`/`ll_resume` 的 pull 模式，走 `ll_send + ll_poll`，需要阻塞时可 `ll_await` 等状态后再 `ll_poll` 取结论；绝不调用会切 push 的 `spawn`/`recv`。直到 channel 支持 subagent 定向路由前不解禁。

旧的全局 `PUSH_NUDGES` 已删除。Phase 5 起 `ll_open`/`ll_resume` 无条件 pull，Phase 6 高层组合显式调用 `ll_recv_mode`，因此该 manager 默认值已经没有任何读者，保留只会制造“配置了却不生效”的假控制。`PUSH_BODY`/`PUSH_BODY_MAX` 仍有意义：它们提供 handle 的 body 默认与截断上限，而实际是否 push 由 receive mode 决定。

## 4. message/text/completion 数据流

Codex `agentMessage` 在归一化层按 sentinel 分类：

- **`message`**：带 `⟦to-claude⟧`，表示定向给 Claude 的消息；强制核心，pull/push 恒送。
- **`text`**：不带 sentinel，表示非定向工作输出；默认不出，需 categories opt-in。
- **`completion`**：每个 accepted `TURN_COMPLETED` 或 synthetic timeout 的完成帧；强制核心，无条件写 ring。成功 interrupt 只产生状态变化，不生成 completion。

累积器只收 `text`，并且位于 ingest gate 之前。每 turn 的 text 尾部形成蒸馏结论；directed message 不重复塞进结论。若 completion 文本为空但本 turn 有 message，completion 带 `message_refs` 明确指向相应 message seq，消费者必须同时读取 message 与 completion 两条语义流。

completion 的唯一正常生产者是 handle 的通用 accepted `TURN_COMPLETED` 路径；synthetic timeout 经同一 per-turn terminal-claim seam 生成。session 是 lifecycle acceptance 的唯一来源，拒绝 stale/duplicate started/completed，handle 不另行旁路判断。成功 interrupt 是 accepted terminal 状态变化，但不进入 completion 生产路径。completion 先写 ring、获得 seq；push mode 且 `push_body=true` 时经 `completionFn` 发送富帧，并把完整送达的 seq 记入消费者作用域去重集，后续 poll 不重复。`push_body=false` 只推 wake nudge，完整 completion 留在 ring，不提前标记 collected。

所有 ring 事件在分配 seq 后经过统一 push 出口和同一 `_consumeAllows` 判定：forced/control 的 `message/completion/gate/error/lifecycle` 恒可出，`text/reasoning/command/file-change/mcp-tool/plan` 由 categories opt-in。gate、message/text body、completion 保留专用富帧并从统一通用帧排除，避免双推；其余 eligible 类别经 `formatPresentationEvent` 推送。完整送达均把同一 ring seq 记入 `pushedFullSeqs`。mode/categories 只在新事件入 ring 时读取，不扫描旧 buffer，因此切换只影响后续事件。

`collected` 绑定具体 completion seq：完整 push 或 poll 拉出 completion 后才算收取。`after-completion` 回收要求已收取，或等待 `IDLE_STALE_MS` grace；不再维护 reap-persist text snapshot。跨回收恢复结论的正路是 durable thread `resume + 问`，完整 conversation context 比不完整快照更权威。

## 5. 结构化呈现与不可伪造边界

push、poll、status 与 `ll_await` 共用 `mcp/presentation.mjs`：

```text
<codex handle="…">
  <message id="…" turn="…">…escaped body…</message>
</codex>
<codex handle="…">
  <text id="…" turn="…">…escaped body…</text>
</codex>
<codex handle="…">
  <gate id="…" turn="…">…escaped body…</gate>
</codex>
<codex handle="…">
  <completion id="…" turn="…" thread="…">…escaped conclusion…</completion>
</codex>
<codex handle="…">
  <status>…</status>
</codex>
```

Codex 可控正文和属性先转义 `&`，再转义 `<`、`>` 与引号；原始或预编码的 `</completion>`、`<gate>`、`<codex>` 都不能闭合或伪造控制块。空 completion 携 `message_refs` 时呈现层明确提示交付位于 referenced message blocks。

## 6. Gates、看门狗与 durable resume

- Gate 进入 stable gate map 后立即 pin，并取消 session safe-default timer；插件层绝不 auto-decline。Resume 使用 session-before-RPC 同步接缝：connection 原子预注册 session 后、发送 `thread/resume` 前调用 `onSessionPrepared(session)`，manager 在 hook 内构造并订阅不可见的 provisional handle；RPC 成功后发布同一实例，所以 gate 与所有 session-accepted replay 都走既有 `_onEvent`/ring 路径且不丢失。失败／超时按 provisional unsubscribe → `session.close()` safe-default held gates → compare-delete session 的顺序回滚，并在 `finally` 释放 label/thread reservation。Timeout 还会移除该 JSON-RPC 的本地 pending resolver，并永久 poison 当前 connection 上的 thread id；app-server 端可能继续的 late replay 因而没有 session 可路由，也不能被同 connection retry 接住，调用方须 reconnect/re-open 后再试。Manager 的 connection initialization 对并发 open/resume 是 single-flight；teardown/reset 递增 lifecycle generation，取消 reservation 并在 publish 前 compare-own 复验，阻止旧 initializer 或 resume continuation 重发布已关闭对象。`GATE_TIMEOUT_MS` userConfig/env 仍保留为 orphan/unmanaged gate backstop，默认 30 分钟；正常 manager-attached gate 会立即 pin，不受该 timeout 控制。Claude/driver 用 `ll_answer` 回答。`approval_policy:"never"` 是自主零 gate 快路径。
- stale watchdog 对无人照看的长 turn 做有界 interrupt；pinned gate 与已 arm 的 background turn 按契约豁免。`STALE_HANDLE_MS` 仍控制非 pinned、非 background turn 的无人照看判定，但不会自动处理 pinned gate。任何工具交互都刷新 liveness。
- durable registry 是 per-sid label→thread 映射，内存 Map 权威、temp+rename 写入；跨 sid 扫描按 distinct thread id 判歧义。registry 不随 orphan sweep 删除。
- Resume 恢复 conversation context，不承诺恢复 in-flight turn。连接死亡后下一次发 RPC 的工具大声失败；新的 open 可重建连接。
- Codex 配置属于 operator 的 out-of-band 职责。插件不以 `codex login status` 做误导性 auth gate，首个真实请求返回权威错误。

## 7. Vendoring

行为源：`claude-remote-3rd/codex-broker/src/{codex,mcp}/`。同步命令：

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs
```

11 个 byte-exact vendored 文件：

- `codex/{protocol,events,session,transport,connection}.mjs`
- `mcp/{manager,handle,presentation,tools,_build-server,_exit-on-disconnect}.mjs`

插件原生面包括 MCP shell/deps bootstrap、orphan sweep、metadata、agent、skill、文档与 plugin selfcheck。

## 8. 验证分工

- broker [`test-selfcheck.mjs`](../../../claude-remote-3rd/codex-broker/test-selfcheck.mjs)：29 Tier，覆盖 protocol/session/bus/relationship 与 MCP handle/manager/server、17-tool 名单、message/text、completion、recv mode、status、high-level compositions、presentation。
- plugin [`test-selfcheck.mjs`](../test-selfcheck.mjs)：11-file drift guard、17-tool boot smoke、zod mapping、async teardown、orphan sweep、plugin metadata/config。
- billed E2E 位于 broker `scenarios/`，用于真实 Codex wire、pull/push、分类遵守度与结构化交付。
