# auto-vsc-bridge — 设计与能力面（DESIGN）

> 目的：把 bridge 从「用到哪儿做到哪儿」的端点堆，收敛成一个**风格统一、能力面完整、自描述**的本地自动化层。
> 本文先把能力面调研清楚，作为接口重构（统一 RPC）的依据。标注 ✅已证 / 🔧计划 / ⚠️有局限。

## 1. 定位

**auto-vsc-bridge = 「VS Code-as-a-service for local automation」**：在每个窗口的扩展宿主里跑一个本机鉴权端点，让任意本地自动化（CC 会话、脚本、MCP）**精确驱动某个具体窗口**的 VS Code 能力 + 编排该窗口里的 Claude 会话。

核心优势来自「身处扩展宿主」：`vscode.commands.executeCommand` 拥有**全部命令面**，且与 Claude 会话子进程**同 Node 进程**（可捕获其 stdin/stdout 做精细控制）。

## 2. 能力分层模型

| 层 | 能力 | 暴露方式 | 覆盖度 |
|---|---|---|---|
| **T0 通用命令面** | VS Code 全部已注册命令（编辑器/终端/diff/SCM/debug/设置/标签/窗口…） | `command.exec` / `command.list` | 一个方法≈一个扩展八成的能力 ✅ |
| **T1 类型化 API** | 命令覆盖不到的 vscode API（workspace/fs、window 状态、tab 自省、config 读写、quickpick/input、openFile 带选区、terminal） | `window.*` / `workspace.*` / `editor.*` / `terminal.*` 方法 | API 缺口补齐 🔧 |
| **T2 会话编排** | Claude 会话：spawn / send / interrupt / list / read / close（经子进程捕获 + stream-json stdin/stdout） | `session.*` | 本桥独有价值 ✅spawn/send 已证 |
| **T3 反应式** | 事件订阅：tab/window/editor/config 变化、**会话事件**（从子进程 stdout 解析 turn/tool/done） | `GET /events`（SSE） | HTTP 唯一缺的推送面 🔧 |

**关键判断**：T0 的 `command.exec` 已经让 bridge ≈ 一个全权扩展（能调任意命令）；T1 只是补 API 缺口与人体工学；真正不可替代的是 T2（同进程子进程控制）与 T3（事件）。所以「是否能充分提供类似扩展能力」——**能**，且 T2 还超出普通外部自动化的能力。

## 3. 统一传输与封套

- **单入口** `POST /rpc`，体 `{ "method": "domain.action", "params": { … } }`。
- **统一封套** `{ "ok": true, "result": … }` 或 `{ "ok": false, "error": "…", "code"?: "…" }`。
- **鉴权**：`x-bridge-token`（来自 `~/.claude/auto-vsc-bridge/<port>.lock`，0600，127.0.0.1）。✅
- **事件**：`GET /events`（SSE，`?token=`），帧 `{ "event", "data", "ts" }`。
- **发现**：`info` 方法返回身份 + 版本 + **方法清单**（自描述）。
- lockfile / 窗口身份（exthostPid）机制不变。✅

> 现状端点 → 方法映射：`/exec`→`command.exec`，`/whoami`→`window.whoami`，`/spawnSession`+`/spawnInject`→`session.spawn`，`/pressEnter`→弃用（被 `session.send` 取代）。pre-release，干净切换、无需 shim。

## 4. 方法目录（草案）

### info ✅
`info()` → `{ name, version, windowId, exthostPid, workspaceFolders, ideName, remoteName, focused, methods:[…] }`

### command.*（T0 通用面）
- `command.exec {command, args?}` → 任意 `executeCommand` 结果。✅
- `command.list {filter?}` → `string[]`（`getCommands(true)`，本机通常数百~上千条）。🔧

### window.*（T1）
- `window.whoami` → 身份。✅
- `window.state` → `{ focused, activeEditor?, visibleEditors[], tabs[] }`。🔧
- `window.showMessage {kind, text, items?}` → 选项（info/warn/error）。🔧
- `window.pick {items, options?}` / `window.input {options?}`。🔧

