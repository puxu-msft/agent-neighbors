# Below-SDK tap (Form-B shim) / SDK 之下的抓取(Form-B shim)

One-line purpose: sit on the stream-json wire *between* the claude-agent-SDK and the real `claude`, observing every below-SDK frame (the control-plane handshake, `system:init`, tool IO, assistant deltas) that never surfaces at the ACP/SDK layer — for capture, audit, and (later, via enforce-ready seams) governance.

一句话目的:坐在 claude-agent-SDK 与真实 `claude` 之间的 stream-json 线上,观察每一个 below-SDK 帧(控制面握手、`system:init`、工具 IO、助手增量)——这些帧在 ACP/SDK 层从不露面——用于抓取、审计,以及(其后经 enforce-ready 接缝的)治理。

Byte-exact passthrough is **decoupled from decode**: the wire is forwarded verbatim *before* any decode work, and a decode/capture fault is caught + counted, **never** reaching the wire (fail-open). This iteration ships the **observe** path live; **mutate/deny** are stubbed enforce-ready seams that Stage-5 governance later fills without a rewrite.

字节级透传与**解码解耦**:线上字节在任何解码工作*之前*就原样转发,解码/抓取故障被捕获并计数,**绝不**触及线上(fail-open)。本次迭代交付实时的**观察**路径;**mutate/deny** 是打桩的 enforce-ready 接缝,供 Stage-5 治理其后无须重写地填充。

## When to use / 何时使用

- You run **our engine** and want the raw below-SDK frames the SDK abstracts away — recorded for audit or fed to an in-process consumer. Use the **hybrid** wiring (`CLAUDE_ACP_SHIM=on`), the recommended default: no extra process, the engine sees every frame in-process.
- 你跑**我们的引擎**,想要 SDK 抽象掉的原始 below-SDK 帧——记录以审计,或喂给进程内消费者。用**混合**接线(`CLAUDE_ACP_SHIM=on`),推荐的默认:不起额外进程,引擎在进程内看到每一帧。
- You want to govern a **foreign/stock adapter** you don't control (any SDK-driven `claude`). Use the **standalone bin** wiring (`CLAUDE_CODE_EXECUTABLE=bin/claude-acp-shim`): it taps the same wire out-of-process.
- 你想治理一个你不控制的**官方/异构适配器**(任意 SDK 驱动的 `claude`)。用**独立 bin** 接线(`CLAUDE_CODE_EXECUTABLE=bin/claude-acp-shim`):它在进程外抓取同一条线。

Both wirings share one tap core; `off` (the default) is byte-identical to today, zero cost (the hybrid returns the query options by identity — no hook installed).

两种接线共享同一套抓取核心;`off`(默认)与今日字节一致,零成本(混合按 identity 返回查询选项——不装 hook)。

## The two wirings / 两种接线

### Hybrid (in-process, recommended) / 混合(进程内,推荐)

Set `CLAUDE_ACP_SHIM=on` and the engine installs the tap as the SDK's `spawnClaudeCodeProcess` seam — the SDK hands us its already-resolved `{command,args,cwd,env,signal}`, so there is no real-`claude` path guessing, no env-replace footgun, and graceful stdin-EOF teardown is preserved.

设 `CLAUDE_ACP_SHIM=on`,引擎把抓取装进 SDK 的 `spawnClaudeCodeProcess` 接缝——SDK 把它已解析好的 `{command,args,cwd,env,signal}` 交给我们,故无须猜真 `claude` 路径、无 env 替换陷阱,且优雅的 stdin-EOF 拆卸得以保留。

```sh
# metadata-only capture to a 0700 dir (no content leaves):
CLAUDE_ACP_SHIM=on CLAUDE_ACP_SHIM_OUT=/var/lib/claude-acp/tap bunx claude-acp
```

### Standalone bin (out-of-process) / 独立 bin(进程外)

Point `CLAUDE_CODE_EXECUTABLE` at the shim bin and it taps the same wire as a separate subprocess (JSONL is its only egress). It resolves the real `claude` via `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` → a trailing `-- <real>` → PATH; sanitizes the child env (drops `CLAUDE_CODE_EXECUTABLE`, forces `CLAUDE_ACP_SHIM=off`) so the child never re-launches the shim; and reaps orphans (SIGTERM/SIGINT/SIGHUP forwarded, exit-on-child-exit, stdin-EOF = shutdown).

把 `CLAUDE_CODE_EXECUTABLE` 指向 shim bin,它作为独立子进程抓取同一条线(JSONL 是其唯一出口)。它经 `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` → 尾随 `-- <real>` → PATH 解析真 `claude`;净化子进程环境(删 `CLAUDE_CODE_EXECUTABLE`、强制 `CLAUDE_ACP_SHIM=off`)使子进程永不再拉起 shim;并回收孤儿(转发 SIGTERM/SIGINT/SIGHUP、随子进程退出而退出、stdin-EOF = 关停)。

