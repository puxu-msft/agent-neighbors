# claude-acp — gap-8: session rewind / fork-by-message

> **Docs in this feature / 本特性文档台账:** this `as-built.md` is the current authority. Frozen review snapshots (historical): [`review-adversarial-1.md`](review-adversarial-1.md) · [`review-adversarial-2.md`](review-adversarial-2.md) · [`review-consensus-3.md`](review-consensus-3.md). Role convention: [`../README.md`](../README.md).
>
> **本特性文档台账：** 本 `as-built.md` 是当前权威。冻结的复审快照（历史）：[`review-adversarial-1.md`](review-adversarial-1.md) · [`review-adversarial-2.md`](review-adversarial-2.md) · [`review-consensus-3.md`](review-consensus-3.md)。角色约定见 [`../README.md`](../README.md)。

> 文档约定：本文「英文一段 + 中文一段」交叉双语撰写(用户母语为中文)。代码标识符、类型名、方法名保持英文半角原样。

> **Status: SHIPPED** (v1.1 gap 8) — fork-to-new (whole + by-message), loadSession history replay,
> resumeSession, and in-place rewind (`session/resume` + `_meta.rewind` → `resumeSessionAt` truncation).
> Only file-state rewind remains deferred (see "Deferred" below). Design + the 3-round
> adversarial-review record: [`.claude/plans` gap-8 plan]; this doc is the as-built reference.
>
> **状态:已交付**(v1.1 gap 8)—— fork-to-new(整会话 + 按消息)、loadSession 历史回放、resumeSession、in-place rewind(`session/resume` + `_meta.rewind` → `resumeSessionAt` 截断)。仅文件状态 rewind 仍推迟(见下文「Deferred」)。设计与 3 轮对抗复审记录见 gap-8 计划;本文是 as-built 参考。

## What it is / 这是什么

gap-8 lets an ACP client **rewind or fork a session to an earlier message** — the last v1.1 fidelity
gap. The reducer already records an `ACP messageId → SDK message uuid` map (`reduce.ts` handleAssistant)
that this feature finally reads.

gap-8 让 ACP 客户端能把会话**回退或分叉到更早的某条消息**——v1.1 最后一个保真度缺口。reducer 早已记录一张 `ACP messageId → SDK message uuid` 映射(`reduce.ts` handleAssistant),本特性终于把它读起来。

**Two natures.** Nature A — whole-session `load`/`fork`/`resume` — is STANDARD ACP (the request bodies
carry no message-id field). Nature B — by-message fork — is the actual gap-8 fidelity, and since the
standard request can't carry the point, it rides in `_meta.claudeCode.rewind` on the standard request.

**两种性质。** 性质 A——整会话 `load`/`fork`/`resume`——是标准 ACP(请求体不带 message-id 字段)。性质 B——按消息 fork——是 gap-8 真正的保真目标;标准请求装不下落点,故搭在标准请求的 `_meta.claudeCode.rewind` 上。

## What shipped / 已交付

- **Whole-session fork** (`session/fork`, no `_meta`): forks the entire transcript into a new session.
  **整会话 fork**(`session/fork`、无 `_meta`):把整条 transcript 分叉进一个新会话。
- **By-message fork** (`session/fork` + `_meta.claudeCode.rewind.{messageId}`): resolves the cited ACP
  messageId to the SDK uuid via the persistent per-session map and slices the fork at that point with
  `forkSession({upToMessageId})`. This is the core gap-8 fidelity.
  **按消息 fork**(`session/fork` + `_meta.claudeCode.rewind.{messageId}`):把客户端引用的 ACP messageId 经持久 per-session 映射解析成 SDK uuid,用 `forkSession({upToMessageId})` 在该点切分叉。这是 gap-8 的核心保真。
- **loadSession** (`session/load`): adopts the session and replays the persisted transcript as
  `session/update` notifications (no model re-run) so a fresh client sees the full conversation. Past
  USER prompts are surfaced as `user_message_chunk` (injected by the replay loop — the reducer never
  emits these on the live path).
  **loadSession**(`session/load`):认领会话并把持久 transcript 作为 `session/update` 通知回放(不重跑模型),让新客户端看到完整对话。过去的用户轮以 `user_message_chunk` 呈现(由回放循环注入——reducer 在 live 路径从不发这个)。
