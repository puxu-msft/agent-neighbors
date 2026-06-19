# PLAN：auto-vsc-bridge 辅助扩展 —— 从一个 CC 会话编排多个 CC 会话

> 依据：见同目录 FINDINGS.md（全部为证据查实，非猜测）。本 PLAN 待用户 review/approve 后才执行。
> 方向由用户拍板：**编写专门的辅助 VSCode 扩展，监听请求、代为调用 VSCode 命令；并让 CC 会话知道自己绑定哪个 IDE window。**

## 0. 为什么是「辅助扩展」而不是 CLI/URI

- `--open-url` 是布尔旗标 → URI 当文件打开（已证）。CLI 无法触发任意 VSCode 命令。
- 唯一外部入口 URI `/open` 只开当前窗口 tab、投递不可靠、auto-send 不可控。
- **扩展宿主内 `vscode.commands.executeCommand(...)` 拥有完整命令面**（含 `claude-vscode.editor.open(session,prompt)`、`window.open`、`workbench.action.moveEditorToNewWindow`、`createTerminal`）。
- CC 自己的 IDE 集成已经证明：**WSL 里的 claude 进程能连扩展宿主开在 127.0.0.1:<port> 的本地服务**（`~/.claude/ide/<port>.lock` + `ws-ide` MCP）。我们照抄这个成熟模式。

## 1. 架构

```
编排者 CC 会话 (WSL)                        目标 VSCode 窗口的扩展宿主 (WSL remote)
  /spawn-session 或 MCP 工具                   auto-vsc-bridge 扩展
   1. 超长 prompt 写入临时文件      --HTTP-->    · 启动时开 127.0.0.1:<port> 监听
   2. 扫 ~/.claude/auto-vsc-bridge/*.lock  /rpc        · 写 <port>.lock{workspaceFolders,token,
      按 workspace 选目标窗口       <--result--    windowId,pid}
   3. 调 spawnSession(promptFile…)               · 鉴权后 executeCommand / 高级 spawn
```

### auto-vsc-bridge 扩展（每个窗口的扩展宿主各跑一份）
- **activate**：`onStartupFinished`。开一个 **localhost HTTP server**（最简；端口 0 自动分配），随机 `token`。
- **lockfile**：原子写 `~/.claude/auto-vsc-bridge/<port>.lock` = `{port, token, workspaceFolders, windowId, pid, ideName}`，`deactivate`/退出时清理（镜像 CC 的 ide lock 模式）。
- **鉴权**：每请求带 `token`（来自 lock，仅本机可读 0600）。绑定 127.0.0.1。
- **RPC 接口**：
  - `POST /exec  {command, args[]}` → `executeCommand(command, ...args)`，回 result（通用逃生舱）。
  - `POST /spawnSession {cwd, promptFile, location, mode}` → 高级封装（见 §2）。
  - `GET  /whoami` → 本窗口 `{windowId, workspaceFolders, active}`（回答「我是哪个窗口」）。
- **窗口身份**：lock 里 workspaceFolders + 生成的 windowId；并可暴露当前是否 focused，供多窗口同 workspace 时消歧。

### 客户端（先 slash 命令，后 MCP）
- `/spawn-session "<任务>"`（或读文件）：写 prompt 临时文件 → 选目标窗口 bridge → 调 `spawnSession`。
- 默认目标 = 当前会话 workspace（`$CLAUDE_PROJECT_DIR`/cwd）对应的 lock；可 `--window <id>` 指定。

## 1.5 窗口身份（用户专问：能否靠 ~/.claude/ide/<port>.lock 确定当前会话在哪个窗口）

**证据结论：单靠 CC 的 ide lock 只能「按 workspace 模糊匹配」，不可靠：**
- 四个 lock 全是 `pid:127624`（共享的 server-main，**非**每窗口 id）→ pid 不能区分窗口。
- 唯一每窗口键是 `workspaceFolders`，两个窗口开同一 workspace 即歧义；且这些 lock 是给 `claude --ide` 终端流用的，原生 UI 会话无 env 绑定到某 port。
- 实测我的 env **无** `CLAUDE_CODE_SSE_PORT`/port/token。