```sh
# a foreign/stock adapter spawns claude via CLAUDE_CODE_EXECUTABLE:
CLAUDE_CODE_EXECUTABLE=/path/to/acp-adapter/bin/claude-acp-shim \
CLAUDE_ACP_SHIM_REAL_EXECUTABLE=$(command -v claude) \
CLAUDE_ACP_SHIM_OUT=/var/lib/claude-acp/tap \
<the-foreign-adapter-command>
```

> The shipped `bin/claude-acp-shim` has a `#!/usr/bin/env bun` shebang (the project runs on Bun). A node-runnable bundled `.mjs` — for pointing `CLAUDE_CODE_EXECUTABLE` at a `.js/.mjs` so the SDK prepends its own runtime cross-platform — is a roadmap follow-up, not shipped. The hybrid wiring sidesteps the bin entirely and is the recommended default.
>
> 随附的 `bin/claude-acp-shim` 带 `#!/usr/bin/env bun` shebang(项目跑在 Bun 上)。一个 node 可运行的打包 `.mjs`——用于把 `CLAUDE_CODE_EXECUTABLE` 指向 `.js/.mjs`,让 SDK 跨平台前置自己的运行时——是路线图后续项,尚未交付。混合接线完全绕开 bin,是推荐的默认。

## Relevant env vars / 相关环境变量

Defaults below are the exact values from [`../../src/shim/config.ts`](../../src/shim/config.ts). For the complete grouped `CLAUDE_ACP_*` index, see [Configuration reference](configuration.md).

