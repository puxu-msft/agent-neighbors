# 长命 per-session query 已交付(acp-adapter)+ R1/session-id 实证

acp-adapter 的 LOCAL 后端已从 per-prompt `query()` 切到 **一个长命 per-session `query()` + 流式 consumer**(Phase B/C/D,commit `bbb5e92`/`dcb2912`)。Managed-Agents 保留 per-turn `runTurn`,二者经 `session.ts` 的 `ExecutionBackend` 判别式(`{mode:"long-lived",createQuery}` vs `{mode:"per-turn",runTurn}`)共存;`getSessionMessages`/`forkSession` 后端共享。设计 + as-built + 四轮复审 + D-C 结果见 [`long-lived-query-phase-c-cutover.md`](../../acp-adapter/docs/long-lived-query-phase-c-cutover.md)(plan-of-record 见 `../../acp-adapter/docs/long-lived-query-plan.md`)。Phase E(FIFO 排队 / `setModel`/`interrupt`/`rewindFiles` 面 / checkpointing)推迟。

The acp-adapter LOCAL backend now runs ONE long-lived per-session `query()` + a streaming consumer (Phases B/C/D). Managed-Agents keeps per-turn `runTurn`; they coexist via an `ExecutionBackend` discriminant. As-built + reviews + the D-C gate result in the cutover doc above.

**未 POC 的形态已对真 `claude` 2.1.201 核验(D-C gate, `scenarios/dc-smoke.ts`)——记住这些硬事实:**

- **`options.sessionId` 必须是合法 UUID,且 SDK 认它(R1 成立)。** 非 UUID → `claude` 子进程 exit 1「Invalid session ID. Must be a valid UUID.」(SDK 把真 stderr 压成 minified;要看真错用 `options.stderr` 回调)。`init.session_id == 传入 id`,且**每条**消息都带同一 `session_id`。故 `newSession` 铸 `randomUUID()`;resume/fork 用既有 UUID。
- **长命 query 形态:** `query({ prompt: <streaming Pushable(async-iterable)>, options:{ sessionId|resume, includePartialMessages:true, extraArgs:{"replay-user-messages":""}, canUseTool, abortController } })`;控制方法(`interrupt`/`close`/`initializationResult`)只在 prompt 是 async-iterable 时存在。`initializationResult()` 先 await(映射 resume-not-found→`resourceNotFound`),init 帧**仍到达** consumer 的 `next()`(未被吞)。
- **session_id 归一从「任意」消息读、不止 `system:init`**(stock parity;init 万一被吞也不丢),drift 警告仍只看 init 的 `claude_code_version`。
- **in-place rewind = quiesce + 全新 input 重建**(不是复用 input):`Pushable` 的迭代器共享一份 queue,两个活 `for await` 会竞争推入项 → 重建必须 `input.end()` 旧的 + 换 `new Pushable()`,且**不设** husk `queryClosed`。quiesce 靠 `quiescing` 标志让 consumer abort 分支**退出**(裸 abort+await 会死锁)。
- **in-place rewind 是已交付特性 → C1 重建必须随切换落地、不能拖到「后续阶段」**(否则回归)。这类「某后续阶段的机制其实是当前阶段绿的前置」是排期陷阱,发现即并入。
