# 实验：从当前 CC 会话 spawn「新 VSCode 窗口 + 新 CC 会话 + 自动发送(超长)提示词 + 自动开始」

> status: **原理已用证据查实**（非猜测）。设计方案待定，需少量受控 live 探针敲定 3 个经验性未知。
> ⚠️ 本文件早期版本有错误结论（「`code --open-url` 可用」「prompt 被送达新会话」），已被本版纠正。

## 0. 纠错（推翻早期猜测）

| 早期错误结论 | 证据查实的真相 |
|---|---|
| `code --open-url "vscode://…"` 能触发 URI handler | server-cli 参数 schema 里 `"open-url":{type:"boolean"}` —— **`--open-url` 是布尔旗标，不接收字符串**。URI 字符串遂作为**位置参数**被当成**文件路径**打开 → 这就是「打开了一个路径错误的不存在文件」的根因。 |
| 注入的 prompt 进了某个新会话，「已收到 spawn 实验消息」是它的回应 | `grep -rl` 全 `~/.claude/projects`：marker `neighbors-spawn-exp` / `已收到 spawn` **只出现在我自己的会话 `85f4dad4-….jsonl`**（因为是我自己写下的文本）。**没有任何其他会话摄入过**。所谓「蓝色字一闪」极可能是另一个已开窗口里那次 file-open 报错的闪现，不是会话启动。 |

## 1. CC VSCode 插件真实架构（来自进程表 + extension.js 反编译）

每个 Claude「会话」= 插件 spawn 的一个**子进程**：
```
.../native-binary/claude --output-format stream-json --verbose --input-format stream-json \
  --max-thinking-tokens 31999 --permission-prompt-tool stdio [--resume <id>] \
  --setting-sources=user,project,local --permission-mode acceptEdits \
  --debug --debug-to-stderr --enable-auth-status --no-chrome --replay-user-messages
```
- webview 只是**前端**；UI ↔ extensionHost ↔ `claude` 子进程，走 **stream-json over stdio**。
- 「发送 prompt」= 前端把一条 stream-json user message 写进子进程 stdin。**prompt 不是 CLI 参数。**
- 当前机器同时开着 **多个 VSCode 窗口**（exthost8 / 29 / 44 各一个 extensionHost），各自能 spawn claude 子进程 → 这解释了「另一个窗口」。
- 还有第二个活跃 neighbors 会话 `eeb6eefd-…` 且带一个 subagent 在跑。

### 两种 launch 模式（均由 webview 内部驱动，外部 CLI 都无法直接触发）
- **Native-UI 模式**（默认 `claudeCode.useTerminal=false`）：spawn 上面那条 stream-json 子进程，webview 当 UI。argv 由一个 SDK 式 builder 拼装（含 `--resume/--model/--effort/--agent/--mcp-config/--permission-prompt-tool stdio` 等），**prompt 不在 argv**。
- **Terminal 模式**（`useTerminal=true`）：`openTerminal(exe,args,cwd,location)` 建一个集成终端，用 `shellIntegration.executeCommand(vf(argv))` 跑 claude TUI（3s 内无 shell integration 则 `sendText` 兜底）；**`location==="window"` 时再 `workbench.action.moveEditorToNewWindow`** → 真·新窗口。

## 2. 唯一的「外部 → 插件」入口：URI handler（程序化注册，manifest 无 `contributes.uriHandler`）

