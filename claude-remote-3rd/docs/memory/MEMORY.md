# claude-remote-3rd 记忆索引

claude-remote-3rd 子项目专属记忆(从根 `docs/memory/` 迁入)。语言规范见仓库根用户级 CLAUDE.md。

- [文档双语写法](bilingual-docs-claude-remote-3rd.md) — 本子项目文档双语交替（英文段→中文段，英文在先，项目排版约定）；用户母语中文
- [claude 二进制提取标准法](cc-binary-extraction-canonical.md) — 整 app 末尾连续 CJS，用 control/tools/extract-bundle.mjs→refs/claude-code-<ver>/；锚字面量非短 id
- [remote-control 与 ccr 分工](merge-remote-control-into-ccr-pending.md) — 不合并：control=控制面+协议图+observatory，ingress=数据面实证；与 amber-owl 绿灯
- [第三方 RC E2E + worker 足迹](third-party-rc-e2e-and-worker-footprint.md) — 完整 E2E 达成；worker 留本地 transcript 未注册 peer；l1 隔离三件套+凭据陷阱
- [职责分界：通信层 vs 模型渠道](third-party-scope-comms-vs-model-channel.md) — 主管通信/框架/agent 层，模型渠道用户自管 out of scope；两道非鉴权闸
- [bun:test skip 惯用法](bun-test-skip-idiom-not-node-test.md) — bun:test 用 `test.skip`/`skipIf`，不认 node:test 的 `test(name,{skip},fn)`；抄 intercom 会静默失效、依赖可用时被掩盖，改完须在依赖不可用时实跑验 skip
- [长命 per-session query 已交付 + R1/session-id 实证](long-lived-query-shipped-and-r1.md) — acp-adapter local 后端切长命 query()+流式 consumer(B/C/D，`dcb2912`)，MA 经 ExecutionBackend 判别式共存；D-C 对真 claude 2.1.201 核验:options.sessionId 必须合法 UUID 且被 SDK 认(R1)、长命 query 形态(streaming Pushable+replay-user-messages+includePartialMessages)、session_id 从任意消息归一、in-place rewind=quiesce+全新 input 重建(不复用)；as-built 见 long-lived-query-phase-c-cutover.md
- [Phase E steering + setModel 已交付](steering-setmodel-shipped.md) — acp-adapter 长命后端加 in-flight steer/queue + setModel(config-option 面) + forced-interrupt(T1-T8,`f8335eb`..`8c6c441`);判别子对真 claude 实证(D-E 门 claude 2.1.186 PASSED);RC-5 orphan 陷阱(steer 取代不 bump、user-cancel/interrupt 才 bump);manager 曾丢 `_meta`(T7 真 bug);REORDER 误标 steered 仅 fake 可造;RC-1 promptPending 同步计数器堵竞态、setModel 用 configBusy 不拒 isBusy(B3);权威活文档=steering-setmodel-as-built.md
- [Bun.serve + SDK 流式 HTTP/SSE 两个坑](bun-serve-sse-header-prime-and-idle-timeout.md) — AcpServer.handleRequest 接 Bun.serve 跑 SSE:①header-flush 死锁(Bun 扣头到首字节 vs 客户端先等头再 POST)→前置 `:\n\n` 强制 flush;②idle-reap(默认 10s<SDK 15s keep-alive)→`idleTimeout:255`;完整证据在 acp-adapter/src/server/sse-prime.ts,WS 不受影响,invariant 测试代 flaky wall-clock 测试
- [MCP 工具结果被拍平成文本](mcp-tool-results-flatten-to-text.md) — MCP 工具(自建 createSdkMcpServer 或外部 server)结果里非 text/image 块被 CC 桥拍平成固定格式文本再进流(`[Resource link: name] uri`),reducer 只见文本;native resource_link/web_search_result 只能靠 Anthropic 第一方 server tool(不走 MCP、默认不 provision、计费);据此 web_search 特性发 markdown 文本;PoC dab7c06 + design §3
