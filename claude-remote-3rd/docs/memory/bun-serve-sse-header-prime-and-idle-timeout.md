# Bun.serve + SDK 流式 HTTP/SSE 的两个坑（header-prime + idleTimeout）

把 `@agentclientprotocol/sdk` 的 `AcpServer.handleRequest`（Fetch 标准）接到 `Bun.serve({ fetch })` 上跑 streamable HTTP/SSE 时，有两个 Bun 特有行为会让它默认不可用，必须包一层修：

1. **header-flush 死锁** — Bun 扣住流式 `Response` 的响应头，直到 body 吐出第一个字节；但 streamable-HTTP 客户端会先 `await` SSE GET 的响应头（`onOpen`）**再** POST session 消息，而 SDK 的 SSE body 在那个 POST 之前是静默的 → 互等，只有 SDK 的 15s keep-alive 能打破 → 首个 server→client turn 卡 ~15s。修法：给每个 `text/event-stream` 响应体前置一个 keep-alive 注释 `:\n\n`（与 SDK 的 `serializeSseKeepAlive` 逐字节相同、被 SSE parser 忽略），强制 Bun 立刻 flush 头。

2. **idle-reap** — Bun 默认 `idleTimeout`（10s，effective reap ~12s，实测 idle=2→~4s、idle=10→~12s，是 `idleTimeout+常数`、非严格 2×）短于 SDK 的 15s SSE keep-alive → 安静但活着的流（首 token 耗时较久的 turn）在 keep-alive 能重置计时器之前就被 reap，客户端见 stream error。修法：`idleTimeout: 255`（> keep-alive；keep-alive 的写**会**重置 Bun idle 计时器）。WS 不受影响（Bun 自动协议 ping 撑着）。

**完整内容+探针证据落在代码里**（这里只留召回指针）：`claude-remote-3rd/acp-adapter/src/server/sse-prime.ts`（`primeSseHeaders` + `SSE_KEEPALIVE_SECONDS`/`SSE_IDLE_TIMEOUT_SECONDS` + 头部注释）。测试纪律：真·wall-clock straddle 测试在 Bun reap 边界天然 flaky（~idleTimeout+抖动），改用**快速 invariant 测试**（`idleTimeout > keepalive` 是充分条件）+ 把经验事实文档化，http parity 集成测试即 primeSse 的回归护栏。见 [[long-lived-query-shipped-and-r1]]（同一 acp-adapter server 线）。
