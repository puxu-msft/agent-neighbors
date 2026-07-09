# Design — Form-B `CLAUDE_CODE_EXECUTABLE` stream-json shim (v2 Stage 6) / Form-B `CLAUDE_CODE_EXECUTABLE` stream-json shim 设计（v2 阶段 6）

> **AS-BUILT (2026-07-08) — SHIPPED.** Both wirings landed and were live-proven end-to-end at ship time (via the ship-time `scenarios/shim-e2e.mjs` gate — wiring + fidelity gates green on real `claude`; that scenario has since been **retired** into **Gate A's** `CLAUDE_ACP_SHIM=on` stage in [`../../test/smoke.test.ts`](../../test/smoke.test.ts), now deterministic/free — the tap is claude-agnostic byte flow). This doc is the **design of record**; it is kept as-written EXCEPT for three reconciled spots where the shipped code refined the design (marked **[as-built]** inline): **§9.6** — the OUT parent dir refuses only a group/other-*writable* dir (a legit `0755` is allowed; it is not forced to `0700`), while capture *files* are `0600` unconditionally; **§11** — the shim bin ships with a `bun` shebang (the project runs on Bun), so a node-runnable bundled `.mjs` is a roadmap follow-up, not shipped; **D5** — the egress shipped exactly as described (in-process JSONL sink + bounded in-memory ring). One forward-contract note is added under **§9.2**. Authoritative current state: the [`README`](../../README.md) "Below-SDK stream-json tap" section + [`../overview-plan.md`](../overview-plan.md#stage-6--form-b-shim-integration--shipped-2026-07-08); phased as-built: [`plan.md`](plan.md).
>
> **已建成（as-built，2026-07-08）——已发布。** 两套接线均已落地，并在发布时经端到端实景验证（经发布时的 `scenarios/shim-e2e.mjs` 门——接线 + 保真度门禁在真实 `claude` 上全绿；该场景此后已**退役**并被吸收进 **Gate A** 的 `CLAUDE_ACP_SHIM=on` 阶段 [`../../test/smoke.test.ts`](../../test/smoke.test.ts)，现为确定性/免费——tap 是与 claude 无关的字节流）。本文档是**设计的权威记录（design of record）**；除三处「已建成代码对设计的细化」外（内联标注 **[as-built]**），其余一律保持原样：**§9.6**——OUT 父目录仅拒绝 group/other-*可写*的目录（合法的 `0755` 被允许，不强制改为 `0700`），而捕获*文件*一律为 `0600`；**§11**——shim 二进制发布时带 `bun` shebang（本项目跑在 Bun 上），因此可用 node 运行的打包 `.mjs` 是路线图后续项、尚未发布；**D5**——egress 完全按描述发布（进程内 JSONL sink + 有界的内存环形缓冲）。**§9.2** 下新增了一条前向契约（forward-contract）说明。当前权威状态见：[`README`](../../README.md) 的 "Below-SDK stream-json tap" 章节 + [`../overview-plan.md`](../overview-plan.md#stage-6--form-b-shim-integration--shipped-2026-07-08)；分阶段的已建成记录：[`plan.md`](plan.md)。

Status: draft v0.2 (2026-07-08; folds two adversarial reviews — see §14). Audience: implementers. Builds on [`../overview-design.md`](../overview-design.md) (§ "Form B"), [`../overview-spec.md`](../overview-spec.md) (§2, §6, §9), [`../overview-plan.md`](../overview-plan.md#stage-6--form-b-shim-integration), and productizes the validated lineage in [`../../../exp/cc-internals/tools/proto-sniff.mjs`](../../../../exp/cc-internals/tools/proto-sniff.mjs) + [`../../../exp/cc-internals/tools/cli-proxy.mjs`](../../../../exp/cc-internals/tools/cli-proxy.mjs).

状态：草案 v0.2（2026-07-08；已折入两份对抗式复审——见 §14）。读者：实现者。本设计建立在 [`../overview-design.md`](../overview-design.md)（§ "Form B"）、[`../overview-spec.md`](../overview-spec.md)（§2、§6、§9）、[`../overview-plan.md`](../overview-plan.md#stage-6--form-b-shim-integration) 之上，并将 [`../../../exp/cc-internals/tools/proto-sniff.mjs`](../../../../exp/cc-internals/tools/proto-sniff.mjs) + [`../../../exp/cc-internals/tools/cli-proxy.mjs`](../../../../exp/cc-internals/tools/cli-proxy.mjs) 中已验证的技术脉络产品化。

> **Roadmap placement:** v2 "governance gateway" track, Stage 6. Follows Stage 4 (telemetry pipeline, shipped: [`src/pipeline/`](../../src/pipeline)) and precedes/parallels Stage 5 (governance enforcement, **not built**). This iteration ships **capture with enforce-ready seams** — Stage 5 later fills the seams without a rewrite.
>
> **路线图定位：** v2「治理网关（governance gateway）」轨道，阶段 6。位于阶段 4（遥测管线，已发布：[`src/pipeline/`](../../src/pipeline)）之后，并先于/并行于阶段 5（治理强制，**尚未建成**）。本轮迭代交付**带有「就绪可强制」缝隙（enforce-ready seams）的捕获**——阶段 5 之后无需重写即可填充这些缝隙。

## 1. Goal (one line) / 目标（一句话）

Tap the SDK↔`claude` stream-json channel — **byte-exact passthrough** both directions + decode every newline-delimited frame + emit a **versioned frame-record stream** — via **one shared tap core** hosted two ways: an **in-process spawn hook** (our engine, hybrid) and a **standalone `CLAUDE_CODE_EXECUTABLE` bin** (foreign/stock adapter). This iteration: the **observe** path is live; **mutate/deny** are stubbed enforce-ready seams. Passthrough == "all seams off".

在 SDK↔`claude` 的 stream-json 通道上打一个 tap（旁路探针）——两个方向**逐字节精确透传** + 解码每一个换行分隔的帧（frame） + 发射一条**带版本号的帧记录流（frame-record stream）**——通过**一份共享的 tap 核心**，以两种方式承载：一个**进程内 spawn 钩子**（我们自己的引擎，hybrid 混合式）和一个**独立的 `CLAUDE_CODE_EXECUTABLE` 二进制**（外部/现成适配器）。本轮迭代：**observe（观察）**路径已上线；**mutate/deny（改写/拒绝）**是打桩的「就绪可强制」缝隙。透传 == 「所有缝隙全部关闭」。

## 2. Decisions locked (brainstorm + review, 2026-07-08) / 已锁定的决策（头脑风暴 + 复审，2026-07-08）

| # | Decision | Rationale |
|---|----------|-----------|
| D1 | **Capture now, enforce-ready seams** | Ship observability without depending on unbuilt Stage 5; seams let governance plug in later with no rewrite. |
| D2 | **Two wirings serve two real use cases** | Standalone bin = govern a *stock* adapter we don't control. Hybrid = below-SDK depth for our *own* fork. |
| D3 | **Method C sink**: emit versioned **JSONL**; the shim/tap carries **no** network exporter | Standalone is a separate process that can't share the in-memory pipeline; a per-subprocess HTTP/OTEL exporter duplicates Stage 4 in the wrong layer. Unification is host-side. |
| D4 | **JSONL is the emission/at-rest format** | Streaming append+flush, crash-partial-tolerance, tail-while-writing, zero serialization deps, `jq`-inspectable; the wire is already ndjson. Columnar/binary are downstream **compaction** targets (§10), strictly worse for a live append+tail stream. |
| D5 | **Unification built this iteration** — hybrid's production egress is the **JSONL sink written in-process** (via `emit.ts`, when `OUT` is set) — *no cross-process file-tail round-trip* (the win vs the rejected "engine tails the shim file" approach) — plus an optional **bounded** in-memory ring for future in-process consumers/tests; standalone writes the same JSONL as a subprocess | Closes the loop this cycle with a real, bounded egress. **Revised (Arch-4):** target is a *new* `ShimFrameSink`, NOT the content-free `TurnRecord` sink (§5, §7). **Revised (plan-review F3):** the in-memory sink is bounded (drop-oldest) — an unbounded record buffer with no consumer would leak on a long session. **[as-built]** Shipped exactly so: `createJsonlSink` (in-process, when `OUT` is set) is the egress; `createMemorySink` is the bounded (default 1024, drop-oldest) in-memory ring for the no-`OUT` / in-process-consumer path. |
| D6 | **Content-bearing capture is default-OFF, loud opt-in** | `raw` frames carry plaintext prompts / tool args / outputs / secrets; redaction (Stage 5) is not active. Explicit `CLAUDE_ACP_SHIM_CAPTURE=frames` + a warning gate it (§8). |
| **D7** | **Hybrid uses the SDK's `spawnClaudeCodeProcess` seam (in-process tap); the bin is for standalone only** | **Adopted from review (Arch-2).** The seam hands us the SDK's already-resolved `{command,args,cwd,env,signal}` — dissolving real-claude resolution (Arch-1), env-replace (Arch-3), and orphan reaping (Arch-5) for hybrid in one move. The env-var+bin mechanism is kept **only** where it's unavoidable: the foreign wiring. |

## 3. Architecture / 架构

```
 SHARED TAP CORE (host-agnostic):  decode.ts · intercept.ts · record.ts · emit.ts
        ▲                                                        ▲
        │ hosted in-process                                      │ hosted as a subprocess
 ┌──────┴─────────────────────────────┐              ┌───────────┴──────────────────────────┐
 │ HYBRID (our engine)                │              │ STANDALONE (foreign/stock adapter)     │
 │ src/shim/spawn-hook.ts:            │              │ bin/claude-acp-shim (src/shim/main.ts):│
 │  sdk.query({ options:{             │              │  a foreign adapter sets                │
 │    spawnClaudeCodeProcess: hook }})│              │  CLAUDE_CODE_EXECUTABLE=<bin>          │
 │  hook(SpawnOptions)→SpawnedProcess:│              │  reads process.stdin/stdout            │
 │   child = spawn(real, argv, env,   │              │  spawns real claude (§7 resolution)    │
 │            signal)  ← SDK-resolved  │              │  emits JSONL (Method C)                │
 │   wrap child.stdio with tap core   │              │                                        │
 │   feed ShimFrameSink (in-memory)   │              │                                        │
 │   +optional JSONL                  │              │                                        │
 └────────────────────────────────────┘              └────────────────────────────────────────┘
```

- **Passthrough is decoupled from decode.** Bytes are forwarded synchronously in the data handler *before* any await; decode/emit run off a copy. A decode bug can't reorder or corrupt the wire (fail-open). **Backpressure is honored** (review Arch-6): the forwarding leg respects `.write()` backpressure (pause/resume or `stream.pipeline` with a passive tap) — the prototypes ignore it and would buffer unboundedly under a slow consumer.
  - **透传与解码解耦。** 字节在数据处理器中于任何 await *之前*同步转发；解码/发射在副本上运行。解码 bug 无法重排或破坏 wire（fail-open，失败即放行）。**尊重背压（backpressure）**（复审 Arch-6）：转发这一路遵守 `.write()` 背压（pause/resume，或带被动 tap 的 `stream.pipeline`）——原型忽略了它，在慢消费者下会无界缓冲。
- **Hybrid tap is in-process** (D7): the SDK's `spawnClaudeCodeProcess(opts): SpawnedProcess` ([sdk.d.ts:1965](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts)) gives us `opts.command` (the SDK-resolved native claude — musl/glibc/bunfs already handled by the SDK), `opts.args` (the full stream-json argv), `opts.env` (already merged), and `opts.signal` (a *graceful* forwarded abort: fires only after stdin-EOF + ~2 s). We spawn the real child and return a `SpawnedProcess` **per the pinned wrapper contract in §6b** (stdin `end()`→child EOF, backpressure-honoring stdout, full kill/getter/listener delegation, `opts.signal` forwarded to the real spawn) — this is the load-bearing part of D7, not a detail. No file, no path guessing.
  - **Hybrid tap 在进程内**（D7）：SDK 的 `spawnClaudeCodeProcess(opts): SpawnedProcess`（[sdk.d.ts:1965](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts)）给了我们 `opts.command`（SDK 已解析好的原生 claude——musl/glibc/bunfs 已由 SDK 处理妥当）、`opts.args`（完整的 stream-json argv）、`opts.env`（已合并）以及 `opts.signal`（一个*优雅的（graceful）*转发式中止：仅在 stdin-EOF + 约 2 秒后才触发）。我们 spawn 真实子进程并返回一个 `SpawnedProcess`，**遵循 §6b 中钉死的包装器契约**（stdin `end()`→子进程 EOF、尊重背压的 stdout、完整的 kill/getter/listener 委托、`opts.signal` 转发到真实 spawn）——这是 D7 的承重部分，而非细节。无文件、无路径猜测。
- **Standalone tap is a subprocess** — genuinely separate; JSONL is its only egress (Method C).
  - **Standalone tap 是一个子进程**——真正独立；JSONL 是它唯一的出口（egress，Method C 方法）。

## 4. Components (single-purpose, independently testable) / 组件（单一职责，可独立测试）

| Module | Responsibility | Host |
|--------|----------------|------|
| `src/shim/decode.ts` | ndjson framing (partial-line buffer) + **version-tolerant** classify → `{type, subtype?, correlationId?, build?}`; unknown → `type:"unknown"`. **Owns** version tolerance (review Arch-9). | shared |
| `src/shim/intercept.ts` | Ordered stages `observe → mutate(stub:identity) → deny(stub:never)` + verdict. All-off == identity. | shared |
| `src/shim/record.ts` | `ShimFrameRecord` builder + CAPTURE-gated `raw`; serializer. | shared |
| `src/shim/emit.ts` | Records → JSONL append (mode `0600`) + bounded rotation + flush; crash-partial-safe. | shared |
| `src/shim/tap.ts` | Wire a stdin/stdout pair through decode→intercept→(forward + record→sink); backpressure-aware. | shared |
| `src/shim/sink.ts` | `ShimFrameSink` interface + a JSONL sink + an in-memory sink (hybrid). **Separate** from `pipeline/` `TelemetrySink` (§5). | shared |
| `src/shim/config.ts` | Parse `CLAUDE_ACP_SHIM*` → validated `ShimConfig`; fail-closed on contradictions. | shared |
| `src/shim/main.ts` | **Standalone host.** argv/env parse, resolve real claude (§7), run the tap, JSONL out, signal/orphan handling (§9.5). Built to `bin/claude-acp-shim` (ship the `.mjs` too, §9.6). | bin |
| `src/shim/spawn-hook.ts` | **Hybrid host.** Build the `spawnClaudeCodeProcess` hook; spawn real child; return a tap-wrapped `SpawnedProcess`; feed the in-memory `ShimFrameSink`. | engine |
| `src/shim/wire.ts` | **Engine glue.** When `CLAUDE_ACP_SHIM=on`, inject the hook into LocalSdkDriver query options ([`src/driver/local-sdk.ts`](../../src/driver/local-sdk.ts)); enforce the operator-lock strip (§9.2); surface shim stderr/diagnostics via engine logs (§9.7). | engine |

## 5. Frame-record envelope (contract + enforce-ready seam) / 帧记录信封（契约 + 就绪可强制缝隙）

```ts
interface ShimFrameRecord {
  schemaVersion: 1;
  ts: string;               // ISO-8601 emit time
  dir: "in" | "out";        // in = SDK→claude, out = claude→SDK
  seq: number;              // monotonic per-process; sink side detects gaps/loss
  sessionId?: string;
  frameType: string;        // system | assistant | user | result | control_request | control_response | stream_event | "unknown"
  frameSubtype?: string;    // init | hook_* | ...
  correlationId?: string;   // control_request/response request_id
  build?: string;           // claude_code_version, from system:init
  raw?: unknown;            // ★CONTENT-BEARING★ full original frame — ONLY when CAPTURE=frames (§8)
  // Stage 5 later attaches: mutated?, denied?, redactions?[]  — additive; spine unchanged.
}
```

- **Distinct stream from `TurnRecord`** ([`src/pipeline/record.ts`](../../src/pipeline/record.ts), which is *content-free by construction*: closed type + runtime key-whitelist). `ShimFrameRecord` is per-frame and content-bearing. The two are **separate streams with separate sinks**.
  - **与 `TurnRecord` 是不同的流**（[`src/pipeline/record.ts`](../../src/pipeline/record.ts)，它*在构造上就不含内容*：封闭类型 + 运行时键白名单）。`ShimFrameRecord` 是逐帧的、且承载内容。两者是**各有独立 sink 的独立流**。
- **Why hybrid does NOT feed the `TurnRecord` sink** (review Arch-4 + Sec-§5): our engine *already* derives content-free `TurnRecord`s from the SDK stream in-process (Stage 4). The shim's value-add is the *below-SDK raw frames the SDK abstracts away* — those go to the new `ShimFrameSink` (raw/audit), never verbatim into the content-free telemetry sink. A per-turn unified projection would require a frame→turn reducer (which duplicates Stage 4) — **out of scope this iteration** (§10).
  - **为什么 hybrid 不喂给 `TurnRecord` sink**（复审 Arch-4 + Sec-§5）：我们的引擎*已经*在进程内从 SDK 流派生出不含内容的 `TurnRecord`（阶段 4）。shim 的增值在于*那些被 SDK 抽象掉的、SDK 之下的原始帧*——它们进入新的 `ShimFrameSink`（raw/审计），绝不原样进入不含内容的遥测 sink。逐轮的统一投影需要一个 frame→turn 的 reducer（它会重复阶段 4）——**本轮迭代不在范围内**（§10）。

## 6. Two wirings / 两套接线

**Standalone / foreign adapter.** A stock `claude-agent-acp` we don't control sets `CLAUDE_CODE_EXECUTABLE=/path/to/bin/claude-acp-shim` (or the `.mjs`, §9.6). The bin resolves the real claude (§7), taps, writes JSONL. Trust model = "whoever controls the launch env" (§9.7 caveat).

**Standalone / 外部适配器。** 一个我们不控制的现成 `claude-agent-acp` 设置 `CLAUDE_CODE_EXECUTABLE=/path/to/bin/claude-acp-shim`（或那个 `.mjs`，§9.6）。该二进制解析出真实 claude（§7）、打 tap、写 JSONL。信任模型 = 「谁控制启动环境谁说了算」（§9.7 注意事项）。

**Hybrid (our engine).** `CLAUDE_ACP_SHIM=on` → `wire.ts` injects `spawnClaudeCodeProcess` into the LocalSdkDriver query options. The tap runs in-process; below-SDK frames flow to the in-memory `ShimFrameSink` (+ optional JSONL). `off` (default) = byte-identical to today (no hook, zero cost).

**Hybrid（我们的引擎）。** `CLAUDE_ACP_SHIM=on` → `wire.ts` 把 `spawnClaudeCodeProcess` 注入 LocalSdkDriver 的 query 选项。tap 在进程内运行；SDK 之下的帧流入内存中的 `ShimFrameSink`（+ 可选的 JSONL）。`off`（默认）= 与今天逐字节一致（无钩子、零成本）。

## 6b. Hybrid `SpawnedProcess` wrapper contract (review Arch round-2, MAJOR — load-bearing) / Hybrid `SpawnedProcess` 包装器契约（复审 Arch 第二轮，MAJOR——承重）

The `spawnClaudeCodeProcess` hook returns an object the SDK's `ProcessTransport` fully exercises ([`SpawnedProcess` sdk.d.ts:6105](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts)). A tap-wrapped process satisfies the contract, **but the graceful stdin-EOF→~2 s teardown works only if these are wired** — omit them and every hybrid turn silently degrades to the SDK's 2 s hard-kill:

`spawnClaudeCodeProcess` 钩子返回一个对象，SDK 的 `ProcessTransport` 会完整地使用它（[`SpawnedProcess` sdk.d.ts:6105](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts)）。一个被 tap 包装的进程满足该契约，**但优雅的 stdin-EOF→约 2 秒拆卸只有在下列各项都接好时才有效**——一旦漏掉，每一个 hybrid 轮次都会静默退化为 SDK 的 2 秒硬杀（hard-kill）：

- **stdin (Writable):** forward bytes to `child.stdin` **and propagate `end()`→`child.stdin.end()`** (a `PassThrough` piped to `child.stdin` does this natively; a manual tee must call `child.stdin.end()` on its own `_final`/`'finish'`). The SDK's graceful shutdown *is* `processStdin.end()` — no EOF propagation ⇒ CLI `gracefulShutdown` never runs. Must expose a real `write()` boolean (backpressure — the SDK checks it) and `writableEnded`.
  - **stdin（Writable）：** 把字节转发给 `child.stdin`，**并把 `end()` 传播为 `child.stdin.end()`**（一个 pipe 到 `child.stdin` 的 `PassThrough` 天然做到这点；手写的 tee 必须在自己的 `_final`/`'finish'` 中调用 `child.stdin.end()`）。SDK 的优雅关闭*本质上就是* `processStdin.end()`——不传播 EOF ⇒ CLI 的 `gracefulShutdown` 永不运行。必须暴露真实的 `write()` 布尔返回值（背压——SDK 会检查它）和 `writableEnded`。
- **stdout (Readable):** the readable end of a **backpressure-honoring `pipeline`/Transform tap**, not a flowing-mode `child.stdout.on('data')` manual tee (which drops downstream backpressure, Arch-6).
  - **stdout（Readable）：** 一个**尊重背压的 `pipeline`/Transform tap** 的可读端，而不是流动模式（flowing-mode）的 `child.stdout.on('data')` 手写 tee（那会丢掉下游背压，Arch-6）。
- **spawn call:** `spawn(opts.command, opts.args, { cwd: opts.cwd, env: sanitize(opts.env), signal: opts.signal })`. **Pass `opts.signal`** (the forwarded, post-grace signal) — **never the caller's raw `abortController.signal`** (the SDK docstring warns it races ahead of the grace path; on Windows `TerminateProcess` is instant/uncatchable). `sanitize` = §9.4 child-env scrub.
  - **spawn 调用：** `spawn(opts.command, opts.args, { cwd: opts.cwd, env: sanitize(opts.env), signal: opts.signal })`。**传入 `opts.signal`**（那个被转发的、grace 期后的 signal）——**绝不要传调用方原始的 `abortController.signal`**（SDK 文档字符串警告它会抢在 grace 路径前面；在 Windows 上 `TerminateProcess` 是即时的、不可捕获的）。`sanitize` = §9.4 的子进程环境擦洗。
- **delegation:** `kill(sig)`→`child.kill(sig)` (the SDK's global exit-reaper calls this — no delegation ⇒ orphaned claude on SDK-process exit, §9.5), `killed`/`exitCode` getters mirror the child, `on/once/off('exit','error')` mirror the child (surface spawn errors like ENOENT on a bad real path).
  - **委托：** `kill(sig)`→`child.kill(sig)`（SDK 的全局退出收割器会调用它——不委托 ⇒ SDK 进程退出时留下孤儿 claude，§9.5）；`killed`/`exitCode` getter 镜像子进程；`on/once/off('exit','error')` 镜像子进程（把诸如「真实路径错误导致的 ENOENT」这类 spawn 错误暴露出来）。

## 7. Resolving the real `claude` — **standalone bin only** (hybrid gets it free via D7) / 解析真实的 `claude`——**仅限 standalone 二进制**（hybrid 经 D7 免费获得）

Hybrid no longer resolves anything: `spawnClaudeCodeProcess` hands us `opts.command`. The **bin** resolves the real claude, first hit wins:

Hybrid 不再解析任何东西：`spawnClaudeCodeProcess` 直接给我们 `opts.command`。**二进制**解析真实 claude，首个命中者胜出：

1. `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` env (explicit).
2. Trailing `-- <real-claude> [args]` argv.
3. `claude` on `PATH`.

1. `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` 环境变量（显式）。
2. 尾随的 `-- <real-claude> [args]` argv。
3. `PATH` 上的 `claude`。

**Not adopted (review Arch-1):** `require.resolve` of the SDK's bundled cli — the built-in executable is a **native ELF binary chosen by private musl/glibc logic** and, under Bun-bundled deployments, lives in `$bunfs` extracted to a runtime temp path; the SDK exports no resolver. Reverse-engineering it is brittle across SDK versions and impossible for the bunfs case. Hybrid sidesteps this entirely (D7); the bin uses explicit/PATH resolution only.

**未采纳（复审 Arch-1）：** 对 SDK 打包 cli 做 `require.resolve`——那个内置可执行文件是**由私有 musl/glibc 逻辑选定的原生 ELF 二进制**，且在 Bun 打包部署下，位于被解压到运行时临时路径的 `$bunfs` 中；SDK 未导出任何解析器。逆向它跨 SDK 版本很脆，对 bunfs 情形则根本不可能。Hybrid 完全绕开了这点（D7）；二进制只用显式/PATH 解析。

**Argv discipline (review Arch-10):** proto-sniff's positional-sniff (first non-flag = real) **must NOT** survive into the product — fed the SDK argv (`--output-format stream-json --verbose --input-format stream-json`) it would parse `real="stream-json"`. The bin forwards *all* SDK-supplied argv to the real claude unchanged and only takes the real path from env / explicit `--`.

**Argv 纪律（复审 Arch-10）：** proto-sniff 的位置嗅探（第一个非 flag = real）**绝不能**遗留进产品——喂给它 SDK argv（`--output-format stream-json --verbose --input-format stream-json`）它会解析出 `real="stream-json"`。二进制把 SDK 提供的*全部* argv 原样转发给真实 claude，只从环境变量/显式 `--` 中取真实路径。

## 8. Version gating / fail-open / 版本门控 / fail-open

`decode.ts` owns version tolerance: unknown `type`/`subtype` → `frameType:"unknown"`, **still byte-exact forwarded**; decode/emit failures are caught, never reach the wire. `src/version.ts` (`parseClaudeVersion`, `claudeBuildFromInit`, `FIXTURE_CLAUDE_BUILD`) is reused **only** to extract the build string for the record + a drift note — it does not provide decode tolerance (review Arch-9).

`decode.ts` 负责版本容忍：未知的 `type`/`subtype` → `frameType:"unknown"`，**仍逐字节精确转发**；解码/发射失败被捕获，绝不触达 wire。`src/version.ts`（`parseClaudeVersion`、`claudeBuildFromInit`、`FIXTURE_CLAUDE_BUILD`）**仅**被复用来为记录提取 build 字符串 + 一条漂移（drift）说明——它不提供解码容忍（复审 Arch-9）。

## 9. Security invariants (folded from the security review — all "make-default-safe") / 安全不变量（折自安全复审——全部「让默认即安全」）

**9.1 Trace is classification-only unless CAPTURE=frames (Sec-F1, BLOCKER-for-leak).** The productized trace/`CLAUDE_ACP_SHIM_TRACE` emits **classification metadata only** (type/subtype/dir/seq/counts/ latency) — it MUST NOT port proto-sniff's `preview(textOf(...))` text/delta/tool-arg previews, which are content-bearing. Any preview-bearing output is the same tier as `raw`: gated by `CAPTURE=frames`, same warning, same operator-lock.

**9.1 除非 CAPTURE=frames，否则 trace 只做分类（Sec-F1，泄漏级 BLOCKER）。** 产品化的 trace/`CLAUDE_ACP_SHIM_TRACE` 只发射**分类元数据**（type/subtype/dir/seq/计数/延迟）——它绝不能移植 proto-sniff 的 `preview(textOf(...))` 文本/delta/工具参数预览，那些是承载内容的。任何带预览的输出都与 `raw` 同级：受 `CAPTURE=frames` 门控、同样的警告、同样的 operator-lock（操作者锁）。

**9.2 Operator-lock enforcement seam (Sec-F2 + N1).** `wire.ts` MUST, before the query options/env are composed, **strip/reject** client-supplied `_meta.claudeCode.options` that could bypass the tap, on **two** doors:

**9.2 Operator-lock 强制缝隙（Sec-F2 + N1）。** `wire.ts` 必须在 query 选项/env 被组装*之前*，从**两扇门**上**剥离/拒绝**客户端提供的、可能绕过 tap 的 `_meta.claudeCode.options`：

  - **env door:** any `options.env` key matching `CLAUDE_ACP_SHIM*` or `CLAUDE_CODE_EXECUTABLE`.
    - **env 门：** 任何匹配 `CLAUDE_ACP_SHIM*` 或 `CLAUDE_CODE_EXECUTABLE` 的 `options.env` 键。
  - **tap-selecting SDK-options door (N1):** `options.spawnClaudeCodeProcess`, `options.pathToClaudeCodeExecutable`, and `options.stderr` — a client-set hook/path/stderr would otherwise **replace our tap** (capture bypass), point execution at a non-shim binary, or redirect diagnostics, escaping the capture/audit policy without touching an env var.
    - **选择 tap 的 SDK-options 门（N1）：** `options.spawnClaudeCodeProcess`、`options.pathToClaudeCodeExecutable` 和 `options.stderr`——客户端设置的钩子/路径/stderr 否则会**替换掉我们的 tap**（捕获旁路）、把执行指向非 shim 的二进制，或重定向诊断，从而在不碰任何环境变量的情况下逃脱捕获/审计策略。

The operator-injected shim env **and** `spawnClaudeCodeProcess` hook are applied **last (highest precedence)**, mirroring the env-only pattern in [`src/websearch/config.ts`](../../src/websearch/config.ts) / [`src/pipeline/config.ts`](../../src/pipeline/config.ts). Required: a fail-closed validator + tests that a client `options.env` cannot flip `CAPTURE`/`SHIM` or move `OUT`, **and** that a client `options.spawnClaudeCodeProcess`/`options.pathToClaudeCodeExecutable` cannot displace the tap. (`spec.md §6` already flags that the stock path lets a whole SDK `Options` through per session — this is the lock for the shim-relevant subset.)

操作者注入的 shim env **以及** `spawnClaudeCodeProcess` 钩子被**最后（最高优先级）**应用，与 [`src/websearch/config.ts`](../../src/websearch/config.ts) / [`src/pipeline/config.ts`](../../src/pipeline/config.ts) 中的纯 env 模式一致。要求：一个 fail-closed 验证器 + 测试，证明客户端的 `options.env` 无法翻转 `CAPTURE`/`SHIM` 或挪动 `OUT`，**并且**客户端的 `options.spawnClaudeCodeProcess`/`options.pathToClaudeCodeExecutable` 无法顶替 tap。（`spec.md §6` 已经指出，现成路径会让整个 SDK `Options` 按会话透传——这里是针对 shim 相关子集的锁。）

> **[as-built]** The operator-lock strip (`stripClientOptions` in `wire.ts`) shipped and is unit-tested, but it is a **forward contract**: the production local path (`local-sdk.ts`) has no client-supplied options surface today, so `clientMeta` is `undefined` and the strip is inert (a no-op on `undefined`). When a client-options surface IS wired, it MUST route the client `_meta.claudeCode.options` through `stripClientOptions` → merge → set the operator's `spawnClaudeCodeProcess` **last** (operator-last), so the lock is enforced at the moment it becomes reachable — not retrofitted.
>
> **[as-built]** operator-lock 剥离（`wire.ts` 中的 `stripClientOptions`）已发布且有单元测试，但它是一条**前向契约**：生产的本地路径（`local-sdk.ts`）今天还没有客户端提供选项的入口面，所以 `clientMeta` 为 `undefined`、剥离是惰性的（对 `undefined` 是 no-op）。当客户端选项入口面被接上时，它必须把客户端的 `_meta.claudeCode.options` 走一遍 `stripClientOptions` → 合并 → **最后**设置操作者的 `spawnClaudeCodeProcess`（operator-last），使锁在它变得可达的那一刻就被强制执行——而不是事后补装。

**9.3 Env is REPLACED not merged (Arch-3).** `sdk.mjs` uses `env:c={...process.env}` as a destructuring *default* — supplying `options.env` replaces the environment. `wire.ts`/`spawn-hook.ts` MUST compose into the merged map (`{...process.env, ...shimVars}`, as [`src/frontend/server.ts:86`](../../src/frontend/server.ts) and `envForSession` already do), else the child loses PATH/HOME/ANTHROPIC_API_KEY. In hybrid via the seam, `opts.env` is already correct — only the standalone bin composes.

**9.3 Env 是被替换而非合并（Arch-3）。** `sdk.mjs` 把 `env:c={...process.env}` 用作解构*默认值*——提供 `options.env` 会替换掉整个环境。`wire.ts`/`spawn-hook.ts` 必须组装进合并后的映射（`{...process.env, ...shimVars}`，如 [`src/frontend/server.ts:86`](../../src/frontend/server.ts) 和 `envForSession` 已经做的那样），否则子进程会丢失 PATH/HOME/ANTHROPIC_API_KEY。在经缝隙的 hybrid 中，`opts.env` 已经正确——只有 standalone 二进制需要组装。

**9.4 Child-env sanitize — no shim recursion (Sec-F4).** Before spawning the real claude, the tap host MUST delete `CLAUDE_CODE_EXECUTABLE` and set `CLAUDE_ACP_SHIM=off` in the child env (forwarding credentials etc. intact), else a nested SDK use inside claude re-points at the shim → nested capture / fork loop. Stated as an invariant.

**9.4 子进程环境擦洗——不递归进 shim（Sec-F4）。** 在 spawn 真实 claude 之前，tap 宿主必须在子进程环境中删除 `CLAUDE_CODE_EXECUTABLE` 并设置 `CLAUDE_ACP_SHIM=off`（凭据等照常转发、保持完好），否则 claude 内部嵌套使用 SDK 会重新指向 shim → 嵌套捕获 / fork 循环。作为一条不变量陈述。

**9.5 Orphan reaping is an invariant, not an open question (Sec-F5 + Arch-5).** SDK teardown is SIGTERM→SIGKILL@5s. The tap host MUST trap SIGTERM/SIGINT/SIGHUP → forward to child → exit on child exit, and treat **stdin EOF** as shutdown. Hybrid via the seam additionally gives the engine the child handle + the graceful `opts.signal`, so the engine kills the tree on query teardown (same discipline as the existing subprocess reaper; guards the WSL orphan-accumulation failure mode).

**9.5 孤儿收割是一条不变量，而非悬而未决的问题（Sec-F5 + Arch-5）。** SDK 的拆卸是 SIGTERM→SIGKILL@5s。tap 宿主必须捕获 SIGTERM/SIGINT/SIGHUP → 转发给子进程 → 在子进程退出时退出，并把 **stdin EOF** 视为关闭信号。经缝隙的 hybrid 额外把子进程句柄 + 优雅的 `opts.signal` 交给引擎，于是引擎在 query 拆卸时杀掉整棵进程树（与既有子进程收割器同一套纪律；防住 WSL 孤儿累积的失败模式）。

**9.6 `CLAUDE_ACP_SHIM_OUT` file safety (Sec-F3).** `emit.ts` opens the JSONL with mode `0600` (dirs `0700`), refuses (fail-closed) a target that is group/other-readable or a symlink escaping the intended dir (`O_NOFOLLOW` / realpath check); rotation successors are never world-readable.

**9.6 `CLAUDE_ACP_SHIM_OUT` 文件安全（Sec-F3）。** `emit.ts` 以 `0600` 模式打开 JSONL（目录 `0700`），拒绝（fail-closed）group/other 可读的目标或逃逸出预定目录的符号链接（`O_NOFOLLOW` / realpath 检查）；轮转后继文件永不对所有人（world）可读。

> **[as-built]** The shipped `emit.ts` refines this: capture **files are `0600` unconditionally** (`O_NOFOLLOW`, plus fail-closed refusal of a group/other-*accessible* target, a hardlinked target `nlink>1`, or any symlink), and rotation successors inherit `0600` via `rename`. The **parent dir** is NOT forced to literal `0700`: a fresh dir is created `0700`, but an *existing* dir is left as the operator set it and refused ONLY if it is group/other-**writable** (`mode & 0o022`) — so a legitimate `0755` capture dir is accepted, while a writable dir (which would let another user relink the file out from under `O_NOFOLLOW` between opens) is a fail-closed config error. The check is on *writability*, not the exact `0700` bits.
>
> **[as-built]** 已发布的 `emit.ts` 对此做了细化：捕获**文件一律为 `0600`**（`O_NOFOLLOW`，外加 fail-closed 拒绝 group/other-*可访问*的目标、硬链接目标 `nlink>1`、或任何符号链接），且轮转后继文件经 `rename` 继承 `0600`。**父目录**不被强制为字面的 `0700`：新建目录以 `0700` 创建，但*已存在*的目录保留操作者设定的权限，仅当它 group/other-**可写**（`mode & 0o022`）时才拒绝——因此合法的 `0755` 捕获目录被接受，而可写目录（会让另一用户在两次 open 之间从 `O_NOFOLLOW` 眼皮底下把文件 relink 掉）是 fail-closed 的配置错误。检查的是*可写性*，而非精确的 `0700` 位。

**9.7 Bounded retention + trust-model honesty (Sec-F6, F7).** Rotation keeps a **bounded ring** (max count / total bytes, drop-oldest) — captured files are secrets under the operator's retention policy. The operator-lock (9.2) is an **engine-front-end** guarantee; the **standalone bin trusts its launch env** — a foreign adapter forwarding per-session `options.env` inherits the footgun and must apply the same whitelist. Documented, not silently assumed.

**9.7 有界保留 + 信任模型的诚实（Sec-F6、F7）。** 轮转维持一个**有界环形缓冲**（最大数量 / 总字节，drop-oldest 丢最旧）——捕获的文件是操作者保留策略下的秘密。operator-lock（9.2）是一条**引擎前端**保证；而 **standalone 二进制信任其启动环境**——转发按会话 `options.env` 的外部适配器继承了这把「自伤枪（footgun）」，必须应用相同的白名单。此点被写入文档，而非默默假设。

**9.8 Diagnostics visibility in hybrid (Arch-7 + N2).** The SDK sets the child's stderr to `"ignore"` unless `options.stderr` is set. So the D6 capture warning + fail-closed messages MUST be surfaced through a channel the engine reads (`wire.ts` logs them itself, since the hook runs in-process) — not the child stderr, which is discarded. **Invariant (N2):** because raw frames now live *in the engine process*, diagnostic/error logs MUST NOT include `raw` — a careless `log.error("emit failed", record)` would leak plaintext prompts/secrets into engine logs (a leak the old subprocess-JSONL design structurally prevented). Diagnostics log only `seq`/`dir`/`frameType`/`frameSubtype`/`correlationId`, the same discipline as `record.ts`'s key-whitelist.

**9.8 hybrid 中的诊断可见性（Arch-7 + N2）。** 除非设置了 `options.stderr`，SDK 会把子进程 stderr 设为 `"ignore"`。因此 D6 的捕获警告 + fail-closed 消息必须经由一条引擎能读到的通道浮现（`wire.ts` 自己记录它们，因为钩子在进程内运行）——而不是走被丢弃的子进程 stderr。**不变量（N2）：** 因为原始帧现在活*在引擎进程内*，诊断/错误日志绝不能包含 `raw`——一句粗心的 `log.error("emit failed", record)` 会把明文 prompt/秘密泄漏进引擎日志（这正是旧的子进程-JSONL 设计在结构上防住的泄漏）。诊断只记录 `seq`/`dir`/`frameType`/`frameSubtype`/`correlationId`，与 `record.ts` 的键白名单同一套纪律。

## 9b. Config surface (`CLAUDE_ACP_SHIM*`) / 配置面（`CLAUDE_ACP_SHIM*`）

| Env | Default | Meaning |
|-----|---------|---------|
| `CLAUDE_ACP_SHIM` | `off` | `on` = engine auto-wires the in-process tap (hybrid, D7). |
| `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` | — | Real `claude` path — **standalone bin only** (hybrid gets it from the seam). |
| `CLAUDE_ACP_SHIM_OUT` | — | File/dir for JSONL (mode `0600`/`0700`, §9.6). Absent → no JSONL. |
| `CLAUDE_ACP_SHIM_CAPTURE` | `off` | `frames` = include `raw` + preview traces (content-bearing, §8/§9.1). |
| `CLAUDE_ACP_SHIM_TRACE` | `off` | `on` = classification-only trace (§9.1). |
| `CLAUDE_ACP_SHIM_ROTATE_BYTES` | `104857600` | JSONL rotation threshold. |
| `CLAUDE_ACP_SHIM_RETAIN` | `8` | Max rotated files in the bounded ring (§9.7). |

Fail-closed at startup on contradictions (e.g. `CAPTURE=frames` with no `OUT`). All shim vars are operator-locked (§9.2, §9.7).

启动时遇到矛盾配置即 fail-closed（例如 `CAPTURE=frames` 却没有 `OUT`）。所有 shim 变量都受 operator-lock 保护（§9.2、§9.7）。

## 10. Non-goals this iteration (roadmap, not cut) / 本轮迭代的非目标（路线图上，而非砍掉）

- **Governance enforcement (Stage 5)** — mutate/deny are stubs.
  - **治理强制（阶段 5）**——mutate/deny 是桩。
- **Frame→turn reducer / unified per-turn shim telemetry** — hybrid engine already has `TurnRecord`s; a below-SDK reducer duplicating Stage 4 is deferred (§5).
  - **Frame→turn reducer / 统一的逐轮 shim 遥测**——hybrid 引擎已有 `TurnRecord`；一个重复阶段 4 的、SDK 之下的 reducer 被推迟（§5）。
- **Downstream columnar/SQLite compaction** of the JSONL — engine-side/offline analytics.
  - JSONL 的**下游列式/SQLite 压实（compaction）**——引擎侧/离线分析。
- **Network exporter inside the tap** — precluded by Method C (D3).
  - **tap 内部的网络导出器**——被 Method C 排除（D3）。
- **Persistent raw-audit sink** (content-bearing → durable store) — needs Stage-5 redaction first (fail-closed-for-audit); this iteration writes local JSONL under explicit opt-in only.
  - **持久化的 raw-审计 sink**（承载内容 → 持久存储）——需要先有阶段 5 的脱敏（fail-closed-for-audit）；本轮迭代只在显式选择加入（opt-in）时写本地 JSONL。

## 11. Cross-platform / runtime (review Arch-8) / 跨平台 / 运行时（复审 Arch-8）

> **[as-built, updated 2026-07-08]** The shipped `bin/claude-acp-shim` is an **extensionless bin with a `#!/usr/bin/env bun` shebang** (the project runs on Bun; the bun shebang suffices for the foreign-Unix wiring). The **node-runnable bundled `.mjs`** (once a roadmap follow-up) **is now shipped**: `bun run build` emits `dist/claude-acp-shim.mjs` from a dedicated `.ts` entry (`src/shim/standalone-entry.ts`) with a `#!/usr/bin/env node` shebang + exec bit, `--target=node`. The shim host (`main.ts`) is runtime-agnostic (zero Bun deps, verified) so it runs identically under node and bun; a subprocess smoke (`test/dist-smoke.test.ts`) drives the built `.mjs` under **real node** with byte-exact passthrough. **Known limitation (NOT closed):** the host's real-cli spawn (`main.ts:133`) is a bare `spawn(exe, args)` — it does **not** replicate the SDK's prepend-runtime logic, so a **JS** real-cli still fails (native binaries and shebang'd scripts are fine). The hybrid wiring (`CLAUDE_ACP_SHIM=on`, in-process) sidesteps the bin entirely and is the recommended default.
>
> **[as-built，更新于 2026-07-08]** 已发布的 `bin/claude-acp-shim` 是一个**无扩展名、带 `#!/usr/bin/env bun` shebang 的二进制**（项目跑在 Bun 上；bun shebang 对外部-Unix 接线已足够）。**可用 node 运行的打包 `.mjs`**（曾是路线图后续项）**现已发布**：`bun run build` 从一个专用 `.ts` 入口（`src/shim/standalone-entry.ts`）产出 `dist/claude-acp-shim.mjs`，带 `#!/usr/bin/env node` shebang + 可执行位、`--target=node`。shim 宿主（`main.ts`）与运行时无关（零 Bun 依赖，已验证），因此在 node 和 bun 下运行一致；一个子进程冒烟测试（`test/dist-smoke.test.ts`）在**真实 node** 下驱动构建出的 `.mjs`，做逐字节精确透传。**已知限制（尚未关闭）：** 宿主的 real-cli spawn（`main.ts:133`）是一个裸的 `spawn(exe, args)`——它**不**复制 SDK 的前置运行时（prepend-runtime）逻辑，所以 **JS** real-cli 仍会失败（原生二进制和带 shebang 的脚本没问题）。hybrid 接线（`CLAUDE_ACP_SHIM=on`，进程内）完全绕开该二进制，是推荐的默认方式。
>
> **Correction to the bullet below:** empirically (`grep execPath sdk.mjs` = 0) the SDK does **not** prepend `node|bun` when `pathToClaudeCodeExecutable` is a `.mjs`; it `spawn`s the path **directly**. That is why the shipped `.mjs` needs a real shebang + exec bit (both provided). The "SDK runs `node|bun <shim>`" wording below is inaccurate for this SDK version and is kept only for historical record.
>
> **对下方要点的更正：** 经实证（`grep execPath sdk.mjs` = 0），当 `pathToClaudeCodeExecutable` 是一个 `.mjs` 时，SDK **不**前置 `node|bun`；它**直接** `spawn` 该路径。这正是为何已发布的 `.mjs` 需要真实的 shebang + 可执行位（两者都已提供）。下方「SDK 运行 `node|bun <shim>`」的措辞对本 SDK 版本不准确，仅作历史记录保留。

- Point `pathToClaudeCodeExecutable`/`CLAUDE_CODE_EXECUTABLE` at the **`.mjs`**, not an extensionless bin: the SDK's `CB(path)` treats non-`.js/.mjs/...` paths as native binaries and execs them directly (no shebang on Windows). A `.mjs` → SDK runs `node|bun <shim>` cross-platform. Ship the extensionless bin only for the foreign-Unix case.
  - 把 `pathToClaudeCodeExecutable`/`CLAUDE_CODE_EXECUTABLE` 指向 **`.mjs`**，而非无扩展名二进制：SDK 的 `CB(path)` 把非 `.js/.mjs/...` 的路径当作原生二进制并直接 exec（Windows 上无 shebang）。一个 `.mjs` → SDK 跨平台运行 `node|bun <shim>`。只为外部-Unix 情形发布那个无扩展名二进制。
- ~~The script-path host is launched under the **SDK's own runtime** (`bun` if the SDK runs under bun, else `node`) — the shebang is ignored.~~ **[corrected 2026-07-08 — see banner]** empirically the SDK does NOT prepend a runtime for a `.mjs` at `pathToClaudeCodeExecutable`; it `spawn`s it directly, so the shebang + exec bit ARE used (both shipped on `dist/claude-acp-shim.mjs`). The tap host must be **runtime-agnostic** (node + bun) and, if it must spawn a **JS** real-cli, replicate the SDK's prepend-runtime logic (`spawn(real)` fails on a `.js`). For the default native-binary real, direct spawn is fine.
  - ~~脚本路径宿主是在 **SDK 自己的运行时**下启动的（SDK 跑在 bun 下就用 `bun`，否则 `node`）——shebang 被忽略。~~ **[已于 2026-07-08 更正——见 banner]** 经实证，对位于 `pathToClaudeCodeExecutable` 的 `.mjs`，SDK **不**前置运行时；它直接 `spawn` 它，因此 shebang + 可执行位**会**被使用（两者都随 `dist/claude-acp-shim.mjs` 发布）。tap 宿主必须**与运行时无关**（node + bun），并且如果它必须 spawn 一个 **JS** real-cli，则要复制 SDK 的前置运行时逻辑（`spawn(real)` 对 `.js` 会失败）。对默认的原生二进制 real，直接 spawn 就行。
- `NODE_OPTIONS` is deleted by the SDK before spawn — the host cannot rely on it.
  - `NODE_OPTIONS` 在 spawn 前被 SDK 删除——宿主不能依赖它。

## 12. Testing / 测试

- **Unit:** decode (framing / partial line / unknown frame / correlation); record serializer (CAPTURE gate drops `raw`); intercept seam identity; config (defaults, contradictions fail-closed); **operator-lock strip** (client `options.env` shim vars rejected AND client `options.spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr` cannot displace the tap, 9.2/N1); **env compose** (child keeps PATH/API key, 9.3); **child-env sanitize** (CLAUDE_CODE_EXECUTABLE deleted, SHIM=off, 9.4).
  - **单元测试：** decode（分帧 / 半行 / 未知帧 / 关联）；record 序列化器（CAPTURE 门丢弃 `raw`）；intercept 缝隙的恒等性；config（默认值、矛盾即 fail-closed）；**operator-lock 剥离**（客户端 `options.env` shim 变量被拒绝，且客户端 `options.spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr` 无法顶替 tap，9.2/N1）；**env 组装**（子进程保住 PATH/API key，9.3）；**子进程环境擦洗**（CLAUDE_CODE_EXECUTABLE 被删除、SHIM=off，9.4）。
- **Integration (both hosts):** feed recorded stream-json fixtures ([`test/fixtures/`](../../test/fixtures)) through (a) the bin and (b) the spawn-hook; assert **stdout bytes == stdin passthrough bytes** (independent oracle) AND records produced; **crash-partial** (kill mid-stream → JSONL parses to last complete record); **backpressure** (slow consumer → bounded memory, 3/§Arch-6); **orphan** (kill the host → no stranded claude, 9.5); **graceful teardown (hybrid, §6b oracle)** — on normal query close the child observes stdin EOF and exits via `gracefulShutdown` (NOT the 2 s hard-kill), and on cancel the child is dead within grace+ε: the independent oracle that stdin-`end()` propagation + `opts.signal` forwarding are actually wired; **file perms** `0600`/`0700` (9.6).
  - **集成测试（两个宿主）：** 把录制的 stream-json fixtures（[`test/fixtures/`](../../test/fixtures)）分别喂过 (a) 二进制和 (b) spawn-hook；断言 **stdout 字节 == stdin 透传字节**（独立 oracle）**且**产出了记录；**崩溃-半截**（流中途 kill → JSONL 能解析到最后一条完整记录）；**背压**（慢消费者 → 有界内存，3/§Arch-6）；**孤儿**（kill 宿主 → 无遗留 claude，9.5）；**优雅拆卸（hybrid，§6b oracle）**——正常 query 关闭时子进程观察到 stdin EOF 并经 `gracefulShutdown` 退出（而非 2 秒硬杀），取消时子进程在 grace+ε 内死亡：作为「stdin-`end()` 传播 + `opts.signal` 转发确实接好了」的独立 oracle；**文件权限** `0600`/`0700`（9.6）。
- **E2E (real-claude gate, opt-in):** `CLAUDE_ACP_SHIM=on` end-to-end turn under the hybrid hook; assert the turn completes AND the `ShimFrameSink` sees below-SDK frames. Behind the scenarios real-claude gate ([`scenarios/README`](../../scenarios)).
  - **E2E（真实 claude 门禁，opt-in）：** 在 hybrid 钩子下跑 `CLAUDE_ACP_SHIM=on` 的端到端一轮；断言该轮完成**且** `ShimFrameSink` 看到了 SDK 之下的帧。位于 scenarios 的真实 claude 门禁之后（[`scenarios/README`](../../scenarios)）。

## 13. Not-adopted alternatives (recorded) / 未采纳的备选方案（记录在案）

- **Env-var+bin mechanism for hybrid** — rejected for hybrid (Arch-1/3/5 footguns); kept for the foreign wiring where it's unavoidable. (D7)
  - **为 hybrid 用「环境变量 + 二进制」机制**——对 hybrid 拒绝（Arch-1/3/5 的自伤枪）；在无法避免的外部接线中保留。（D7）
- **`require.resolve` of the SDK cli for hybrid real-claude resolution** — rejected (native/musl/bunfs, no exported resolver). (§7)
  - **用 `require.resolve` 解析 SDK cli 来做 hybrid 的真实 claude 解析**——拒绝（原生/musl/bunfs，无导出的解析器）。（§7）
- **Feeding shim frames into the content-free `TurnRecord` sink** — rejected (schema + content mismatch; would need a frame→turn reducer duplicating Stage 4). New `ShimFrameSink` instead. (§5, Arch-4)
  - **把 shim 帧喂进不含内容的 `TurnRecord` sink**——拒绝（schema + 内容不匹配；会需要一个重复阶段 4 的 frame→turn reducer）。改用新的 `ShimFrameSink`。（§5，Arch-4）
- **Per-subprocess network exporter (HTTP/OTEL) in the shim** — rejected (duplicates Stage 4 in the wrong layer). Method C. (D3)
  - **在 shim 中每子进程一个网络导出器（HTTP/OTEL）**——拒绝（在错误的层重复阶段 4）。用 Method C。（D3）

## 14. Review provenance / 复审来源

Two adversarial reviews (2026-07-08) drove v0.2. **Architecture/feasibility** (verdict FIX-THEN-SHIP): adopt `spawnClaudeCodeProcess` for hybrid (Arch-2, → D7), env-replace (Arch-3, §9.3), ShimFrameSink not TurnRecord sink (Arch-4, §5), orphan mechanism (Arch-5, §9.5), backpressure (Arch-6, §3), stderr swallowed (Arch-7, §9.8), cross-platform runtime (Arch-8, §11), version.ts scope (Arch-9, §8), argv discipline (Arch-10, §7). **Security** (verdict FIX-DEFAULTS-THEN-SHIP): trace content-bearing (F1, §9.1), operator-lock seam (F2, §9.2), file perms (F3, §9.6), child-env recursion (F4, §9.4), orphan (F5, §9.5), retention (F6, §9.7), standalone trust (F7, §9.7); confirmed §D6 (content default-off) and §5 (separate streams) sound. **Closure (round 2):** security verified F1/F3/F4/F5/F6/F7 resolved and raised N1 (widen §9.2 operator-lock to reject client `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr`, not just env) + N2 (§9.8 diagnostics must never log `raw`) — both folded here → security verdict SECURE-DEFAULTS-OK. **Architecture closure (round 2):** 9/10 findings AGREED; one MAJOR spec-completeness gap raised — pin the hybrid `SpawnedProcess` wrapper contract (stdin `end()`→child EOF propagation, `opts.signal`→real-spawn forwarding, kill/getter/listener delegation, backpressure) + a graceful-teardown integration oracle — folded here as §6b + §12. **Both loops fully closed:** security → SECURE-DEFAULTS-OK; architecture → FINAL SIGN-OFF, all 10 findings AGREED, verdict SHIP (design-level, no blocking architecture issues). All findings adopted.

两份对抗式复审（2026-07-08）驱动了 v0.2。**架构/可行性**（结论 FIX-THEN-SHIP，先修再发）：为 hybrid 采用 `spawnClaudeCodeProcess`（Arch-2，→ D7）、env 替换（Arch-3，§9.3）、用 ShimFrameSink 而非 TurnRecord sink（Arch-4，§5）、孤儿机制（Arch-5，§9.5）、背压（Arch-6，§3）、stderr 被吞（Arch-7，§9.8）、跨平台运行时（Arch-8，§11）、version.ts 的作用范围（Arch-9，§8）、argv 纪律（Arch-10，§7）。**安全**（结论 FIX-DEFAULTS-THEN-SHIP，先修默认再发）：trace 承载内容（F1，§9.1）、operator-lock 缝隙（F2，§9.2）、文件权限（F3，§9.6）、子进程环境递归（F4，§9.4）、孤儿（F5，§9.5）、保留（F6，§9.7）、standalone 信任（F7，§9.7）；确认 §D6（内容默认关闭）与 §5（分离的流）稳妥。**收口（第二轮）：** 安全侧验证 F1/F3/F4/F5/F6/F7 已解决，并提出 N1（把 §9.2 operator-lock 扩大到拒绝客户端 `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr`，而不仅是 env）+ N2（§9.8 诊断绝不能记录 `raw`）——两者都已折入此处 → 安全结论 SECURE-DEFAULTS-OK。**架构收口（第二轮）：** 10 项发现有 9 项 AGREED；提出一处 MAJOR 的规格完整性缺口——钉死 hybrid `SpawnedProcess` 包装器契约（stdin `end()`→子进程 EOF 传播、`opts.signal`→真实 spawn 转发、kill/getter/listener 委托、背压）+ 一个优雅拆卸集成 oracle——折入此处作为 §6b + §12。**两个回路都完全闭合：** 安全 → SECURE-DEFAULTS-OK；架构 → FINAL SIGN-OFF，全部 10 项发现 AGREED，结论 SHIP（设计层面，无阻塞性架构问题）。所有发现均已采纳。