```
authority = publisher.name = "Anthropic.claude-code"
handleUri(uri): switch(uri.path)
  case "/open":            executeCommand("claude-vscode.primaryEditor.open", q.session, q.prompt)
  case "/install-plugin":  …
其余 path 忽略
```
- `/open?session=&prompt=` → `primaryEditor.open` → `editor.open(session,prompt,viewType)` → `createPanel` → `setupPanel(panel,session,prompt)` 把 prompt 注入新建 webview。
- session 已开时分支：`reveal()` + 提示 `Your prompt was not applied — enter it manually`（反证：**新开时 prompt 会被 apply**）。
- 注意：`/open` 开的是**当前窗口里的 webview 面板（tab）**，不是新 OS 窗口；新窗口命令 `window.open` 未经 URI 暴露。
- prompt 是否**自动发送**还是仅**填入输入框**，由 webview bundle（resources/webview/*）决定，extension.js 看不到 → **未知项①**。

## 3. native `claude` CLI 能力（与 grand vision 高度相关）

`claude [options] [prompt]`，「默认启动交互式会话」。关键旗标：
- 位置参数 `[prompt]`：`claude "做X"` → 交互式并以「做X」为首条消息（是否自动提交 = **未知项②**，需实测）。
- `--session-id <uuid>`：预指定会话 ID（orchestrator 可据此找/读该会话 jsonl 当句柄）。
- `--resume/-r`、`--continue/-c`、`--fork-session`。
- `--input-format stream-json --output-format stream-json`：程序化双向通道（插件自己就这么用）。
- `--append-system-prompt[-file]`、`--mcp-config`、`--agents`、`--permission-mode`、`-p/--print`（headless）。
- 子命令 `agents`（**内置后台 agent 管理**）、`--remote-control`（带远程控制的交互会话）—— 对「编排多会话」极相关，待深挖。

## 4. 候选方案与取舍（待定，待 live 探针）

- **A. URI native-UI 注入**：投递 `vscode://Anthropic.claude-code/open?prompt=…`。需解决：(i) **可靠投递**——不能用 `--open-url`；候选 OS 协议处理器 `powershell.exe Start-Process "vscode://…"` / `cmd.exe /c start`（=点链接的路径）；(ii) 自动发送(未知①)。局限：当前窗口的 tab、非新窗口；多窗口时由谁接管 URI 不确定。
- **B. 新窗口 + 终端跑 `claude`**：`code -n <folder>` 开新窗口 + 让其集成终端自动 `claude "$(cat promptfile)"`。新窗口自动跑命令的干净办法：scratch 文件夹放 `.vscode/tasks.json`（`runOn: folderOpen`）→ 但有「允许自动任务?」信任弹窗（**未知项③**）。优点：真新窗口、确定性自启、超长 prompt 走文件无 ARG_MAX/Windows 命令行限制、可被 jsonl/neighbors 观测。缺点：terminal TUI 而非 webview UI、需 scratch 目录。
- **C. 直接 spawn `claude` 子进程做编排**（headless / stream-json / `claude agents`）：最可控、最贴合「MCP 拉起+管理+通信+合并」的 grand vision，但不是「可见的新窗口」。可与 neighbors（本项目）组合做 inter-session 通信。

## 5. 待 live 探针敲定的经验性未知
1. **未知①**：`/open?prompt=` 注入后是自动发送还是仅填入？
2. **未知②**：`claude "prompt"` 交互模式下是否自动提交首条消息并开始？
3. **未知③**：`code -n <folder>` + `tasks.json runOn:folderOpen` 是否一弹窗即可自动起 claude？信任/自动任务弹窗能否预先消除？
4. URI 投递：`powershell.exe Start-Process "vscode://…"` 能否可靠路由到当前 remote 窗口的扩展宿主？多窗口时落到哪个？

## 5.5 spawn 参数面（实证）

**cwd（会话启动目录）= 窗口的 workspaceFolders[0]，无则 homedir。** 代码：setupPanel 里 `o=realpathSync(workspaceFolders[0]||homedir)` 传给 comms→claude 子进程 cwd。运行时硬证据（readlink /proc/<claude>/cwd 按 exthost 聚合）：每个窗口一个 cwd，窗口内所有会话共享；空 workspace 窗口→`/home/xp`（解释了探针落点）。
→ **cwd 是 per-WINDOW 而非 per-spawn**（`editor.open(session,prompt)` 无 cwd 参数）。要 spawn 进项目 X，必须在以 X 为 workspace 的窗口里 spawn。

参数控制面（native UI / N 路线）：

| 参数 | 怎么设 | 粒度 |
|---|---|---|
| **cwd** | 选/开一个以目标文件夹为 workspace 的窗口 | per-window |
| prompt | `editor.open(session, prompt)` 第 2 参（预填，需注入回车发送） | per-spawn |
| sessionId / resume | `editor.open(sessionId, …)` 第 1 参 | per-spawn |
| autoSend | bridge：focus + SendKeys Enter（仅窗口 focused 时） | per-spawn |
| 新 OS 窗口 | `moveEditorToNewWindow`（**但共享 workspace→同 cwd**）；要不同 cwd 用 `vscode.openFolder(forceNewWindow)` | per-spawn / per-window |
| model / permission-mode / effort / thinking / env / wrapper | 窗口的 `claudeCode.*` 设置 / settings.json | per-window |
| --add-dir 等 | 未经 editor.open 暴露 | — |

**编排实现含义**：`/spawnSession {cwd:X}` 应「找 workspace==X 的 bridge→在其窗口 spawn；无则 `vscode.openFolder(X, forceNewWindow)` 开新窗口、等其 bridge lock 出现再 spawn」。多窗口 spawn 需扩展**安装**（每窗口都有 bridge），dev-host 只在单窗口生效。

## 6. 方法论备注（保留在文末）
- 本会话 Bash 对**大段 minified JS / 含 `.vscode-server` 路径**的 stdout 会被静默/改写（连 `date +%s` 一度返回伪值 `12321321321`）。可靠管线：`node -e` 切片 → `JSON.stringify` 写文件 → Read 工具读。小 stdout（`expr 6*7`→42）忠实。
</content>