### workspace.*（T1）
- `workspace.folders` → `string[]`。🔧
- `workspace.getConfig {section}` / `workspace.updateConfig {section, value, target?}`。🔧
- `workspace.openFile {path, selection?, viewColumn?, preview?}`。🔧
- `workspace.findFiles {glob, maxResults?}`。🔧
- `workspace.fs.read/write/list/stat {path,…}`（同宿主，可直接 node fs）。🔧

### editor.*（T1）
- `editor.openDiff {left, right, title?}`。🔧
- `editor.applyEdit {edits}`（WorkspaceEdit）。🔧
- `editor.revealRange {path, range}`。🔧

### terminal.*（T1）
- `terminal.create {name?, cwd?, command?, location?}` → `{ id }`。🔧
- `terminal.send {id, text, enter?}`。🔧

### session.*（T2 编排，本桥核心价值）
- `session.spawn {cwd?, newWindow?, prompt?, deliver?, sessionId?}` → `{ sessionId, pid, windowId }`
  - 开原生 Claude 标签页；`deliver:true`+`prompt` 时经 stdin 注入并 transcript 核验。✅(spawn+inject 已证)
- `session.send {target, text}` → 注入一轮 user 消息（`target`=sessionId|pid）。✅(inject 已证)
- `session.interrupt {target}` → 经 stdin 写 interrupt 控制帧（webview 有 `interrupt_claude`）。🔧
- `session.list` → `[{ pid, cwd, sessionId?, alive }]`（来自 spawn 捕获表 + jsonl 关联）。🔧
- `session.read {sessionId, tail?, sinceLine?, kinds?}` → 结构化 transcript 条目（读 jsonl）。🔧
- `session.close {target}` → 关标签页/结束子进程。🔧

### events（T3，SSE）🔧
- 来源：`onDidChangeTabs`、`onDidChangeWindowState`、`onDidChangeActiveTextEditor`、`workspace.onDidChangeConfiguration`、**会话事件**（解析捕获子进程的 stdout stream-json：`turn_start`/`assistant_text`/`tool_use`/`result`）。
- 用途：编排者可**事件驱动**地等待某会话「这轮结束」再下一步——替代轮询/jsonl 核验，是 autoSend/编排的优雅闭环。

## 5. 编排闭环（T2+T3 如何支撑 grand vision）

`session.spawn(deliver)` 起子任务 → 拿到 `sessionId/pid` 句柄 → 经 `events` 监听该会话 `result`（这轮完成）→ `session.read` 取产物 → `session.send` 下一轮或 `session.interrupt`/`close`。多子会话并行 = 多句柄 + 多事件流。与 **neighbors** 融合：spawned 会话入 neighbors → 会话间直接通信 + 编排者汇总合并。

## 6. 安全模型

- 127.0.0.1 + per-window token（0600 lock）+ timingSafe 比较。✅
- ⚠️ `command.exec` = 任意命令执行；`session.send` = 任意输入喂模型会话。信任边界 = 本机单用户；**不得**把端口暴露到 loopback 之外。
- ⚠️ spawn 捕获靠 monkey-patch `child_process.spawn`：严格防御（observe + passthrough，仅匹配 `native-binary/claude`，永不改行为），且耦合 Claude 扩展内部（spawn 方式、stream-json 帧）→ 升级可能需跟。用**能力探测 + 优雅降级到键盘 fallback**兜底。

## 7. 局限（诚实边界）

- 够不到**其它扩展**的 webview 内部（沙箱）；只能经命令/进程层面驱动。
- 无可靠的真·GUI a11y 自动化（不做）。
- 事件仅限 vscode API 暴露的 + 子进程 stdout 可解析的。
- T2 与 Claude 扩展版本耦合（见 §6 兜底）。

## 8. 重构落地顺序（评审通过后）

1. 引入 `/rpc` + 封套 + 方法注册表 + `info`；把已证能力（command.exec、window.whoami、session.spawn/send）迁入。
2. 补 T1 常用方法（command.list、workspace.openFile、window.state…）。
3. 补 T2 余项（session.list/read/interrupt/close）。
4. 加 T3 `GET /events`（SSE）+ 会话事件解析。
5. 客户端 `/spawn-session` slash 命令 + 窗口发现，基于统一 RPC。
6. 文档：README 重写为方法目录；本 DESIGN 作为常驻设计依据。
