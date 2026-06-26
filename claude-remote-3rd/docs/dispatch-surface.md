# Dispatch — the CLI-native spawn surface (not a Desktop feature)
# Dispatch —— CLI 原生的会话 spawn 面(不是 Desktop 特性)

> **Source binary:** Claude Code **2.1.181** (`refs/claude-code-claude/app.pretty.js`, local-only / git-ignored). All line numbers reference that pretty-printed file. **[C]** = certain (proven by quoted code), **[I]** = inferred. Verified by three independent reverse-engineering passes (agent-view, `tengu_bg_dispatch*` telemetry, deep-link), cross-checked against the binary.
>
> **所逆二进制:** Claude Code **2.1.181**(`refs/claude-code-claude/app.pretty.js`,本地 only / git-ignored)。所有行号引用该美化文件。**[C]** = 确定(有引用代码坐实),**[I]** = 推断。经三条独立逆向线(agent-view、`tengu_bg_dispatch*` telemetry、deep-link)收敛、对二进制复核。

## TL;DR / 结论先行

"Dispatch" — loosely noted elsewhere as *"message a task from the phone → Desktop spawns a session"* — is **CLI-native and does not require Claude Desktop**. The binary reveals it is actually **two distinct, both-local mechanisms**, neither of which touches the cloud `/v1/sessions` engine that web / Remote Control / Teleport ride. The *only* path that hard-requires Desktop is an unrelated **resume-an-existing-session-in-Desktop** convenience — which does not spawn anything. That resume path is almost certainly the source of the "Desktop spawns a session" misconception.

「Dispatch」——别处含糊记作*「手机派任务 → Desktop spawn 会话」*——其实**CLI 原生、不需要 Claude Desktop**。二进制揭示它是**两套各自独立、都在本地**的机制,且**都不碰** web / Remote Control / Teleport 所骑的云 `/v1/sessions` 引擎。唯一硬依赖 Desktop 的,是一条无关的**「把已存在会话在 Desktop 里 resume」**便利路径——它**根本不 spawn**。那条 resume 路径几乎可以肯定就是「Desktop spawn 会话」这个误解的来源。

## Mechanism 1 — FleetView / `claude agents`: a local background-agent daemon / 本地后台 agent daemon

> **Deep dive:** this section is the orientation summary; the full reverse-engineering of the daemon, worker state machine, IPC, security model, coordinator mode, teammates, and the dormant cloud backend is in [`dispatch-internals.md`](dispatch-internals.md).
>
> **深挖:** 本节是定位摘要;daemon、worker 状态机、IPC、安全模型、coordinator 模式、teammate、休眠云后端的完整逆向见 [`dispatch-internals.md`](dispatch-internals.md)。

This is where the word *dispatch* actually lives in the code (the whole `tengu_bg_dispatch_*` telemetry family). [C]

这才是代码里 *dispatch* 一词真正的战场(整族 `tengu_bg_dispatch_*` telemetry)。[C]

