# auto-vsc-bridge

把单个 VS Code 窗口暴露成一个本机自动化端点的扩展。

任意本地自动化（Claude Code 会话、脚本、MCP）都能用它（a）驱动**那个具体窗口**的 VS Code 命令面，（b）在其中**拉起并操作 Claude Code 会话**。能力来自「身处扩展宿主」：`vscode.commands.executeCommand` 触达全部命令，且 Claude 会话子进程在同进程内可达（stdin 注入）。

> English：见 [README.en.md](README.en.md)。设计与完整能力面（handle 模型、事件、T1/T2/T3）见 [DESIGN.md](DESIGN.md)；对抗复审综合见 [REVIEW.md](REVIEW.md)。本文档描述**当前 `/rpc` 接口**。

## 工作原理

- 在**每个窗口的扩展宿主**里运行（`onStartupFinished`）。
- 开一个鉴权的 **localhost HTTP** 端点（`127.0.0.1:<随机端口>`）。
- 经 lockfile `~/.claude/auto-vsc-bridge/<port>.lock`（`0600`）广告自己：

  ```json
  {"port":51234,"token":"…","windowId":"…","exthostPid":3780862,
   "workspaceFolders":["/home/xp/src/neighbors"],"ideName":"Visual Studio Code",
   "remoteName":"wsl","focused":true}
  ```

  放 `~/.claude/` 是为了**跨进程被外部客户端发现**：扩展自己的数据目录（`globalStorageUri`）是 VS Code 内部路径、随 remote/桌面/发行版变化、外部不可预测；`~/.claude/` 稳定且**沿用 Claude Code 自身 IDE 锁约定**（`~/.claude/ide/<port>.lock`），CC 会话客户端零配置即可发现。（锁目录可配置化为**计划项**。）

跨平台：TCP localhost + token，无 OS 特定传输。唯一平台相关的是**键盘回落**（`/pressEnter`，Windows SendKeys）；主路径（stdin 注入）是纯 Node。

### 怎么知道「我是哪个窗口」

Claude 会话**没有** env 变量绑定到窗口，且 Claude 自己的 IDE 锁（`~/.claude/ide/<port>.lock`）带的是**共享的** server-main pid，只能按 workspace 区分。可靠键是**扩展宿主 pid**（每窗口唯一）。本扩展的 `process.pid` 就是它；会话沿自己的进程祖先链找到第一个 `--type=extensionHost` 祖先，再按 `exthostPid` 匹配 lockfile，即可无歧义自我定位。

### 消息怎么投递（send 机制）

Claude 原生标签页对注入的 prompt 只**预填**（webview 调 `setInputText`，不提交）。两条投递路径：

1. **stdin 注入 —— 主路径、无键盘**（`deliver:"inject"`）。Claude 扩展把每个会话作为 `claude --input-format stream-json …` 经一次 call-time `child_process.spawn` 拉起，其 stdin 是管道。本扩展在**同 Node 进程**里，故 monkey-patch `spawn`（防御式：始终透传，只**观察** `native-binary/claude` 会话子进程）以拿到该 stdin，写入与 webview 完全一致的 stream-json user 消息。无键盘、无前台。原生 UI 会反映出来，因为子进程带 `--replay-user-messages`。送达经 transcript **核验**（cwd 作用域的内容匹配 —— SDK 会重写 message uuid），并产出新会话的 **sessionId** 句柄。
   - 关联是确定性的：spawn 串行化、捕获按 **cwd** 匹配本次调用、歧义（>1 候选）**显式失败**而非猜测 —— prompt 绝不落到错误（或人类正在用）的会话。

2. **键盘 —— 回落**（`deliver:"keys"`）。预填 + 聚焦 + Windows SendKeys 回车，仅在窗口 focused 时触发，经 transcript 核验。stdin 捕获不可用时启用。

会话的 **cwd** = 其窗口的首个 workspace 文件夹。要 spawn 进项目 X，就在以 X 为 workspace 的窗口里 spawn。

## RPC 接口

统一入口 **`POST /rpc`**，体 `{ method, params }`。鉴权头 `x-bridge-token: <token>`（取自 lockfile），绑定 127.0.0.1。

封套：`{ ok:true, result }` 或 `{ ok:false, error, code }`。`ok` 表示 RPC **已派发** —— 动作类方法的**效果**在 `result.status` / `result.delivered` 里（**别从 `ok` 推断效果**）。错误 `code` 闭枚举：`unauthorized · unknown_method · bad_params · command_failed · session_not_found · capture_unavailable · replay_unavailable · forbidden · internal`。

