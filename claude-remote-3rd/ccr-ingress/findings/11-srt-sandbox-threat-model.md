# SRT 沙箱 与 威胁模型 nuance —— 沙箱挡 agent、挡不住 CCR

> 防御向分析(非 CCR 控制面本身,但直接 qualify B/agent-exec 的威胁面)。基于 `~/refs/claude-code-2.1.181/app.pretty.js`。

## SRT 是什么、何时开

Claude Code 自带 **SRT(sandbox-runtime)**:Linux 用 **bwrap(bubblewrap)+ seccomp**、macOS 用 sandbox profile,限制 worker 内**工具命令**的:
- **网络**:域 allow/deny + HTTP/SOCKS 代理 + 可选 TLS 终止(MITM)(`D7c` schema)。
- **文件系统**:`denyRead`/`allowRead`/`allowWrite`/`denyWrite` 路径(`P7c` schema)。

**激活**:`sandbox.enabled` 设置(`isSandboxEnabledInSettings`/`isSandboxingEnabled`,L129099/133798)。**opt-in**——默认不开;不开时 `failIfUnavailable:false` → 仅 warning、**命令跑在沙箱外**。开时 `autoAllowBashIfSandboxed` 可让 Bash 免许可(因被沙箱contained)。`allowUnsandboxedCommands:false` 可禁掉 `dangerouslyDisableSandbox` 逃逸参数(强制全沙箱)。

## 关键 nuance:agent Bash 走沙箱,CCR 的 bash_command 绕过

| 执行路径 | 是否 wrapWithSandbox | 字节 |
|---|---|---|
| **agent 的 Bash 工具** | **是**(沙箱开时)`await Ko.wrapWithSandbox(y, …)` | L168631 |
| **CCR 的 `bash_command`(B)**(`L2f`/runHeadlessBashCommand) | **否** —— `{file:"/bin/sh", args:["-c", t]}` 直 spawn,无任何 wrap | L402130 |

`bash_command` 的 schema 也明说 *"Trust model matches the local TUI `!cmd` path (no sandbox…)"*——即它走「用户直接命令」语义、**设计上就不沙箱**,即便 `sandbox.enabled`。

## 对威胁模型的意义

- **SRT 是给「agent/模型自己的工具跑偏」兜底的**(限网络外泄、限文件读写),**不是给「ingress 冒充者」兜底的**:
  - 沙箱开 → **agent 的 Bash / 经 D 的工具 MITM / mcp_call 驱动 agent 工具** = **受限**(网络/文件系统门)。这确实压缩了「经 agent 路径」的危害面。
  - 但 **CCR 的 `bash_command`(B)绕过沙箱** → **无限制宿主机 exec 照旧**。
- 故 SRT **不改变核心结论**:掌控 ingress = 完全拥有 worker(B 这条直通道不受沙箱约束)。沙箱是「纵深防御之一层、针对模型侧」,而非「针对 CCR 的边界」——**针对 CCR 的边界仍只有『谁能成为 ingress』(TLS 信任链)**。
- 实务提示:即便管理员开了 `sandbox.enabled`(以防 agent 误操作外泄),也**挡不住**能当上 ingress 的一方经 `bash_command` 直取宿主机。

## 附:沙箱也用于 env 擦洗

bwrap 还被用于 **subprocess env scrubbing/isolation**(`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`,L90484):即便不开完整沙箱,bwrap 也可擦子进程环境(隔离敏感 env)。与 `update_environment_variables` 白名单(findings/10)同属「限制注入面」的纵深防御。
