---
name: wsl-windows-commit-exhaustion-crash
description: "用户 Windows 主机 XPU-2 上 VSCode/OneDrive 集体崩溃的根因是 Windows 虚拟内存(commit)耗尽,头号元凶是 vmmemWSL(WSL2 配 memory=200GB)+ 罗技 logioptionsplus 泄漏;排查 WSL/VSCode 崩溃时查 Windows 事件日志 Event 2004"
metadata: 
  node_type: memory
  type: project
  originSessionId: a4516fd1-18e7-4714-bcd5-f946d78409ae
---

用户主机 `XPU-2`(WSL2 开发环境,中文用户 puxu)上,VSCode 会因"OOM"集体崩溃(renderer + 所有 exthost 同时 unresponsive→crashed,连 OneDrive 同期 BEX64 崩)。**2026-06-28 实测根因不是 VSCode 自身、也不是 WSL 内 Linux OOM-killer,而是 Windows 端虚拟内存(commit limit)耗尽**:Windows 事件日志 `System` / Event ID **2004**(Microsoft-Windows-Resource-Exhaustion-Detector)当天触发两次(00:47、11:54,后者在 11:57 崩溃前 3 分钟),点名占用最多虚拟内存的进程:**`vmmemWSL` 占 209–214 GB** + **`logioptionsplus_agent.exe`(罗技 Logi Options+,已知内存泄漏 bug)占 54–58 GB**,合计顶破 Windows commit limit。

配置背景:[.wslconfig](file:///mnt/c/Users/puxu/.wslconfig) 设 `memory = 200GB` + `swap = 32GB`——WSL2 被允许吃到 200GB,崩溃时被 WSL 内负载(~22 个 remote-wsl 工作区的 exthost + 6+ Claude 会话 + copilot-api + 多个 chrome-devtools-mcp watchdog + bun/node MCP server)顶满,在 Windows 侧体现为 vmmemWSL 巨量 commit。

**排查教训(普适)**:① WSL 里的 `free -h` 显示充裕**会骗人**——那是崩溃后重启的快照,崩溃当时 vmmemWSL 才是头号消费者。判 WSL/VSCode 崩溃必查 **Windows 事件日志 Event 2004**(`wevtutil.exe qe System "/q:*[System[Provider[@Name='Microsoft-Windows-Resource-Exhaustion-Detector']]]" /c:8 /rd:true /f:text`),它直接列出耗内存进程。② WSL 模式下 VSCode 的 renderer/main 在 Windows、exthost 在 WSL,崩溃证据分散两端;Windows 端在 `%APPDATA%\Code\logs\<ts>\main.log`(renderer process gone)、WER `C:\ProgramData\Microsoft\Windows\WER\ReportArchive`、Crashpad `…\Code\Crashpad\reports`。③ **从 WSL 调 `powershell.exe` 查 Get-WinEvent 极慢/卡死(.NET 冷启),改用原生 `wevtutil.exe`(秒级)或直接读 WER 的 Report.wer(UTF-16LE,需 iconv 转码)**。④ 崩溃严重到耗尽 commit 时,VSCode 连 Crashpad dump / WER 报告都落不下来——"没有崩溃报告"本身就是资源枯竭的旁证。

**修复杠杆**:下调 .wslconfig `memory`(200GB→64/96GB,改完 `wsl --shutdown`)是根因杠杆;重启/更新/卸载 Logi Options+ 去掉 54GB 泄漏;增大 Windows 页面文件治标;减少 WSL 常驻负载(砍 VSCode 窗口数)是辅助。与 neighbors 多会话开发相关:多 Claude 会话 + 多 remote-wsl 工作区都跑在 WSL 里,是喂大 vmmemWSL 的一部分。