| method | params | result |
|---|---|---|
| `info` | — | `{ version, claudeExtension:{sessionCapture}, window:{…}, methods:{…schema} }`（自描述） |
| `command.exec` | `{ command, args? }` | `executeCommand(...)`；args 编组（`{$uri}`/`{$range}`/`{$position}` → vscode 类型） |
| `command.list` | `{ filter? }` | `{ commands[], total, truncated }` |
| `window.whoami` | — | `{ windowId, exthostPid, workspaceFolders, focused, captureCapable }` |
| `window.state` | — | `{ focused, activeEditor, tabs[] }` |
| `session.spawn` | `{ prompt\|promptFile, deliver?, newWindow?, cwd?, sessionId? }` | `{ handle, sessionId?, pid, status }` |
| `session.send` | `{ handle, text }` | `{ handle, status, delivered, sessionId }` —— 追加一轮（stdin） |
| `session.list` | — | `{ sessions:[{ handle, pid, cwd, sessionId, via, alive }] }` |
| `session.get` | `{ handle }` | 解析一个 handle |

**会话 handle 模型**：`session.spawn` 铸造稳定不透明 `handle`；`sessionId`（transcript 名）是**晚绑定**（首次发送后才存在）且可空；`pid` 是属性、非键。所有 `session.*` 一律按 `handle` 寻址。

**`deliver`**（`session.spawn`）：`"inject"`（默认，无键盘 stdin）· `"keys"`（预填+回车，需窗口 focused）· `false`（仅预填）。捕获不可用时 `inject` 自动降级为 `keys`。

**投递 `status`**：`delivered`（已发+核验）· `sent_unverified` · `prefilled` · `not_focused` · `capture_unavailable` · `capture_timeout` · `capture_ambiguous` · `replay_unavailable` · `inject_error`。`delivered` 时 `sessionId` 即该会话 transcript id。

`promptFile` **限定在窗口 workspace 内**（越界拒绝）。

> **旧端点**（`/whoami`、`/exec`、`/spawnInject`、`/spawnSession`、`/pressEnter`）作为同一逻辑的薄 shim 保留，供客户端迁移期使用；**优先用 `/rpc`**。

## 安全模型

- 127.0.0.1 + 每窗口随机端口 + **强制 token**（timing-safe 比较），lockfile `0600`、目录 `0700`。
- 信任边界 = **同 UID**：能读 lockfile 的同用户进程即可驱动 bridge —— 与 `~/.ssh`、`~/.aws`、`~/.claude/.credentials.json`、shell history、ptrace 是**同一条边界**。bridge 刻意**不超出**同 UID 本就能拿到的能力：
  - `promptFile` 及一切取路径的方法**限定在 workspace 根内**（realpath；防 `../`/符号链接），不做新的「任意读」原语。
  - 请求/头超时 + 超大 body 拆连接；对外只回泛化错误（不漏 stack）。
- 强力方法（`command.exec`、`session.send`）受设置 **`auto-vsc-bridge.dangerousMethods`**（默认开）门控 —— 设 `false` 走最小权限。`command.exec`（任意命令）与 stdin 注入（任意输入喂给有工具权的 agent）很强：**勿把端口暴露出 loopback**；客户端发敏感内容前应先 `window.whoami` 核对身份（防同 UID 植入假锁钓鱼）。
- spawn monkey-patch 严格防御（始终透传，只观察 Claude 会话子进程），**deactivate 时还原**（且仅当仍是我们的 wrapper 才还原，不 clobber 外部 wrapper）；捕获表有界。它耦合 Claude 扩展内部（spawn 形态、stream-json 帧）→ Claude 升级若破坏捕获则降级，`captureCapable` 上报、客户端回落键盘路径。

### 已知局限（X1）

同窗口、同 cwd 的**人类/恢复**会话，若其子进程在我们 `editor.open` 之后 >~150ms 才 spawn，可能滑过捕获的 settle 窗口被误注入。bulletproof 的 per-spawn 关联**不可得**（实测 `editor.open(sessionId)` 不把该 id 落到子进程 argv）。编排用例（程序化新开专用窗口）下不触发。详见 [REVIEW.md](REVIEW.md)。

## 安装（开发）

零依赖（Node 内置 + `vscode` API），无构建步骤。

```bash
# 打包并装进运行中的 VS Code server，然后 reload 或开新窗口
npx --yes @vscode/vsce package --no-dependencies --allow-missing-repository -o auto-vsc-bridge-0.0.1.vsix
"$(ls ~/.vscode-server/bin/*/bin/remote-cli/code | head -1)" --install-extension auto-vsc-bridge-0.0.1.vsix --force
```

安装会让 bridge **在所有已开窗口里即时激活**（无需 reload）；新窗口自动加载。迭代开发可打开本文件夹按 **F5**（Run Extension）起一个扩展开发宿主，无需安装。

> ⚠️ reload 一个窗口会重启其中的 Claude 会话 —— 在你不依赖的窗口里测。
> ⚠️ 已开窗口保留其**已加载的旧代码**直到 reload；新窗口才拿到新代码。

## 局限

- 够不到**别的扩展**的 webview 内部（沙箱）；只能经命令 / 会话子进程驱动。
- stdin 注入路径耦合 Claude 扩展（spawn 捕获、stream-json 帧）及 `--replay-user-messages`（UI 反映）；靠能力探测优雅降级到键盘路径。
- `session.interrupt/read/close`、`GET /events`（jsonl 监听）、可配置 lockDir 为**计划项** —— 见 [DESIGN.md](DESIGN.md)。
