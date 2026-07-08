# Telemetry — the governance telemetry pipeline / 遥测——治理遥测管道

One-line purpose: emit one **content-free** per-turn metadata record (tokens, cost, timing, tool-name counts, stop reason) to an OTEL or HTTP sink, so an operator can observe usage/cost/latency across a deployment — with **no prompt, tool-arg, or assistant content ever leaving**.

一句话目的:向一个 OTEL 或 HTTP sink 发出每轮一条**内容无关**的元数据记录(token、成本、时延、工具名计数、停止原因),让 operator 能在一个部署里观察用量/成本/时延——且**绝不让任何提示词、工具入参或助手内容离开**。

## When to use / 何时使用

Turn this on when you run the **server** (WS/HTTP) mode for multiple clients — or the stdio agent — and want per-turn observability wired into your OTEL collector or an HTTP/NDJSON endpoint. The default mode is `server` (on in server transports), but telemetry only actually runs once you point it at a sink endpoint; a bare server/stdio with no endpoint boots telemetry-free. Leave `CLAUDE_ACP_TELEMETRY=off` to disable entirely.

当你为多个客户端跑**服务器**(WS/HTTP)模式——或 stdio 智能体——并想把逐轮可观测性接进你的 OTEL collector 或一个 HTTP/NDJSON 端点时,开启它。默认模式是 `server`(在服务器传输上开启),但遥测只有在你把它指向一个 sink 端点后才真正运行;一个没有端点的裸服务器/stdio 会以无遥测启动。设 `CLAUDE_ACP_TELEMETRY=off` 则完全禁用。

## What a record contains / 一条记录包含什么

Each turn produces one `TurnRecord` at settle — **content-free by construction** (a closed set of metadata primitives, enforced at the sink boundary by a key-whitelist serializer + a negative test, not just a type):

每轮在 settle 时产出一条 `TurnRecord`——**按构造内容无关**(封闭的元数据原语集,在 sink 边界由 key 白名单序列化器 + 负测试强制,而非仅靠类型):

- `ts`, `sessionId`, `transport` (`stdio`/`ws`/`http`), `model?`, `stopReason` (`end_turn`/`cancelled`/`error`/…)
- `usage?` (input/output/cache-read/cache-write/total tokens + `costUsd?`) — **optional**: a cancelled/error turn carries none, yet still produces a record (`stopReason` + `timing` + `tools`)
- `timing` (`ttftMs?` + `durationMs`), `tools` (tool NAME → count; names are not content), `numTurns?`, `retries?`

Counters (tokens, cost, active-time) are emitted as OTEL **metrics** with the binary's names (`claude_code.token.usage`, `claude_code.cost.usage`, `claude_code.active_time`) + attributes; the per-turn event (ttft/duration/tools) rides an OTLP **log record**. The HTTP sink batch-POSTs one NDJSON `TurnRecord` per line.

计数器(token、成本、活跃时长)作为 OTEL **metric** 发出,用二进制的名字(`claude_code.token.usage`、`claude_code.cost.usage`、`claude_code.active_time`)+ 属性;逐轮事件(ttft/时长/工具)搭在 OTLP **log** 记录上。HTTP sink 批量 POST 每行一条 NDJSON `TurnRecord`。

## Minimal examples / 最小示例

OTEL collector over OTLP/HTTP (the default sink kind), server mode:

经 OTLP/HTTP 的 OTEL collector(默认 sink 类型),服务器模式:

```sh
CLAUDE_ACP_MODE=server CLAUDE_ACP_PORT=8788 CLAUDE_ACP_AUTH_TOKEN=$(openssl rand -hex 32) \
CLAUDE_ACP_TELEMETRY=server \
CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT=https://otel-collector.internal:4318 \
CLAUDE_ACP_TELEMETRY_HEADERS='authorization=Bearer abc123,x-tenant=team-a' \
bunx claude-acp
```

HTTP/NDJSON sink, telemetry on for stdio too:

HTTP/NDJSON sink,stdio 也开启遥测:

```sh
CLAUDE_ACP_TELEMETRY=all \
CLAUDE_ACP_TELEMETRY_SINK=http \
CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT=https://ingest.internal/telemetry \
bunx claude-acp
```

## Relevant env vars / 相关环境变量

Defaults below are the exact values from [`../../src/pipeline/config.ts`](../../src/pipeline/config.ts). For the complete grouped `CLAUDE_ACP_*` index, see [Configuration reference](configuration.md).

下方默认值取自 [`../../src/pipeline/config.ts`](../../src/pipeline/config.ts) 的精确值。完整的 `CLAUDE_ACP_*` 分组索引见 [Configuration reference](configuration.md)。

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_TELEMETRY` | `server` | `off` (never) · `server` (ws/http only, default) · `all` (incl. stdio). Runs only once a sink endpoint is set (operator opt-in); a bare server/stdio with no endpoint boots telemetry-free |
| `CLAUDE_ACP_TELEMETRY_SINK` | `otlp` | `otlp` (OTEL metrics + OTLP log) or `http` (NDJSON POST). Determines which endpoint var is required |
| `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT` | — | OTLP endpoint (metrics + logs) — required when `SINK=otlp` and enabled |
| `CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT` | — | HTTP/NDJSON endpoint — required when `SINK=http` and enabled |
| `CLAUDE_ACP_TELEMETRY_HEADERS` | — | static export headers, `k=v,k=v` (bearer/tenant) sent with every export |
| `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE` | `0` | set `1` to permit a cleartext `http://` sink endpoint on a trusted network |
| `CLAUDE_ACP_TELEMETRY_BUFFER_MAX` | `1000` | ring-buffer cap; on overflow the oldest record is dropped + counted (fail-open) |