下方默认值取自 [`../../src/shim/config.ts`](../../src/shim/config.ts) 的精确值。完整的 `CLAUDE_ACP_*` 分组索引见 [Configuration reference](configuration.md)。

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_SHIM` | `off` | `on` = the engine auto-wires the in-process (hybrid) tap. `off` is byte-identical to today, zero cost. Only the exact token `on` |
| `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` | — | real `claude` path — **standalone bin only** (the hybrid gets it from the SDK seam) |
| `CLAUDE_ACP_SHIM_OUT` | — | file/dir for the JSONL tap. Absent → **no JSONL** (an in-memory bounded ring only, drop-oldest). Files written **`0600` unconditionally** |
| `CLAUDE_ACP_SHIM_CAPTURE` | `off` | **content capture, default-OFF.** `frames` includes the content-bearing `raw` (prompts, tool IO, assistant text) in each record — a loud opt-in warning fires. **No loose truthiness**: only the exact token `frames`. Requires `CLAUDE_ACP_SHIM_OUT` (else fail-closed at startup) |
| `CLAUDE_ACP_SHIM_TRACE` | `off` | `on` = classification-only trace (`dir seq type[:subtype]`) — **never** frame content. Only the exact token `on` |
| `CLAUDE_ACP_SHIM_ROTATE_BYTES` | `104857600` (100 MiB) | JSONL rotation threshold in bytes |
| `CLAUDE_ACP_SHIM_RETAIN` | `8` | max files in the bounded drop-oldest rotation ring |

All shim vars are **operator-locked**: the engine strips any client-supplied `CLAUDE_ACP_SHIM*` / `CLAUDE_CODE_EXECUTABLE` (and the tap-selecting SDK options `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr`) before they are ever read, so these are the operator's values. A contradiction — `CAPTURE=frames` with no `OUT` (content capture with nowhere to write it) — is a **fail-closed throw** at startup, not a silent degrade.

所有 shim 变量**由 operator 锁定**:引擎在读取之前剥掉任何客户端提供的 `CLAUDE_ACP_SHIM*` / `CLAUDE_CODE_EXECUTABLE`(以及选择抓取的 SDK 选项 `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr`),故这些是 operator 的值。一个矛盾——`CAPTURE=frames` 却无 `OUT`(内容抓取却无处可写)——在启动时是 **fail-closed 抛错**,而非静默降级。

## Security posture (STRESSED) / 安全态势(重点强调)

This tap can touch plaintext prompts, tool arguments, tool outputs, and secrets, so its defaults are engineered **make-default-safe**:

该抓取可能触及明文提示词、工具入参、工具输出与秘密,故其默认值按**默认即安全**工程化:

- **Content capture is default-OFF.** Until the operator sets the exact `CLAUDE_ACP_SHIM_CAPTURE=frames` token (which fires a loud warning), the JSONL carries only routing metadata (`dir`/`seq`/`frameType`/`frameSubtype`/`correlationId`/`build`) — **never** prompts, tool-args, or assistant text. `CLAUDE_ACP_SHIM_TRACE=on` is classification-only; it MUST NOT carry content-bearing previews (those are the same tier as `raw`, gated by `CAPTURE=frames`).
- **内容抓取默认关闭。** 在 operator 设定精确的 `CLAUDE_ACP_SHIM_CAPTURE=frames` 令牌(触发一条大声警告)之前,JSONL 只承载路由元数据(`dir`/`seq`/`frameType`/`frameSubtype`/`correlationId`/`build`)——**绝不**含提示词、工具入参或助手文本。`CLAUDE_ACP_SHIM_TRACE=on` 仅分类;它绝不承载含内容的预览(那些与 `raw` 同层级,受 `CAPTURE=frames` 门控)。
- **`0600` files, operator-locked location.** Capture files are opened **`0600` unconditionally** with `O_NOFOLLOW` — a symlinked, hardlinked (`nlink>1`), or group/other-*accessible* target is refused fail-closed; the parent dir is refused only if it is group/other-*writable* (a legit `0755` is allowed, a writable dir that would let another user relink the file is rejected). Rotation successors inherit `0600`; the ring is bounded (never world-readable).
- **`0600` 文件、operator 锁定的位置。** 抓取文件以 `O_NOFOLLOW` **无条件 `0600`** 打开——软链、硬链(`nlink>1`)或组/其他可*访问*的目标一律 fail-closed 拒绝;父目录仅在组/其他可*写*时被拒(合法的 `0755` 允许,一个可写目录——会让别的用户把文件重链走——被拒)。滚动后继文件继承 `0600`;环有界(永不 world-readable)。
- **No raw in logs.** Because hybrid raw frames now live *in the engine process*, diagnostic/error logs **never** include `raw` — a careless `log.error("emit failed", record)` would leak plaintext into engine logs. Diagnostics log only `seq`/`dir`/`frameType`/`frameSubtype`/`correlationId`, the same key-whitelist discipline as the telemetry record.
- **日志中无原文。** 因混合的原始帧现存于*引擎进程内*,诊断/错误日志**绝不**含 `raw`——一句大意的 `log.error("emit failed", record)` 会把明文泄进引擎日志。诊断只记 `seq`/`dir`/`frameType`/`frameSubtype`/`correlationId`,与遥测记录同样的 key 白名单纪律。
- **Standalone bin trusts its launch env.** The operator-lock is an engine-front-end guarantee; the standalone bin trusts whoever controls its launch env — a foreign adapter forwarding per-session `options.env` inherits the footgun and must apply the same whitelist.
- **独立 bin 信任其启动环境。** operator-lock 是引擎前端的保证;独立 bin 信任控制其启动环境的人——一个转发按会话 `options.env` 的异构适配器继承这个陷阱,必须应用同样的白名单。

**Enforce-ready seams (Stage-5 governance later).** This iteration ships **capture with mutate/deny stubbed as identity/never** — passthrough == "all seams off". The frame-record envelope (`ShimFrameRecord`) reserves additive `mutated?`/`denied?`/`redactions?[]` fields so Stage-5 governance plugs in without reshaping the schema. Persistent raw-audit to a durable store needs Stage-5 redaction first (fail-closed-for-audit) and is deferred; this iteration writes local JSONL under explicit opt-in only.

**enforce-ready 接缝(Stage-5 治理后续填充)。** 本次迭代交付**抓取,而 mutate/deny 打桩为 identity/never**——透传 == 「所有接缝关闭」。帧记录信封(`ShimFrameRecord`)预留可加的 `mutated?`/`denied?`/`redactions?[]` 字段,供 Stage-5 治理无须重塑 schema 地接入。到持久存储的常驻 raw-audit 需先有 Stage-5 脱敏(fail-closed-for-audit),故推迟;本次迭代仅在显式 opt-in 下写本地 JSONL。

## See also / 参见

- **Design (authoritative):** [`../form-b-shim/design.md`](../form-b-shim/design.md) — the two-wirings architecture, the `SpawnedProcess` wrapper contract (§6b), the full security invariants (§9), and the config table (§9b).
- **Gate (deterministic / free):** the `CLAUDE_ACP_SHIM=on` hybrid-tap stage in [`../../test/smoke.test.ts`](../../test/smoke.test.ts) (Gate A) — the tap is claude-agnostic byte flow, so a faked turn asserts the below-SDK anchor frame in the JSONL sink + `end_turn`; run `bun test test/smoke.test.ts`. The passthrough tap itself is separately covered by [`../../test/dist-smoke.test.ts`](../../test/dist-smoke.test.ts) + [`../../test/shim-main.test.ts`](../../test/shim-main.test.ts).
- **Sibling pages:** [Capabilities](capabilities.md) · [Telemetry](telemetry.md) · [Security & operations](security-and-operations.md) · [Configuration reference](configuration.md).
