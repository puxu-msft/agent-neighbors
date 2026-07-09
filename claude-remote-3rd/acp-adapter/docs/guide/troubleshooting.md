# Troubleshooting / 故障排查

**Purpose:** a scannable symptom → cause → fix index for the failures you actually hit running the agent/server — every quoted string is the real message from source (fail-closed startup errors, the drift warning, the shim contradiction, the billed-scenario SKIP). / **目的：** 一份可速查的「症状 → 原因 → 修复」索引，覆盖你实际会遇到的失败；每条引用的字符串都是源码里的真实消息（fail-closed 启动错误、漂移警告、shim 矛盾、billed 场景的 SKIP）。

> Convention: startup fail-closed errors print to **stderr** and exit **2**; the drift line is a **warning** (never fatal, never on the ACP wire). None of these ever corrupt the ACP stdout channel. / 约定：启动 fail-closed 错误打到 **stderr** 并以 **2** 退出；漂移那行是**警告**（绝不致命、绝不上 ACP 线）。它们都不会污染 ACP 的 stdout 通道。

## Quick index / 速查表

| Symptom (real text) / 症状（真实文本） | Cause / 原因 | Jump / 跳转 |
|---|---|---|
| Turns fail immediately, `claude` login/auth error | `claude` not logged in / not on `PATH` | [§1](#1-claude-not-logged-in--not-on-path--claude-未登录--不在-path) |
| `[claude-acp] running against claude … golden fixtures were captured on 2.1.175` | build drift vs pinned fixtures | [§2](#2-build-drift-warning--构建漂移警告) |
| `[claude-acp] refusing to start server: server mode requires …` (exit 2) | server config fail-closed | [§3](#3-server-startup-exits-2-fail-closed--服务器启动退出-2fail-closed) |
| `403` + `origin not allowed: …` | Origin allowlist reject | [§4](#4-origin-rejected-in-server-mode--服务器模式-origin-被拒) |
| `refusing to start … telemetry misconfigured: telemetry … must be https://` | telemetry endpoint fail-closed | [§5](#5-telemetry-misconfig-fail-closed--遥测配置错误-fail-closed) |
| `CLAUDE_ACP_SHIM_CAPTURE=frames requires CLAUDE_ACP_SHIM_OUT …` (throw) | shim capture with no sink | [§6](#6-shim-not-capturing--fail-closed--shim-不抓取--fail-closed) |
| Orphan `claude` processes pile up on WSL after editor closes | connection close not exiting | [§7](#7-orphan-subprocesses-on-wsl--disconnect--wsl--断连时的孤儿子进程) |
| `SHIM-E2E-SKIP — billed real-claude gate …` | real-claude scenario gate | [§8](#8-real-claude-scenario-gates-skip-is-not-a-failure--真机场景门skip-不是失败) |

---

## 1. `claude` not logged in / not on `PATH` / `claude` 未登录 / 不在 `PATH`

**Symptom:** every turn fails at startup — the ACP client shows the prompt settling with an error instead of a model reply. The Local-SDK backend spawns the real `claude` binary in-process; if that binary can't launch or can't authenticate, the turn cannot run. / **症状：** 每一轮都在启动时失败——ACP 客户端看到 prompt 以错误结算,而非模型回复。Local-SDK 后端在进程内拉起真实 `claude` 二进制;若它无法启动或无法鉴权,该轮就跑不起来。

**Cause:** the adapter does **not** carry Anthropic credentials of its own — it defers to the local `claude` CLI's own login (`src/agent.ts`: "No ACP auth scheme: the local Claude CLI handles its own login"; `authenticate()` is a no-op). So a not-logged-in or not-on-`PATH` `claude` surfaces as a spawn/first-turn failure from the underlying CLI/SDK, not as an adapter-emitted error string. / **原因：** 适配器**自身不**携带 Anthropic 凭证——它交给本地 `claude` CLI 自己登录(`src/agent.ts`：「No ACP auth scheme: the local Claude CLI handles its own login」;`authenticate()` 是空操作)。因此未登录、或不在 `PATH` 上的 `claude`,会以底层 CLI/SDK 的 spawn/首轮失败呈现,而不是适配器自己发出的错误串。

**Fix:** / **修复：**

```sh
# 1. confirm the binary is reachable on this shell's PATH / 确认二进制在本 shell 的 PATH 上
claude --version        # e.g. "2.1.175 (Claude Code)"; command-not-found → fix PATH
# 2. log in if turns report an auth error / 若轮次报鉴权错误则登录
claude                  # runs the CLI's own login flow
```

- The editor spawns the agent with **its** environment, not your interactive shell's — if `claude` works in your terminal but not from the editor, the editor's `PATH` (or `CLAUDE_CONFIG_DIR`) differs. Set them explicitly in the client config's `env`. / 编辑器用**它自己**的环境派生 agent，而非你的交互 shell——若 `claude` 在终端能用但从编辑器不能，是编辑器的 `PATH`（或 `CLAUDE_CONFIG_DIR`）不同。在客户端配置的 `env` 里显式设置。
- Per-session config-dir isolation (`CLAUDE_ACP_SESSION_CONFIG_DIR_BASE`, server mode) gives each session its own `CLAUDE_CONFIG_DIR = <base>/<sessionId>` — a fresh dir has **no** credentials, so copy them in (as the scenarios do: `cp ~/.claude/.credentials.json "$ISO/"`). / 逐会话 config-dir 隔离（服务器模式的 `CLAUDE_ACP_SESSION_CONFIG_DIR_BASE`）给每个会话独立的 `CLAUDE_CONFIG_DIR = <base>/<sessionId>`——新目录**没有**凭证，需拷入（如 scenarios 所做：`cp ~/.claude/.credentials.json "$ISO/"`）。

## 2. Build-drift warning / 构建漂移警告

**Symptom (stderr, once per process):** / **症状（stderr，每进程一次）：**

```text
[claude-acp] running against claude 2.1.200, but golden fixtures were captured on 2.1.175; mapping fidelity is unverified for this build — re-run the drift suite (see README).
```

**Cause:** the SDK-message→ACP mapping is a **fork** pinned to one `claude` build — `FIXTURE_CLAUDE_BUILD = "2.1.175"` in [`src/version.ts`](../../src/version.ts). At runtime the agent reads the live build from the `system:init` message (`claudeBuildFromInit`) and calls `isBuildDrift(detected)`, which is true when `detected !== FIXTURE_CLAUDE_BUILD`. On drift it emits `driftWarning(detected)` **once** to stderr (`warnedDrift` latch in `src/driver/local-sdk.ts`). A newer/older `claude` may have drifted the SDK-message shapes, so the mapping *could* silently degrade — this is the tax of forking. / **原因：** SDK-message→ACP 映射是一个**钉在某个 `claude` 构建上的 fork**——[`src/version.ts`](../../src/version.ts) 里 `FIXTURE_CLAUDE_BUILD = "2.1.175"`。运行时 agent 从 `system:init` 消息读取运行时构建（`claudeBuildFromInit`）并调用 `isBuildDrift(detected)`，当 `detected !== FIXTURE_CLAUDE_BUILD` 时为真。漂移时向 stderr 打**一次** `driftWarning(detected)`（`src/driver/local-sdk.ts` 里的 `warnedDrift` 闩）。更新/更旧的 `claude` 可能已让 SDK-message 形状漂移，映射*可能*悄悄退化——这是 fork 的代价。

**It is a warning, not an error.** The agent keeps running; the mapping usually still holds across a minor bump. It is a prompt to re-verify, not a stop. / **它是警告、不是错误。** agent 照常运行；小版本更新时映射通常仍成立。它是要你去再验证的提示，而非中止。

**Fix — re-anchor to the running build (maintainer task):** / **修复——重新锚定到运行时构建（维护者任务）：**

```sh
bun test/fixtures/capture.ts   # re-capture the golden corpus against the current claude
# then update FIXTURE_CLAUDE_BUILD in src/version.ts to the new build, and:
bun test                       # green = mapping still holds; failures localize the drift
```

Re-capture drives the **stock** adapter in the git-ignored `refs/` RE checkout, so it isn't reproducible from a published package — see the README *Neutral-client compatibility & drift* section. / 重新采集会在被 git 忽略的 `refs/` RE 检出中驱动**官方**适配器，因此无法从已发布的包里复现——见 README 的 *Neutral-client compatibility & drift* 一节。

## 3. Server startup exits 2 (fail-closed) / 服务器启动退出 2（fail-closed）

Server mode validates its config at startup and **refuses to boot** on an unsafe/unusable combination ([`src/config.ts`](../../src/config.ts) `serverConfigError`, surfaced by `src/frontend/server.ts` as `[claude-acp] refusing to start server: <reason>` + `process.exit(2)`). The three reasons, verbatim: / 服务器模式在启动时校验配置，遇到不安全/不可用的组合就**拒绝启动**（[`src/config.ts`](../../src/config.ts) 的 `serverConfigError`，由 `src/frontend/server.ts` 以 `[claude-acp] refusing to start server: <reason>` + `process.exit(2)` 暴露）。三种原因，原文如下：

### 3a. Missing / invalid PORT / 缺失 / 非法 PORT

```text
server mode requires a valid CLAUDE_ACP_PORT (got unset)
```

(`got unset` when absent; otherwise `got <value>`. Valid = integer `1..65535`.) **Fix:** `CLAUDE_ACP_PORT=8788`. / （缺失时 `got unset`，否则 `got <value>`。合法 = 整数 `1..65535`。）**修复：** `CLAUDE_ACP_PORT=8788`。

### 3b. Missing AUTH_TOKEN / 缺失 AUTH_TOKEN

```text
server mode requires CLAUDE_ACP_AUTH_TOKEN (an unauthenticated port drives real claude tool execution); set the token, or CLAUDE_ACP_ALLOW_NO_AUTH=1 to bypass on a trusted network
```

**Fix:** set a token — `CLAUDE_ACP_AUTH_TOKEN=$(openssl rand -hex 32)` — or, only on a trusted loopback bind, `CLAUDE_ACP_ALLOW_NO_AUTH=1`. / **修复：** 设 token——`CLAUDE_ACP_AUTH_TOKEN=$(openssl rand -hex 32)`——或仅在可信回环绑定上设 `CLAUDE_ACP_ALLOW_NO_AUTH=1`。

### 3c. Non-loopback bind without a token / 非回环绑定且无 token

```text
a non-loopback bind without a bearer token is a browser-reachable code-execution surface; set CLAUDE_ACP_AUTH_TOKEN (and front with a reverse proxy + wss://)
```

This one **`ALLOW_NO_AUTH` does not lift** — a non-loopback `CLAUDE_ACP_HOST` always requires a token. **Fix:** set `CLAUDE_ACP_AUTH_TOKEN`, keep the raw port on loopback, and front it with a reverse proxy terminating `wss://`. See [Server mode](server-mode.md) + [Security & operations](security-and-operations.md). / 这条 **`ALLOW_NO_AUTH` 放宽不了**——非回环 `CLAUDE_ACP_HOST` 永远要 token。**修复：** 设 `CLAUDE_ACP_AUTH_TOKEN`，裸端口留在回环，用反向代理终结 `wss://` 前置。见 [Server mode](server-mode.md) 与 [Security & operations](security-and-operations.md)。

## 4. Origin rejected in server mode / 服务器模式 Origin 被拒

**Symptom:** a browser-based client gets HTTP `403`; the stderr / close reason is: / **症状：** 基于浏览器的客户端收到 HTTP `403`；stderr/关闭原因是：

```text
origin not allowed: https://evil.example
```

**Cause:** `CLAUDE_ACP_ALLOWED_ORIGINS` is a DNS-rebinding defense ([`src/server/auth.ts`](../../src/server/auth.ts) `checkOrigin`). A browser attaches an `Origin` header; a request whose `Origin` is **present but not in the allowlist** is rejected `403`. A non-browser client (Zed, curl, the SDK) sends **no** `Origin` and always passes this gate — for them the bearer token is the real guard. / **原因：** `CLAUDE_ACP_ALLOWED_ORIGINS` 是防 DNS 重绑定（[`src/server/auth.ts`](../../src/server/auth.ts) 的 `checkOrigin`）。浏览器会带 `Origin` 头；`Origin` **存在但不在白名单**的请求被 `403` 拒。非浏览器客户端（Zed、curl、SDK）**不带** `Origin`，总是通过此门——对它们 bearer token 才是真正的守卫。

**Fix:** add the client's exact origin to the comma-separated list: `CLAUDE_ACP_ALLOWED_ORIGINS=https://editor.example,https://ide.example`. / **修复：** 把客户端的确切 origin 加进逗号分隔的列表：`CLAUDE_ACP_ALLOWED_ORIGINS=https://editor.example,https://ide.example`。

> **Note — Host is NOT enforced.** The `Host` header is captured by the auth layer (`AuthHeaders.host`) for a *future* Host allowlist but is **not yet checked** — the allowlist is **Origin-only** today (`src/server/auth.ts`: "`host` is captured … but is NOT yet enforced"). Don't rely on Host filtering. / **注意——Host 未被强制。** `Host` 头被鉴权层捕获（`AuthHeaders.host`）留作*未来*的 Host 白名单，但**尚未检查**——白名单当前**只针对 Origin**。别依赖 Host 过滤。

## 5. Telemetry misconfig fail-closed / 遥测配置错误 fail-closed

When telemetry is **enabled for this transport** and its endpoint is present-but-invalid, startup fails closed ([`src/pipeline/config.ts`](../../src/pipeline/config.ts) `telemetryConfigError`; prefixed `[claude-acp] refusing to start[ server]: telemetry misconfigured: <reason>` + exit 2). Two reasons (`<envName>` = `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT` for the `otlp` sink, `CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT` for `http`): / 当遥测**对该传输启用**、且端点存在但非法时，启动 fail-closed（[`src/pipeline/config.ts`](../../src/pipeline/config.ts) 的 `telemetryConfigError`；前缀 `[claude-acp] refusing to start[ server]: telemetry misconfigured: <reason>` + 退出 2）。两种原因（`<envName>` = `otlp` sink 用 `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT`，`http` 用 `CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT`）：

### 5a. Endpoint is not a valid URL / 端点不是合法 URL

```text
telemetry CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT is not a valid URL: not-a-url
```

**Fix:** give a full URL, e.g. `https://collector.example:4318`. / **修复：** 给完整 URL，如 `https://collector.example:4318`。

### 5b. Cleartext endpoint without opt-in / 明文端点未显式放行

```text
telemetry CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT must be https:// (got http://collector.local:4318); set CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE=1 to permit cleartext on a trusted network
```

**Fix:** use an `https://` endpoint, or — only on a trusted network — `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE=1`. / **修复：** 用 `https://` 端点，或仅在可信网络上设 `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE=1`。

> **Not an error:** a config with **no endpoint at all** is telemetry *off*, not misconfigured — a bare `server`/stdio with no `CLAUDE_ACP_TELEMETRY_*_ENDPOINT` boots telemetry-free. The operator opts in by *setting* an endpoint; only then is it validated. See [Telemetry](telemetry.md). / **不是错误：** **完全没有端点**的配置是遥测*关闭*、非配置错误——没有 `CLAUDE_ACP_TELEMETRY_*_ENDPOINT` 的裸 `server`/stdio 会 telemetry-free 启动。operator 通过*设置*端点选择启用；只有那时才校验。见 [Telemetry](telemetry.md)。

## 6. Shim not capturing / fail-closed / Shim 不抓取 / fail-closed

### 6a. Capture requested with nowhere to write / 请求抓取但无处可写

**Symptom:** the process throws at config parse: / **症状：** 进程在解析配置时抛出：

```text
CLAUDE_ACP_SHIM_CAPTURE=frames requires CLAUDE_ACP_SHIM_OUT (nowhere to write captured frames)
```

**Cause:** `CLAUDE_ACP_SHIM_CAPTURE=frames` turns on content-bearing capture, but with no `CLAUDE_ACP_SHIM_OUT` there is nowhere to write it — rejected loudly rather than silently degraded ([`src/shim/config.ts`](../../src/shim/config.ts), `ShimConfigError`, security default D6). **Fix:** set `CLAUDE_ACP_SHIM_OUT=/path/to/tap.jsonl` (or drop `_CAPTURE` back to metadata-only). / **原因：** `CLAUDE_ACP_SHIM_CAPTURE=frames` 打开含内容抓取，但没有 `CLAUDE_ACP_SHIM_OUT` 就无处写——大声拒绝而非静默退化（[`src/shim/config.ts`](../../src/shim/config.ts)，`ShimConfigError`，安全默认 D6）。**修复：** 设 `CLAUDE_ACP_SHIM_OUT=/path/to/tap.jsonl`（或把 `_CAPTURE` 退回仅元数据）。

### 6b. Shim silently not tapping / shim 悄悄没在抓

**Symptom:** no frames appear even with no error. **Cause:** the tap has to be *wired*, and `CLAUDE_ACP_SHIM_CAPTURE` alone does not wire it — it only gates *content*. There are two wirings: / **症状：** 无报错但也没有帧。**原因：** 抓取必须先*接线*，光有 `CLAUDE_ACP_SHIM_CAPTURE` 不接线——它只是*内容*的门。两种接线：

- **Hybrid (in-process):** set `CLAUDE_ACP_SHIM=on` (`on` is the only accepted token — no `1`/`true`/`FRAMES` truthiness). Without it the tap is `off` and byte-identical to today. / **混合（进程内）：** 设 `CLAUDE_ACP_SHIM=on`（`on` 是唯一被接受的令牌——没有 `1`/`true`/`FRAMES` 之类模糊真值）。不设则抓取为 `off`、与今日字节一致。
- **Standalone bin:** point `CLAUDE_CODE_EXECUTABLE` at `bin/claude-acp-shim`; it taps the same wire out-of-process (for governing a *stock* adapter). / **独立 bin：** 把 `CLAUDE_CODE_EXECUTABLE` 指向 `bin/claude-acp-shim`；它在进程外抓取同一条线（用于治理**官方**适配器）。

**Fix:** enable exactly one wiring; then `CLAUDE_ACP_SHIM_CAPTURE=frames` + `_OUT` for content, or leave capture off for metadata-only. See [Below-SDK tap](below-sdk-tap.md). / **修复：** 只启用一种接线；再用 `CLAUDE_ACP_SHIM_CAPTURE=frames` + `_OUT` 抓内容，或让抓取关闭只留元数据。见 [Below-SDK tap](below-sdk-tap.md)。

## 7. Orphan subprocesses on WSL / disconnect / WSL / 断连时的孤儿子进程

**Symptom:** after an editor closes or a client disconnects, `claude` subprocesses linger; over many reconnects they accumulate until WSL exhausts memory. / **症状：** 编辑器关闭或客户端断连后，`claude` 子进程滞留；多次重连后不断累积，直到 WSL 内存耗尽。

**Cause & the built-in guard:** in **agent (stdio)** mode, `process.stdin.resume()` keeps the event loop alive forever, so without an explicit exit the process (and its `claude` child) never dies. [`src/frontend/stdio.ts`](../../src/frontend/stdio.ts) wires **exit-on-disconnect**: `connection.closed.then(shutdown)` plus `SIGTERM`/`SIGINT` handlers → `process.exit(0)`; `serve()` disposes the session first. / **原因与内建守卫：** 在 **agent（stdio）** 模式下，`process.stdin.resume()` 让事件循环永远存活，因此若不显式退出，进程（及其 `claude` 子进程）永不消亡。[`src/frontend/stdio.ts`](../../src/frontend/stdio.ts) 接了 **exit-on-disconnect**：`connection.closed.then(shutdown)` 加 `SIGTERM`/`SIGINT` 处理器 → `process.exit(0)`；`serve()` 先销毁会话。

**What to check if orphans still appear:** / **若仍出现孤儿，检查：**

- **Agent mode:** confirm the client actually closes stdin/the connection on exit (a client that hard-kills without EOF may strand the child — the SDK should still SIGTERM). `ps aux | grep claude` after closing the editor should show none. / **Agent 模式：** 确认客户端退出时真的关闭了 stdin/连接（硬杀而不发 EOF 的客户端可能遗留子进程——SDK 仍应 SIGTERM）。关闭编辑器后 `ps aux | grep claude` 应无残留。
- **Server mode:** process count is bounded structurally, not by disconnect — `CLAUDE_ACP_MAX_SESSIONS` (default `8`) LRU-evicts at capacity and `CLAUDE_ACP_SESSION_IDLE_TTL_MS` (default 30 min) tears down idle sessions. If subprocesses grow past `MAX_SESSIONS`, that's a bug; check idle TTL isn't `0` (disabled). / **Server 模式：** 进程数由结构界定、非靠断连——`CLAUDE_ACP_MAX_SESSIONS`（默认 `8`）满载 LRU 驱逐，`CLAUDE_ACP_SESSION_IDLE_TTL_MS`（默认 30 分钟）拆除空闲会话。若子进程涨过 `MAX_SESSIONS` 就是 bug；检查 idle TTL 不是 `0`（禁用）。
- **Standalone shim:** `bin/claude-acp-shim` reaps its own child (SIGTERM/SIGINT/SIGHUP forwarded, exit-on-child-exit, stdin-EOF = shutdown). / **独立 shim：** `bin/claude-acp-shim` 回收自己的子进程（转发 SIGTERM/SIGINT/SIGHUP、随子退出而退出、stdin-EOF = 关停）。

Background on this WSL failure lineage: [Security & operations](security-and-operations.md) + [Server mode](server-mode.md) (session pool). / 此 WSL 失败谱系的背景：[Security & operations](security-and-operations.md) 与 [Server mode](server-mode.md)（会话池）。

## 8. Real-claude billed gates ("a skip is not a failure") / 真机 billed 门（"跳过不是失败"）

**Symptom:** a billed real-`claude` gate does not actually run yet the run exits 0 — e.g. the **billed stage** of Gate A/B is reported *skipped* (`bun test` shows `Gate A / stage 3 — real claude turn (billed, RC_E2E_BILL=1)` as skipped when `RC_E2E_BILL` is unset), or a `scenarios/*.ts` gate you never opted into. / **症状：** 一个 billed 真 `claude` 门实际没跑，但退出码却是 0——例如 Gate A/B 的 **billed 阶段**被报告为*跳过*（未设 `RC_E2E_BILL` 时 `bun test` 会把 `Gate A / stage 3 — real claude turn (billed, RC_E2E_BILL=1)` 标为 skipped），或一个你没主动选择的 `scenarios/*.ts` 门。

**Cause:** billed coverage is **opt-in**. The deterministic/free E2E lives in `bun test` (Gate A [`test/smoke.test.ts`](../../test/smoke.test.ts), Gate B [`test/ma-e2e.test.ts`](../../test/ma-e2e.test.ts)); their **real-claude tails** are `it.skipIf(!BILL)` and run only under `RC_E2E_BILL=1` (they spend money + spawn a real `claude`). The manual `scenarios/*.ts` gates are billed too and **NOT in CI** (see [`scenarios/README.md`](../../scenarios/README.md)). So **exit code alone is NOT a pass signal**: a skipped billed stage also exits 0. A pass shows the billed stage actually executed (its assertions ran), not just exit 0. / **原因：** billed 覆盖**需主动选择**。确定性/免费的 E2E 在 `bun test` 中（Gate A [`test/smoke.test.ts`](../../test/smoke.test.ts)、Gate B [`test/ma-e2e.test.ts`](../../test/ma-e2e.test.ts)）；它们的**真 claude 尾**是 `it.skipIf(!BILL)`，只在 `RC_E2E_BILL=1` 下跑（花钱 + 起真 `claude`）。手动的 `scenarios/*.ts` 门同样 billed 且**不进 CI**（见 [`scenarios/README.md`](../../scenarios/README.md)）。所以**光看退出码不是通过信号**：被跳过的 billed 阶段也退出 0。通过意味着 billed 阶段真的执行了（断言跑了），而非仅退出 0。

**A skip is not a failure** — it means "you didn't opt into a billed run", nothing is broken. **Fix (to actually run the billed tails):** / **跳过不是失败**——它表示「你没选择 billed 运行」，没坏任何东西。**修复（真的要跑 billed 尾）：**

```sh
# isolated config dir with credentials (never pollute your real session store)
ISO=/tmp/rc-e2e-cfg; mkdir -p "$ISO"; cp ~/.claude/.credentials.json "$ISO/"
CLAUDE_CONFIG_DIR="$ISO" RC_E2E_BILL=1 timeout 240 bun test test/smoke.test.ts   # Gate A stage 3
CLAUDE_CONFIG_DIR="$ISO" RC_E2E_BILL=1 timeout 240 bun test test/ma-e2e.test.ts  # Gate B stage 2
rm -rf "$ISO"   # delete after — it holds a credentials copy
```

The remaining manual `scenarios/*.ts` gates run the same way (`CLAUDE_CONFIG_DIR="$ISO" … bun scenarios/<gate>.ts`). / 剩余的手动 `scenarios/*.ts` 门用同样方式跑（`CLAUDE_CONFIG_DIR="$ISO" … bun scenarios/<gate>.ts`）。

## See also / 另见

- Authoritative: startup validation lives in [`src/config.ts`](../../src/config.ts) (server), [`src/pipeline/config.ts`](../../src/pipeline/config.ts) (telemetry), [`src/shim/config.ts`](../../src/shim/config.ts) (shim), [`src/version.ts`](../../src/version.ts) (drift), [`scenarios/README.md`](../../scenarios/README.md) (billed gates). / 权威：启动校验见上述源文件。
- [Server mode](server-mode.md) — auth, session pool, Origin allowlist in depth. / 鉴权、会话池、Origin 白名单详解。
- [Telemetry](telemetry.md) — sink config, content-free records. / sink 配置、内容无关记录。
- [Below-SDK tap](below-sdk-tap.md) — the shim's two wirings + capture security. / shim 的两种接线 + 抓取安全。
- [Security & operations](security-and-operations.md) — posture + production checklist. / 态势 + 生产清单。
- [Configuration reference](configuration.md) — every `CLAUDE_ACP_*` var (defaults + scope). / 每个 `CLAUDE_ACP_*` 变量（默认 + 作用域）。