**可靠句柄 = extensionHost PID（每窗口唯一）。** 我的进程祖先链：`bash → claude(会话 85f4dad4) → node --type=extensionHost(3780862) → server-main(127624)`。不同窗口 exthost pid 不同（实测 26571/106715/2138720/3780862）。
→ **vscode-mcp-helper 跑在 exthost 内，其 `process.pid` 恰等于会话的 exthost 祖先 pid。** helper 把 `exthostPid` 写进自己的 lock；会话端「沿祖先链找到第一个 `--type=extensionHost` 的 pid → 按 `exthostPid` 匹配 helper lock」即**无歧义**自我定位。workspace 仅作回落提示。

## 2. spawnSession 如何实现「新窗口 + 新会话 + 超长 prompt + 自启」

**用户定调：走 N 路线（VSCode 原生方式开 claude 标签页最佳），不用 `claude "prompt"` 终端。**

- **N 路线（原生 UI，采用）**：`executeCommand("claude-vscode.editor.open", undefined, promptText)` 开原生 Claude 标签页并注入 prompt；新窗口需求用 `workbench.action.moveEditorToNewWindow`。
  - 超长 prompt：helper 从 `promptFile` 读入再作为 arg 传给 `editor.open`（进程内传参，无 shell/ARG_MAX 限制）。
  - **未知①（auto-send）**：`editor.open(prompt)` 是否自动提交待 M0 经 helper `/exec` 实测；若仅填入，则补一步触发发送（如 `claude-vscode.focus` + 注入回车，或找 webview 的 submit 命令/消息）。
- T 路线（终端 `claude "prompt"`）：**已弃用**（用户不要）。仅作 auto-send 实在补不上时的备选。

## 3. 里程碑

- **M0 de-risk 探针（最小、可见副作用，先做再定稿）**
  - 0a 终端跑 `claude "<prompt>"`：验证是否**自动提交并开跑**；`"$(cat 文件)"` 超长是否 OK。（未知②）
  - 0b CC bash → `curl` 一个临时 node http server：验证 WSL↔扩展宿主 localhost 可达。
  - 0c **最小 auto-vsc-bridge**：activate 开 http + 写 lock + 支持 `/exec`；装上；从 CC bash POST `executeCommand("claude-vscode.editor.open", null, "hello")` 观察。→ 打通关键路径。
- **M1 可见窗口 spawn**：spawnSession（T 路线）+ `/spawn-session` slash 命令。交付「一键新窗口 + 自启会话 + 超长 prompt」。
- **M2 上下文转交**：超长任务上下文经文件/`--append-system-prompt-file` 稳定传递；`--session-id` 预分配句柄。
- **M3 编排 MCP**：把客户端封装成 MCP（或并入 neighbors），工具：`spawn_session/list/send/read_output/close`。
- **M4 会话间通信 + 合并**：spawned 会话自动入 neighbors → 编排者经 neighbors 收发/汇总；读各自 jsonl 合并结果。

## 4. 风险 / 待验证
- 未知①：N 路线 auto-send？→ M0 决定 T vs N。
- 未知②：`claude "prompt"` 自启？→ 0a。
- 未知③：新窗口 location/`moveEditorToNewWindow`；信任/自动任务弹窗（T 路线用 createTerminal 直接 run，**不**走 tasks.json，应能避开自动任务弹窗）。
- 多窗口同 workspace 消歧：windowId + focused 状态。
- 扩展分发：本地 dev 安装（`code --install-extension` 或 `.vsix`）；不上市场。

## 5. 不做 / 边界
- 不改 CC 官方扩展、不动其它无关逻辑。
- 产物归档 `exp/vscode-spawn-session/`；成型后再议是否升级为 neighbors 正式能力。