- `claude agents` (aliases: `--bg`, `/background`) opens **FleetView**, a terminal dashboard to "Manage background agents" (`command("agents").description("Manage background agents")`, **app.pretty.js:406541**). Its flag cluster repeatedly says *"sessions dispatched from agent view"* / *"dispatched sessions"*. [C]
- Typing a prompt → `parseDispatch` → `fIo` (**324123**) sends `op: "dispatch"` (**324137**) to a **persistent local daemon over a unix socket**, with a watched-directory JSON-file fallback when the socket is down (324149–324161). [C]
- The daemon spawns each session as a **detached local child process** — the same `claude` binary re-invoked in `--bg-pty-host` mode via `Bun.spawn([... , "--bg-pty-host", ...], { detached: true })` (**341875**). Worker env sets `CLAUDE_BG_BACKEND: "daemon"` (**341889**). [C]
- **The dispatch *transport* only ever spawns local `daemon` workers** (`backend_daemon: true`, **324179**). FleetView *does* contain a **dormant** remote/cloud backend (`backend: "remote"`, **366426**; its source `wVl()` returns `[]`, gated by `vVl() → false`, ~366418–366421, and remote-session actions are no-op'd by `if (ft === "remote" && !vVl()) return;` at **389568**), plus `remote.defaultEnvironmentId` "Default environment ID to use for cloud sessions" and `autoUploadSessions` "Mirror local sessions to claude.ai" settings (**35153**) — but all of it is **disabled in 2.1.181** and is **not on the dispatch transport path**. If no daemon is running the CLI starts one itself on demand (`claude daemon run --origin transient`, **323110**). [C]

- **dispatch 的*传输层*只会 spawn 本地 `daemon` worker**(`backend_daemon: true`,**324179**)。FleetView 里**确实**有一条**休眠的**远端/云后端(`backend: "remote"`,**366426**;其数据源 `wVl()` 返回 `[]`、被 `vVl() → false` 门控,~366418–366421;远端会话动作被 `if (ft === "remote" && !vVl()) return;` 在 **389568** 处 no-op),外加 `remote.defaultEnvironmentId`「Default environment ID to use for cloud sessions」与 `autoUploadSessions`「Mirror local sessions to claude.ai」设置(**35153**)——但这些在 2.1.181 里**全部关闭**,且**不在 dispatch 传输路径上**。daemon 没起时 CLI 会自己按需拉起(`claude daemon run --origin transient`,**323110**)。[C]

The lifecycle/failure telemetry (`_fallback`, `_low_mem`, `_rejected`, `_rescued`, `_sigkill_escalate`, `_stale_drop`, `_watcher_failed`) is all **local process management** — socket-unreachable fallbacks, free-memory gating before spawn, a filesystem watcher on the dispatch dir, SIGTERM→SIGKILL escalation. None of it implies a remote service. [C]

生命周期/失败 telemetry(`_fallback`/`_low_mem`/`_rejected`/`_rescued`/`_sigkill_escalate`/`_stale_drop`/`_watcher_failed`)全是**本地进程管理**——socket 不通的 fallback、spawn 前的空闲内存门控、dispatch 目录的文件 watcher、SIGTERM→SIGKILL 升级。没有一项暗示远端服务。[C]

> Note: `tengu_bg_agent_dispatch` (**263834**) is a *different, narrower* event — it fires from **inside** a running bg worker's intent classifier, recording the agent/intent once; it is telemetry *about the agent inside a dispatched session*, not the dispatch transport. [C]
>
> 注:`tengu_bg_agent_dispatch`(**263834**)是*另一个更窄*的事件——它从**正在运行的 bg worker 内部**的意图分类器发出,只记一次 agent/intent;是*关于被派会话里那个 agent* 的 telemetry,不是 dispatch 传输层。[C]

## Mechanism 2 — `claude-cli://` deep-link: spawn a NEW session from an external URL / 从外部 URL spawn 新会话

This is the closest real match to *"a phone messages a task and a session appears"*. [C]

这才是*「手机派一条任务、冒出一个会话」*最贴近的真实机制。[C]

- The CLI **registers itself as the OS handler for the `claude-cli://` URL scheme** (`"claude-cli"`, **359878**; `Registered claude-cli:// protocol handler`, ~359928). The handler points at the **`claude` binary itself**, not at any app. Disable-able via managed setting `disableDeepLinkRegistration` (34929). [C]
- When a `claude-cli://open?cwd=&repo=&q=<prompt>` URL fires, the OS launches `claude --handle-uri <uri>` → `handleDeepLinkUri` (**400201**), which **spawns a new terminal emulator running a fresh `claude` session**, carrying the prompt as `?q=` → `--prefill` ("Pre-fill the prompt input with text without submitting it", 405782). Failure message: *"Make sure a supported terminal emulator is installed"* — the spawn target is a **terminal + CLI**, never an app. [C]
- **The URL emitter is provider-agnostic and lives outside this binary.** A desktop app, a phone relay, an OS shortcut, or `xdg-open` can all emit the URL. Desktop would be merely *one possible* emitter, **not a runtime dependency**. The phone→trigger transport is not in this (CLI) binary, so its exact shape is [I]. [C for the CLI side]

**URL 的发射端是 provider-agnostic 的、且不在本二进制里。** 桌面 app、手机中转、OS 快捷方式、`xdg-open` 都能发出这个 URL。Desktop 只是*众多可能*的发射端**之一,不是运行时依赖**。手机→触发的传输不在这个(CLI)二进制里,故其确切形态属 [I]。[CLI 侧为 C]

## The one Desktop-required path — and why it's NOT Dispatch / 唯一需要 Desktop 的路——以及它为何不是 Dispatch

The binary's *only* "Claude Desktop is not installed" error (**276185**) sits behind `claude://resume?session=` — note the scheme is **`claude://`** (the **Desktop app's** scheme), distinct from the CLI's **`claude-cli://`**. This path **opens an existing session in the Desktop GUI**. It is a **resume**, not a spawn — it creates no new session and is unrelated to the dispatch mechanisms above. Conflating this resume-in-Desktop path with spawning is what produced the inaccurate "Desktop spawns a session" framing. [C]