- **resumeSession** (`session/resume`): adopts a (possibly cross-process) id so the next prompt
  continues the persisted transcript, without replay.
  **resumeSession**(`session/resume`):认领一个(可能跨进程的)id,使下一个 prompt 续上持久 transcript,不回放。
- **In-place rewind** (`session/resume` + `_meta.claudeCode.rewind.{messageId}`): resolves the cited
  messageId to the assistant uuid and arms a one-shot `Options.resumeSessionAt` on the next prompt,
  which TRUNCATES the conversation at that point (discarding the later turns) — same session, no new
  branch. The truncation behaviour was confirmed by experiment
  ([`../exp/gap-8-in-place-rewind/`](../../exp/gap-8-in-place-rewind)).
  **In-place rewind**(`session/resume` + `_meta.claudeCode.rewind.{messageId}`):把引用的 messageId 解析成 assistant uuid,在下一个 prompt 上武装一次性 `Options.resumeSessionAt`,**截断**该点之后的对话(丢弃后续轮次)—— 同一会话、不开新分支。截断行为已由实验确认([`../exp/gap-8-in-place-rewind/`](../../exp/gap-8-in-place-rewind))。
- **R1 — id unification:** the ACP sessionId IS the SDK session id (the first prompt passes
  `options.sessionId`, omits `resume`; thereafter resumes), so a client persists one id and reconnects
  cross-process.
  **R1 —— id 统一:** ACP sessionId 就是 SDK session id(首轮 prompt 传 `options.sessionId`、省略 `resume`,之后 resume),客户端持久化一个 id 即可跨进程重连。
- **R4 — busy flag:** a per-session `busy` flag rejects overlapping prompt/fork/load/resume with a
  typed `RequestError.invalidRequest`, so the shared map / lifecycle can't be raced.
  **R4 —— busy 标志:** per-session `busy` 标志用 typed `RequestError.invalidRequest` 拒绝重叠的 prompt/fork/load/resume,避免共享 map / 生命周期被并发竞争。

## The request contract / 请求契约

An enhanced client adds the by-message point to a STANDARD `session/fork` request (→ fork-to-new at
that message) or a `session/resume` request (→ in-place truncation on the next prompt); a neutral
client omits it and gets a whole-session fork / a plain resume. (Request-side `_meta`, not frame
`_meta` — neutral-frame compatibility is untouched.)

enhanced 客户端把按消息落点加在**标准** `session/fork` 请求(→ 在该消息处 fork-to-new)或 `session/resume` 请求(→ 下一个 prompt 原地截断)上;neutral 客户端省略它、得到整会话 fork / 普通 resume。(请求侧 `_meta`,非帧 `_meta`——中性帧兼容性不受影响。)

```jsonc
// session/fork request params
{ "sessionId": "…", "cwd": "/abs/path",
  "_meta": { "claudeCode": { "rewind": {
    "messageId": "msg_…",   // an ACP messageId the client saw on an agent_message_chunk frame
    "rewindFiles": false    // also rewind tracked files — DEFERRED (rejected for now)
  } } } }
```

Capabilities (advertised in `initialize`): `loadSession: true`, `sessionCapabilities: { fork: {},
resume: {} }`, and `_meta.claudeCode.enhanced.rewind: true` (with `enhanced.version: 3`). Decode the
client-side type as `ClaudeRequestMeta` / `ClaudeRewindRequest` (exported from the package).

能力(在 `initialize` 广告):`loadSession: true`、`sessionCapabilities: { fork: {}, resume: {} }`、`_meta.claudeCode.enhanced.rewind: true`(`enhanced.version: 3`)。客户端类型用 `ClaudeRequestMeta` / `ClaudeRewindRequest`(包已导出)解码。

## How it's wired / 接线方式

The session lifecycle lives in `src/session.ts` (`createSessionManager`, injectable `AgentSdk` for
tests). By-message fork → `resolveRewindUuid(map, messageId)` → `forkSession({upToMessageId})`. Replay →
`getSessionMessages` → `sessionMessageToSdk` adapter → `reduce`, with `userMessageText` driving the
`user_message_chunk` injection. The rewind point granularity is **assistant-message boundaries** (the
map keys are the `msg_…` ids a client sees; tool-call/user-message rewind is out of scope).