Telemetry config is **operator-locked + env-only** — never client-overridable via `_meta` (a tenant must not silence or redirect its own telemetry). A present-but-invalid endpoint (malformed, or cleartext `http://` without `_ALLOW_INSECURE=1`) **fails closed at startup** — a misconfigured operator learns immediately. A *missing* endpoint is not an error: it simply means telemetry is off, so an existing deployment boots unchanged.

遥测配置**由 operator 锁定且仅经 env**——绝不经 `_meta` 由客户端覆盖(租户不得静默或改道自己的遥测)。一个存在但非法的端点(格式错误,或无 `_ALLOW_INSECURE=1` 的明文 `http://`)在**启动时 fail-closed**——配错的 operator 立即得知。一个*缺失*的端点不是错误:它只表示遥测关闭,故既有部署照常启动。

## Gotchas & security notes / 注意事项与安全说明

- **Content-free by construction.** The record is a closed set of metadata primitives; the sink boundary uses a **key-whitelist serializer** (an accidental extra field is dropped, not shipped) plus a negative test that fails if any content-bearing field is added. Telemetry sits *after* persist-redaction on the pipeline, so "redaction before sink" holds literally (a no-op on a content-free record, not an exemption). Tool *names* and `sessionId` are the only identifiers on the wire; `sessionId` is client-supplied and lands verbatim (an operator wanting opacity can hash it — a deferred toggle).
- **按构造内容无关。** 记录是封闭的元数据原语集;sink 边界用 **key 白名单序列化器**(误加的字段被丢弃,不发出)加一个负测试——若加入任何含内容字段则失败。遥测位于管道上 persist 脱敏*之后*,故「sink 前脱敏」字面成立(对内容无关记录是 no-op,非豁免)。工具*名*与 `sessionId` 是线上仅有的标识符;`sessionId` 由客户端提供、原样落地(想要不透明的 operator 可哈希它——一个推迟的开关)。
- **Fail-open, never blocks a turn.** `emit` never throws or awaits the network; a background flusher batches + retries with backoff. A dead collector degrades telemetry only — the turn settles regardless. Overflow drops the oldest record and counts it (surfaced as a periodic diagnostic).
- **fail-open,绝不阻塞轮次。** `emit` 绝不抛错或 await 网络;后台 flusher 批处理 + 退避重试。挂掉的 collector 只降级遥测——轮次照常 settle。溢出丢弃最旧记录并计数(作为周期性诊断呈现)。
- **Flushed on shutdown.** `sink.flush()` is wired into the server SIGTERM/SIGINT handler (before `process.exit`) and the stdio exit path, so a clean shutdown doesn't drop the last N buffered records. Hard-crash loss is accepted (fail-open).
- **关停时 flush。** `sink.flush()` 接进服务器 SIGTERM/SIGINT 处理器(在 `process.exit` 之前)与 stdio 退出路径,故干净关停不丢最后 N 条缓冲记录。硬崩溃丢失可接受(fail-open)。
- **HTTPS required.** No cleartext telemetry on a routable interface unless the operator explicitly opts in with `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE=1` on a trusted network.
- **强制 HTTPS。** 除非 operator 在受信网络上显式以 `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE=1` 选择启用,否则可路由接口上无明文遥测。

**Known limitations (deferred):** under a **steer** (two concurrent same-session turns), the per-turn tool tally can't be attributed apart (ACP frames carry no turn id) — `stopReason`/usage/cost are unaffected (they ride the settle outcome, not the tally). HTTP/SSE server clients are stamped `transport: "ws"` (the one factory can't tell ws from streamable-HTTP yet).

**已知限制(推迟):** 在一次 **steer**(两个并发同会话轮)下,逐轮工具计数无法分开归属(ACP 帧无轮次 id)——`stopReason`/用量/成本不受影响(它们搭在 settle 结果上,非计数)。HTTP/SSE 服务器客户端被标为 `transport: "ws"`(单个工厂尚不能区分 ws 与可流式 HTTP)。

## See also / 参见

- **Design (authoritative):** [`../governance-pipeline-telemetry-design.md`](../governance-pipeline-telemetry-design.md) — the two-seam pipeline, the `TurnRecord` contract, the OTEL-vs-HTTP sink, and the config semantics (§6/§12).
- **Sibling pages:** [Server mode](server-mode.md) · [Below-SDK tap](below-sdk-tap.md) · [Security & operations](security-and-operations.md) · [Configuration reference](configuration.md).