二进制里*唯一*的「Claude Desktop is not installed」报错(**276185**)挂在 `claude://resume?session=` 后面——注意 scheme 是 **`claude://`**(**Desktop app** 的协议),区别于 CLI 的 **`claude-cli://`**。这条路是**把一个已存在的会话在 Desktop GUI 里打开**。它是 **resume,不是 spawn**——不创建新会话,与上面两套 dispatch 机制无关。把这条 resume-in-Desktop 路径与 spawn 混淆,正是「Desktop spawn 会话」这个不实表述的由来。[C]

## Where Dispatch sits in the execution-location spectrum / Dispatch 在执行位置谱系中的位置

The execution-location spectrum in [`../README.md`](../README.md) and [`roles.md`](roles.md) is about the **cloud `/v1/sessions` engine** (web / Remote Control / Teleport — varying only by *where the cloud-orchestrated loop/tools run*). **Dispatch belongs to a different axis:** in 2.1.181 it is **local CLI machinery** (a background-agent daemon + an OS deep-link trampoline) for spawning sessions *on this machine*, and the dispatch transport involves **no cloud session record**. (Caveat: FleetView carries a *dormant* remote/cloud backend — see Mechanism 1 — so the surface is build-scoped-local, not local-by-construction-forever.) So Dispatch is not a fourth point on the same cloud-engine spectrum — it is a parallel, local spawn surface. No member of this project impersonates it, because in this build there is no live cloud wire to impersonate: the active surface is a local socket + OS protocol handler. [C, build-scoped to 2.1.181]

[`../README.md`](../README.md) 与 [`roles.md`](roles.md) 里的执行位置谱系讲的是**云 `/v1/sessions` 引擎**(web / Remote Control / Teleport——只随*云编排的 loop/tools 在哪跑*而变)。**Dispatch 属于另一根轴:**在 2.1.181 里它是**本地 CLI 机制**(后台 agent daemon + OS deep-link 跳板),在*本机*上 spawn 会话,dispatch 传输层**不涉及云会话记录**。(注意:FleetView 携带一条*休眠的*远端/云后端——见机制一——故这个面是「构建范围内本地」,而非「构造上永远本地」。)所以 Dispatch 不是同一条云引擎谱系上的第四个点——它是一个并行的、本地的 spawn 面。本项目没有成员冒充它,因为本构建里没有活的云 wire 可冒充:活跃的面是本地 socket + OS 协议处理器。[C,范围限 2.1.181]

## Verified line citations / 已核验行号

| What | `app.pretty.js` line |
|---|---|
| `command("agents").description("Manage background agents")` | 406541 |
| `claude agents` handler `sjf` → `mountFleetView` | 404903–404922 |
| dispatch transport `fIo`, `op: "dispatch"` over socket | 324123, 324137 |
| dispatch success → `tengu_bg_dispatch` (`backend_daemon: true`) | 324179–324180 |
| worker spawn `Bun.spawn([..., "--bg-pty-host"], { detached: true })` | 341875 |
| worker env `CLAUDE_BG_BACKEND: "daemon"` | 341889 |
| daemon ensure / on-demand `claude daemon run --origin transient` | 323088–323118 |
| dormant remote/cloud FleetView backend (`backend:"remote"`, gated off) | 366426, 366418–366421, 389568 |
| `remote.defaultEnvironmentId` "cloud sessions" / `autoUploadSessions` "Mirror … to claude.ai" | 35153 |
| in-worker `tengu_bg_agent_dispatch` (distinct event) | 263834 |
| `claude-cli://` scheme registration | 359878, ~359928 |
| `--handle-uri` entry → `handleDeepLinkUri` | 405684, 400201 |
| deep-link spawn → terminal + `--prefill` | 400139, 405782 |
| Desktop-only **resume** path (`claude://resume`, "not installed") | 276185 |
| `CLAUDE_CODE_ENVIRONMENT_KIND === "bridge"` → `"remote-control"` | 405706 |

## Provenance / 溯源

The `refs/` extraction is local-only / git-ignored (extract with the shared `exp/patch-full-claude-binary/extract-bundle.mjs`). This binary self-reports version `2.1.181` (162 embedded `"2.1.181"` strings). The phone/Desktop URL-emitter side is **not** in this CLI binary and would require reversing the Desktop or mobile app to settle — out of scope here; treated as [I].

`refs/` 提取物本地 only / git-ignored(用共享的 `exp/patch-full-claude-binary/extract-bundle.mjs` 重生)。本二进制自报版本 `2.1.181`(162 处内嵌 `"2.1.181"`)。手机/Desktop 的 URL 发射端**不**在这个 CLI 二进制里,要坐实须逆 Desktop 或手机 app——本处域外、按 [I] 处理。