会话生命周期在 `src/session.ts`(`createSessionManager`,SDK 函数 `AgentSdk` 可注入以便测试)。按消息 fork → `resolveRewindUuid(map, messageId)` → `forkSession({upToMessageId})`。回放 → `getSessionMessages` → `sessionMessageToSdk` 适配 → `reduce`,由 `userMessageText` 驱动 `user_message_chunk` 注入。rewind 落点粒度是 **assistant 消息边界**(map 的键是客户端看到的 `msg_…` id;tool-call / 用户消息的 rewind 不在范围内)。

## Testing / 测试

By-message fork has NO stock oracle (the stock adapter never does by-message — same class as the
web-fetch `resource` / subagent-tag enhancements), so it's validated by deterministic **contract
tests** via an injected `AgentSdk` (`test/session.test.ts`): the cited messageId accumulates across a
prompt, resolves to the SDK uuid, and reaches `forkSession({upToMessageId})`; proven non-vacuous by 4
mutation probes in the adversarial review. loadSession replay is contract-tested (asserts
`user_message_chunk` for past prompts + assistant frames + map backfill).

按消息 fork **没有 stock oracle**(stock 适配器从不做按消息,与 web-fetch `resource` / subagent-tag 同类),故用注入 `AgentSdk` 的确定性**契约测试**(`test/session.test.ts`)验证:引用的 messageId 跨 prompt 累积、解析成 SDK uuid、到达 `forkSession({upToMessageId})`;对抗复审中经 4 个 mutation 探针证非空测。loadSession 回放有契约测试(断言过去 prompt 的 `user_message_chunk` + assistant 帧 + map backfill)。

## Deferred / 推迟

- **File-state rewind** (`rewindFiles: true`): needs `enableFileCheckpointing` set at query creation
  (plumbed but left OFF — D1) AND a user-message uuid the assistant-keyed map doesn't hold (the rich
  per-session `MessageIndex` now records it, but the `rewindFiles` surface itself is unbuilt). The
  local backend now HAS a live long-lived `Query` handle (since the Phase-C cutover, `dcb2912`), so
  that former blocker is gone; `rewindFiles` stays rejected with a typed error as **Phase E** scope.
  **文件状态 rewind**(`rewindFiles: true`):需在建 query 时置 `enableFileCheckpointing`(已铺线但关闭——D1),还需一个 assistant-keyed map 里没有的用户消息 uuid(富 `MessageIndex` 现已记录,但 `rewindFiles` 面本身未建)。local 后端自 Phase-C 切换(`dcb2912`)起**已有**长命 `Query` 句柄,故旧的「per-prompt query 每轮被拆」阻碍已消除;`rewindFiles` 仍以 typed 错误拒绝,属 **Phase E** 范围。
- **Stock-parity load-replay golden:** our replay folds history through `reduce`; the stock uses
  `toAcpNotifications` — different engines, so a byte-for-projection parity golden is a gated/maintainer
  task (needs new capture-harness code + a logged-in `claude`). Behaviour is covered by the contract
  tests above.
  **stock-parity 的 load-replay golden:** 我们的回放走 `reduce`,stock 走 `toAcpNotifications`——两个引擎,故逐投影 parity golden 是 gated/维护者任务(需新 capture-harness 代码 + 登录的 `claude`)。行为由上述契约测试覆盖。
- **Neutral-client reconnect — POC DONE, DECISION: accept (no guard).**
  [`../exp/gap-8-neutral-reconnect/`](../../exp/gap-8-neutral-reconnect) showed (in-process over a real
  ACP connection) that `session/load` is client-initiated: a neutral client that never calls it
  receives ZERO notifications (unaffected), while a reconnecting client that does call it gets the
  replay. Advertising `loadSession:true` is a pure opt-in offer — nothing to guard.
  **Neutral 客户端重连 —— POC 已做,决策:接受(无需护栏)。** [`../exp/gap-8-neutral-reconnect/`](../../exp/gap-8-neutral-reconnect) 在真实 ACP 连接上证明 `session/load` 是客户端发起的:不调它的 neutral 客户端收到**零**通知(不受影响),而调它的重连客户端拿到回放。广告 `loadSession:true` 纯属 opt-in 邀约 —— 无可护栏。
