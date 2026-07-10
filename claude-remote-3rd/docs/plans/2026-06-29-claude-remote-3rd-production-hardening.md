# Plan — claude-remote-3rd 生产级化(保 Role-4、运维硬化、重基准文档)

## Context

三路审计:Role-4 替代器质量高,但作联网服务缺周界/性能韧性/可观测性。用户要全面优化、可重写,git 兜底。**边界(已定):保留 Role-4 鉴权 no-op(真 CLI 仍连得进),只加运维硬化;同步重基准 spec/decisions/roles + 新 ADR。** 计划经对抗复审修订:**先可观测→再周界→最后性能**(性能动持久化核心、风险最高,放最后且等可观测能探测丢写)。每 phase 独立绿 + pathspec 提交 + 复审闭环。多会话共享树,开工前 list 协调。

## Phase 1 — 可观测性(先做,纯增量、低险)

- **共享结构化 logger** `shared/log.mjs`(JSONL + level + `LOG_LEVEL`,零依赖);MA/rc-bridge 接入,rc-bridge `api/log.mjs` 包装过去。
- **correlation id(范围诚实)**:每 HTTP 请求 mint `req_<id>`,**控制面内**(MA→engine in-proc)透传 + 信封 success/error 都带(替换硬编码 `"req_local"` [routes/server.ts:19](claude-remote-3rd/managed-agents-api/routes/server.ts#L19));**跨数据面到真 CLI worker 无法传 header**,降级为 **session 级关联**(按 `sessionId`,我们可控)。
- **MA 请求/错误日志**:`handle()` 入口 + `ERR()` choke 记 method/path/status/reqid/dur(MA 现公开面零日志)。
- **健康面**:三 server 各 `GET /healthz`(live)/`/readyz`(ready)。
- **指标 + operator 拓宽**:零依赖计数器(live sessions/events/push decisions/SSE subs);`/_state` 补 `notifications.lastDecision`。`/metrics` 可选、不引依赖。
- **补静默失败可见**:store 损坏重置、未接 `sendToWorker` no-op、`onWorkerEvent` catch、畸形 prefs PUT 丢弃——都 warn。

## Phase 2 — 周界硬化(保 Role-4)

- **绑定可配、默认 `127.0.0.1`**:修 ccr-ingress `0.0.0.0`([transport.mjs:37](claude-remote-3rd/ccr-ingress/src/transport.mjs#L37),Critical)+ MA `main.ts`(漏 hostname=默认全网卡);env `*_BIND` 显式才放开。**复审已证 /etc/hosts→127.0.0.1,loopback 绑定不破 e2e。**
- **上限(DoS/footgun 守卫)**:body 大小、event-batch 长度、并发会话(强制 `max_sessions`)、SSE 连接数。**loopback 单租户、单 CLI,不做 per-ip 限流**(过度设计)。
- **crash guard + 优雅关停**:三 server 装 `unhandledRejection`/`uncaughtException`;关停**仅** drain SSE + store final flush + close listeners + stop **进程内 cloud Session**——**不**去 kill orchestrator spawn 的 worker(违 lease-reclaim + WSL-orphan 设计,由 worker 自身 stdio-self-exit + 租约回收处置)。
- **错误信封 + 脱敏(限范围)**:统一**仅内部 5xx/crash**信封;**保持** ccr 字节级 wire([test-selfcheck.mjs](claude-remote-3rd/ccr-ingress/test-selfcheck.mjs))与 MA 的 Anthropic-compat 4xx 形状不变;body 脱敏/大小闸**置于 `appendWire` 记录原始 body 之后**,不破观测保真。work-secret/token 不进控制面日志(脱敏扩到 body 字段)。

## Phase 3 — 性能:MA 事件日志解耦(最后,最小化、保同步durability)

真凶单一:`appendEvent`→`persist()` 每条事件全 catalog `JSON.stringify`+fsync = O(会话累计事件)二次增长([core/store.ts:49-76](claude-remote-3rd/managed-agents-api/core/store.ts#L49))。

- 事件改 **per-session append-only** `events/<sid>.jsonl`:`appendEvent` 只 `appendFileSync` 一行(**同步、O(1) 均摊、写即 durable**——不引入 async/coalesce,**不动 ADR-013 同步durability**)。catalog 摘掉 events 后变小、仅 agent/env/session 变更时原子重写。
- load:读 catalog + 枚举 `events/*.jsonl` 逐行重放进内存 Map(`listEvents` 内存 slice 语义不变)。**torn last line 容忍**:逐行 parse、丢弃尾部残行(**非**整文件隔离——那会丢整会话史);catalog 仍走原子+`.corrupt` 隔离。
- **in-memory 默认契约保持**:`events/` 目录与 jsonl 写一律 gate 在 `this.file !== null`([store.persist.test.ts:10-21](claude-remote-3rd/managed-agents-api/test/store.persist.test.ts#L10) 须仍绿)。
- rc-bridge engine 不改(state 小、queue 操作有界,审计判定在档内;无 events 乘数)。
- 测:appendEvent 不重写 catalog(spy fs)、N 事件 O(1) 均摊、重启重放一致、尾残行被容忍、in-memory 仍零落盘。

## Phase 4 — 重基准活文档

- spec/decisions/roles 更到「production-hardened, Role-4-preserving」;**新 ADR**(可观测性、周界=绑定+上限非鉴权、优雅关停范围、事件日志解耦);roles.md 明确「鉴权 no-op 仍是替代器设计,周界靠绑定+限额」。**ADR-013 无需放松**(持久化仍同步)。ROADMAP/CHANGELOG/README/per-member README 同步。

## 验证(每 phase)

- MA/rc-bridge/ccr-ingress/compose 各 `bun test` 绿 + selfcheck 字节不破;新增单测;source tsc-clean。
- opt-in 连入档 `cli-validate`(零计费)不回归;joint/bridge-turn 仅 gate 检查。
- 每 phase 末对抗复审闭环;Phase 4 末一道合并态全局收尾审(跨件 doc 对账 tracked + auto-memory)。

## 节奏
体量大、可能跨会话。每 phase 多个绿提交、不留红树;本会话从 Phase 1(可观测)起按预算推进,边界处提炼交接。
