# Spec — codex-broker's MCP-server face: a Claude session's private, steerable codex subagent
# 规格 —— codex-broker 的 MCP-server 面：Claude 会话的私有、可 steer 的 codex subagent

**Date:** 2026-07-04 · **Status:** Accepted (shipped 2026-07-04; see divergence note below) · **Scope owner:** codex-broker · **Convention:** bilingual, English paragraph first.

> **Shipped 2026-07-04 — spec-owner sign-off with one recorded divergence.** The face was built additively and verified ($0 Tiers 15–17 + a billed real-codex E2E). **Divergence from §3.2 / acceptance #7's "thin bus adapter" letter:** the face DIRECT-DRIVES a `CodexSession` per handle (the ratified MA `codex-driver` shape) rather than building a `direct-parent` `MessageBusPort` adapter consumed by a `SubagentRelationship`. This satisfies the criterion's *intent* (core reused unchanged, additive, a thin per-handle event→buffer that `codex_poll` drains) and is a strict correctness win on structured gate answering — the kick-off's OPEN DECISION #1 explicitly authorized this option. Full rationale + the shipped shape (death handling, async reaper, ambient `CODEX_HOME`, in-tree deps): [ADR-034](../decisions/2026-07-04-codex-mcp-face.md). Implementation plan: [`../plans/2026-07-04-codex-mcp-face-plan.md`](../plans/2026-07-04-codex-mcp-face-plan.md).

> **2026-07-04 交付 —— spec-owner 签核 + 一处记录在案的偏离。** 该面增量构建并验证（$0 Tier 15–17 + 一个 billed real-codex E2E）。**对 §3.2 / 验收 #7「thin bus adapter」字面的偏离：** 该面每 handle **直驱** `CodexSession`（已拍板的 MA `codex-driver` 形态），而非建一个由 `SubagentRelationship` 消费的 `direct-parent` `MessageBusPort` adapter。这满足准则*意图*（core 原样复用、增量、薄的 per-handle 事件→缓冲、`codex_poll` 抽干），且在结构化 gate 应答上是严格正确性提升——kick-off 的 OPEN DECISION #1 明确授权此选项。完整论证 + 交付形态（死亡处理、异步 reaper、ambient `CODEX_HOME`、in-tree 依赖）见 [ADR-034](../decisions/2026-07-04-codex-mcp-face.md)。实施计划：[`../plans/2026-07-04-codex-mcp-face-plan.md`](../plans/2026-07-04-codex-mcp-face-plan.md)。

> This is a **specification** (problem, intent, acceptance criteria), not an implementation plan. A separate TDD plan turns it into code. It records the *posture decision* (how codex-broker should fold into the Claude ecosystem so a Claude session can PROACTIVELY initiate a codex subagent) and the reasoning behind choosing an MCP-server face over the alternatives. **To implement:** start from the kick-off [`docs/plans/2026-07-04-codex-mcp-face-kickoff.md`](../plans/2026-07-04-codex-mcp-face-kickoff.md) (paste-ready prompt + locked/open decisions + invariants).

> 这是一份**规格**（问题、意图、验收标准），非实现计划。另有 TDD plan 把它变成代码。它沉淀*姿态决策*（codex-broker 该如何融入 Claude 生态、使 Claude 会话能**主动发起** codex subagent）与「为何选 MCP-server 面而非其他」的论证。**要实现:** 从 kick-off [`docs/plans/2026-07-04-codex-mcp-face-kickoff.md`](../plans/2026-07-04-codex-mcp-face-kickoff.md) 起步（可粘贴提示词 + 锁定/开放决策 + 不变量）。

---

## 1. Problem & intent / 问题与意图

A Claude session cannot today **proactively bring a codex subagent into existence**. codex-broker's whole differentiated value is **mid-flight bidirectional steering** (`turn/steer` injection into a running codex turn + SendMessage round-trips), but its only ecosystem faces both fail the "proactive launch" half:

- The **intercom peer** face (the `codex-broker` daemon addressed as peer `"codex"`) exchanges bidirectional messages, but the daemon is a **separate OS process launched out-of-band** (`bun src/bin.mjs`, same-namespace requirement, no supervisor). intercom has **no spawn primitive** — a Claude session is a passive addresser of pre-existing infrastructure; it cannot start the broker.
- The **managed-agents-api (MA)** face (`codex-driver` behind `POST /v1/sessions`) is an active-create flow, but MA must be booted out-of-band (`MA_CODEX=1`), and a Claude session has **no built-in tool to POST** to it.

Meanwhile the one native Claude-Code primitive for *proactive launch* — the Agent/Task **subagent** — can only steer the **subagent**, not the **codex turn**. `SendMessage` *does* reach a running subagent (v2.1.198+: it's treated as mid-task course-correction) — but at **agent-loop-boundary / mailbox** granularity, one level coarser than codex's `turn/steer` (which injects a *mid-generation* codex turn). Worse, if the subagent is blocked awaiting a `codex exec`, the parent's message is only read **after that codex turn returns** (docs: even a shutdown request waits for the current tool call to finish), and the parent sees no mid-turn codex output — only the subagent's completion summary. So a subagent *relay* would **flatten codex's fine-grained mid-turn bidirectionality to the subagent's coarse boundary** — throwing away exactly what makes codex-broker worth having. And per [`docs/SUBAGENT.md`](../../../plugins/intercom/docs/SUBAGENT.md) §1, an Agent/Task subagent **cannot be an intercom peer** at all (no SessionStart, no alias, no self record, no delivery — "subagent 不是一个可寻址的独立通信方").

**Intent:** give a Claude session a first-class, proactive, *steerable* codex subagent — launched by the session's own intent, isolated to that session, driven turn-after-turn with mid-flight injection and gate answering — without the out-of-band-daemon / namespace / HTTP-POST friction.

一个 Claude 会话今天**无法主动把 codex subagent 带到存在**。codex-broker 的全部差异化价值是**运行中双向 steer**（`turn/steer` 注入正在跑的 codex turn + SendMessage 往返），但它现有的两张生态面都在「主动发起」这半上失败：**intercom peer 面**（daemon 作 peer `"codex"`）双向互发消息、但 daemon 是**须 out-of-band 起的独立进程**（`bun src/bin.mjs`、同 namespace 要求、无 supervisor），且 intercom **无 spawn 原语**——Claude 会话只是既有设施的被动寻址者、起不了 broker；**MA 面**（`codex-driver` 挂 `POST /v1/sessions`）是主动-create 流、但 MA 须 out-of-band boot（`MA_CODEX=1`）、且 Claude 会话**无内建 POST 工具**。与此同时,Claude Code 唯一的「主动发起」原生原语——Agent/Task **subagent**——只能 steer **subagent**、steer 不到 **codex turn**。`SendMessage` **够得到**运行中的 subagent（v2.1.198+ 当作 mid-task 中途纠偏）——但粒度是 **agent-loop 边界 / mailbox**、比 codex 的 `turn/steer`（注入 *正在生成* 的 codex turn）粗一层。更糟:subagent 若阻塞在等 `codex exec`,父的消息要等**那轮 codex 返回后**才被读到（文档:连 shutdown 请求都要等当前 tool call 完成）,且父看不到 codex 的 mid-turn 输出、只见 subagent 完工总结。故 subagent *relay* 会把 **codex 细粒度的 mid-turn 双向性压扁成 subagent 的粗边界**——正是丢掉 codex-broker 赖以立命的东西。且据 [`docs/SUBAGENT.md`](../../../plugins/intercom/docs/SUBAGENT.md) §1,Agent/Task subagent **根本当不了 intercom peer**（不触发 SessionStart、无别名、无 self 记录、收不到投递——「subagent 不是一个可寻址的独立通信方」）。**意图:** 给 Claude 会话一个一等的、主动的、*可 steer 的* codex subagent——由会话自身意图发起、隔离到该会话、逐 turn 驱动含 mid-flight 注入与 gate 应答——且无 out-of-band-daemon / namespace / HTTP-POST 摩擦。

## 2. The two capabilities the posture must satisfy / 姿态须满足的两个能力

- **(L) Proactive launch** — the Claude session can, by its own tool call, bring a codex worker into existence (no operator pre-step).
- **(S) Mid-flight bidirectional steer** — while the worker runs, the parent injects new instructions, answers its approval/input gates, and reads its output, across turn boundaries (not fire-and-collect).

**(L) 主动发起** —— Claude 会话凭自己的工具调用把一个 codex worker 带到存在（无需操作员前置步骤）。**(S) 运行中双向 steer** —— worker 跑时,父注入新指令、应答其审批/输入 gate、读其输出,跨 turn 边界（非 fire-and-collect）。

## 3. Why an MCP-server face (posture decision) / 为何选 MCP-server 面（姿态决策）

**The differentiator is (L)-with-clean-lifecycle-and-isolation, not (L)+(S).** Capability **(S)** is *not* unique to any face — it is already provided by the shared `SubagentRelationship`, which "knows nothing about intercom (only the bus port)" and drives `turn/steer` over *any* `MessageBusPort` (`src/relationship/subagent.mjs`, `src/bus/port.mjs`). So an MCP face **inherits (S) unchanged** rather than inventing it. What MCP uniquely provides is **(L) done cleanly**: proactive launch scoped to the session, with an in-process lifecycle handle and per-session isolation that the out-of-band alternatives lack.

The decisive fact: Claude Code **itself spawns the MCP servers** a session uses — a stdio MCP server registered in `.mcp.json` is **client-owned, session-lived** (ARCHITECTURE: the intercom `chat` server is "寿命≈会话… 单一存活源"). That gives (L) its clean form:

- **(L) host is free, worker is one call away** — the MCP server *host* process is brought up by Claude Code per session (no out-of-band `bun bin.mjs`, no namespace flag); the codex *worker* itself is then one `codex_start` tool call away (the `codex app-server` is spawned lazily on first `codex_start`, §5). So there is no "bring the plumbing into existence" step for the model at all — only "start a worker."
- **(S) is native to the reused core** — a sequence of tool calls **is** the bidirectional channel: `codex_start` → `codex_send(steer)` → `codex_poll(output)` → `codex_answer(gate)` → `codex_stop`. This is not a new steer mechanism; it is the existing pull-based relationship (`inject()` is a pure client→server RPC — `turn/steer` running, `turn/start` idle) fed by an in-process bus adapter. The server process holds a `CodexConnection` in memory (reusing the existing pool, thread-per-handle), per-session isolated — precisely "private codex subagent(s) per Claude session" (one facility, one or more concurrent task threads).

**真正的差异点是「(L) + 干净生命周期 + 隔离」,而非 (L)+(S)。** 能力 **(S)** 对任何面都非独有——它已由共享的 `SubagentRelationship` 提供,该层「不认识 intercom（只认 bus port）」、在*任何* `MessageBusPort` 上驱动 `turn/steer`（`src/relationship/subagent.mjs`、`src/bus/port.mjs`）。故 MCP 面**原样继承 (S)**、非发明它。MCP 独有的是**把 (L) 做干净**:发起主动、限于会话、带进程内生命周期句柄与 per-session 隔离——这是 out-of-band 备选缺的。

决定性事实:Claude Code **自己 spawn 会话用的 MCP server**——`.mcp.json` 注册的 stdio MCP server 是 **client-owned、寿命≈会话**（ARCHITECTURE:intercom `chat` server 即「寿命≈会话… 单一存活源」）。这给了 (L) 干净形态:**(L) host 免费、worker 一步之遥**——MCP server *host* 进程由 Claude Code 按会话拉起（无 out-of-band `bun bin.mjs`、无 namespace flag）;codex *worker* 本身则是一个 `codex_start` 工具调用之遥（`codex app-server` 首次 `codex_start` 时 lazy spawn,§5）。故模型完全没有「把管道带到存在」这一步、只有「起一个 worker」。**(S) 对复用的 core 是天然的**——一串工具调用**就是**双向通道:`codex_start` → `codex_send(steer)` → `codex_poll(output)` → `codex_answer(gate)` → `codex_stop`。这不是新 steer 机制,而是既有的 pull-based relationship（`inject()` 是纯 client→server RPC——running `turn/steer`、idle `turn/start`）喂一个进程内 bus adapter。server 进程在内存持有 `CodexConnection`（复用现成池、thread-per-handle）、per-session 隔离——正是「每个 Claude 会话私有的 codex subagent（们）」（一个设施、一个或多个并发任务线程）。

### 3.1 Alternatives considered & rejected / 备选与否决

| Surface | (L) launch | (S) steer | Verdict |
|---|---|---|---|
| **Agent/Task subagent** (codex-rescue style) | ✅ Claude auto-invokes | ⚠️ steers the **subagent**, not the **codex turn**: `SendMessage` DOES reach a running subagent, but at agent-loop-boundary / mailbox granularity — and if the subagent is blocked awaiting `codex exec`, the message is only read after that codex turn returns (docs: even shutdown waits for the current tool call). Output is completion-only (no mid-turn codex output to the parent). A relay flattens codex's fine-grained `turn/steer` to the subagent's coarse boundary. | **Reject** — a subagent relay loses codex's *mid-turn* bidirectionality (the differentiator); and a subagent can't be an addressable comms party at all (SUBAGENT.md §1). |
| **Launch-hook + peer daemon** (a codex plugin ships a `SessionStart` hook that `bun src/bin.mjs --mode subagent`) | ✅ hook spawns it | ✅ existing relationship over intercom bus | **Reject** — on **lifecycle-handle** + **namespace-isolation**, not on "can't launch" (it can): a hook-spawned background daemon has no stdin pipe tying it to the session → the exact orphan-reparenting failure `_exit-on-disconnect` exists to prevent; and the daemon claims a **fixed alias `"codex"`** in a shared keyspace, so two sessions' daemons collide. See below. |
| **intercom peer daemon** (today, as-is) | ❌ out-of-band `bun bin.mjs`, same-namespace requirement | ✅ bidirectional SendMessage | **Keep as a different face** — shared-codex collaboration topology, not per-session launch. |
| **MA HTTP** (today) | ❌ out-of-band boot + Claude lacks POST tool | ✅ poll-style bidirectional | **Keep as a different face** — codex-as-managed-agents-backend topology. |
| **MCP server** (this spec) | ✅ Claude Code spawns it per session, in-process handle | ✅ inherited from the reused relationship | **Adopt as the primary face for proactive launch.** |

**Why the launch-hook alternative loses (the real competitor).** A codex plugin *could* ship a `SessionStart` hook that spawns the peer daemon (`--mode subagent`) — intercom's own plugin already spawns processes at SessionStart, so "no spawn primitive" is a property of the intercom *tool surface*, not of a *plugin*. That alternative gives (L) [hook launches] + (S) [existing relationship] with zero new adapter. MCP still wins, but on two axes the naive framing misses:
1. **Lifecycle handle.** The MCP stdio pipe *is* Claude Code's ownership handle over the server — disconnect reaps it (`_exit-on-disconnect`). A `SessionStart`-spawned background daemon has **no pipe to the session**; it is exactly the orphan case (reparented to init), which `_exit-on-disconnect` was written to avoid — harder to reap, leaks a `codex app-server` per session.
2. **Namespace / alias isolation.** The daemon registers a **fixed alias `"codex"`** and must share the Claude peers' keyspace; two sessions each hook-spawning a subagent daemon → two peers claiming `"codex"` → collision. MCP's in-process bus needs no Redis, no namespace, no alias — perfect per-session isolation for free.

### 3.1 备选与否决

| 面 | (L) 发起 | (S) steer | 结论 |
|---|---|---|---|
| **Agent/Task subagent**（codex-rescue 式） | ✅ Claude 自动调 | ⚠️ steer 的是 **subagent**、非 **codex turn**：`SendMessage` **够得到**运行中的 subagent,但粒度是 agent-loop 边界 / mailbox——且 subagent 若阻塞在等 `codex exec`,消息要等那轮 codex 返回后才被读到（文档:连 shutdown 都要等当前 tool call 完成）。输出只在完成时可见（父看不到 codex 的 mid-turn 输出）。relay 把 codex 细粒度的 `turn/steer` 压扁成 subagent 的粗边界。 | **否决**——subagent relay 丢掉 codex 的 *mid-turn* 双向性（差异点）;且 subagent 根本当不了可寻址通信方（SUBAGENT.md §1）。 |
| **launch-hook + peer daemon**（codex 插件出个 `SessionStart` hook `bun src/bin.mjs --mode subagent`） | ✅ hook spawn | ✅ 既有 relationship 走 intercom bus | **否决**——败在**生命周期句柄** + **namespace 隔离**、非「起不了」（它能起）:hook 起的后台 daemon 无 stdin 管道系住会话 → 正是 `_exit-on-disconnect` 要防的孤儿重挂父;且 daemon 在共享 keyspace 认领**固定别名 `"codex"`**、两会话的 daemon 撞名。详见下。 |
| **intercom peer daemon**（今天,原样） | ❌ out-of-band `bun bin.mjs`、同 namespace 要求 | ✅ 双向 SendMessage | **作另一张面保留**——共享-codex 协作拓扑、非 per-session 发起。 |
| **MA HTTP**（今天） | ❌ out-of-band boot + Claude 缺 POST 工具 | ✅ poll 式双向 | **作另一张面保留**——codex 作 managed-agents 后端拓扑。 |
| **MCP server**（本 spec） | ✅ Claude Code 按会话 spawn、进程内句柄 | ✅ 从复用的 relationship 继承 | **采纳为主动发起的主面。** |

**launch-hook 备选为何败（真正的竞争者）。** codex 插件*可以*出个 `SessionStart` hook spawn peer daemon（`--mode subagent`）——intercom 自己的插件就在 SessionStart spawn 进程,故「无 spawn 原语」是 intercom *工具面*的属性、非*插件*的。该备选给 (L)[hook 起] + (S)[既有 relationship]、零新 adapter。MCP 仍胜,但胜在朴素框架漏掉的两轴:① **生命周期句柄**——MCP stdio 管道**就是** Claude Code 对 server 的所有权句柄,断开即回收（`_exit-on-disconnect`）;`SessionStart` 起的后台 daemon **无管道系住会话**、正是孤儿案例（重挂 init）、`_exit-on-disconnect` 正为防它——更难回收、每会话漏一个 `codex app-server`。② **namespace / 别名隔离**——daemon 认领**固定别名 `"codex"`**、须共享 Claude peers 的 keyspace;两会话各 hook-spawn 一个 subagent daemon → 两 peer 争 `"codex"` → 撞名。MCP 的进程内 bus 无需 Redis、无需 namespace、无需别名——per-session 隔离免费到手。

### 3.2 This is a reserved seam, not a rewrite / 这是预留接缝、非重写

codex-broker's three-axis design (transport `src/codex/` · bus `src/bus/` · relationship `src/relationship/`) already reserves this. The MCP face is **a new front/bus adapter** alongside `src/bus/intercom.mjs`; `src/codex/` (the `CodexConnection`/`CodexSession` pool) and the relationship state machines are reused unchanged. **The new adapter is thin:** it maps the port's `send`-to-parent onto an in-memory buffer that `codex_poll` drains, maps `poll` onto what `codex_send` enqueues, and degrades `register`/`beat`/`listPeers` to in-process no-ops (there is no Redis, no remote peer — the "parent" is the calling Claude session). This is exactly the `direct-parent` adapter the port already anticipates (`src/bus/port.mjs`). The three faces are **non-redundant** — they serve different collaboration topologies:

- **MCP face (new) = "my private codex subagent(s)"** — 1 Claude session → 1 private codex *facility* (its own MCP host + app-server), on which the session opens **one or more concurrent task-scoped subagents** (§5): each a thread born at `codex_start`, steered mid-task, gone at `codex_stop`/task-completion — none of them reside. Proactive, isolated. ← *the user's ask.*
- **intercom peer face (kept) = "the shared codex teammate in the project room"** — N sessions drive one shared broker (each parent gets its **own** isolated thread), out-of-band, broadcastable/room-joinable, and **residency-scoped** (a bound thread kept alive for a span, driven repeatedly).
- **MA face (kept) = "codex as a managed-agents backend"** — HTTP clients → a codex pool.

The two axes that separate the faces: **driver-count** (1 vs N) and **lifetime** (task-scoped vs residency-scoped). The MCP subagent is 1-driver + task-scoped; the peer is N-driver + residency-scoped — genuinely different topologies over the same pool.

### 3.3 The key distinctions, consolidated / 关键区分一览

All three faces multiplex the **same** `CodexConnection`/`CodexSession` pool via the same `openThread`/`closeThread` primitive; what differs is *who drives*, *how long a thread lives*, *how it's launched*, and *at what granularity it steers*. (Precise note: "shared codex" for the peer/MA faces means a shared app-server + broker identity — each parent/session still gets its **own** isolated thread; peer is not a shared *thread*.)

| Distinction | MCP face (this spec) | intercom peer face | MA face |
|---|---|---|---|
| **Launch (L)** | proactive — Claude Code spawns the MCP host per session; `codex_start` opens a thread | out-of-band `bun bin.mjs`, same-namespace | out-of-band `MA_CODEX=1` + an HTTP client |
| **Driver-count** | 1 (private to one Claude session) | N parents → one shared broker, a thread each | N HTTP clients → one shared pool |
| **Thread lifetime** | **task-scoped** — `codex_start` → `codex_stop`/task-completion; does not reside | **residency-scoped** — bound to a parent, liveness-swept, driven repeatedly | session-scoped by the MA `/v1/sessions` lifecycle |
| **Steer (S) granularity** | mid-turn `turn/steer` (tool-call = the channel, in-process) | mid-turn `turn/steer` over the bus (SendMessage) | mid-turn `turn/steer` over HTTP `POST /events` |
| **Isolation** | in-process, per-session (no Redis, no alias) | shared keyspace, fixed alias `"codex"` | shared MA process, bind+limits |
| **Transport to parent** | in-process buffer, `codex_poll` drains | intercom-Redis | MA SSE / event log |

The load-bearing new point (the user's clarification): **a codex subagent is task-scoped** — it exists for one task and exits when done, yet is fully steerable *throughout* that task. That is categorically different from the peer's *residency*, and it is the shape the MCP face uniquely and naturally provides.

### 3.3 关键区分一览

三面都经同一个 `openThread`/`closeThread` 原语多路复用**同一个** `CodexConnection`/`CodexSession` 池;不同的是*谁驱动*、*一个线程活多久*、*怎么发起*、*以什么粒度 steer*。（精确说明:peer/MA 面的「共享 codex」指共享的 app-server + broker 身份——每个父/会话仍得**自己的**隔离线程;peer 不是共享*线程*。）

| 区分 | MCP 面（本 spec） | intercom peer 面 | MA 面 |
|---|---|---|---|
| **发起 (L)** | 主动——Claude Code 按会话 spawn MCP host;`codex_start` 开线程 | out-of-band `bun bin.mjs`、同 namespace | out-of-band `MA_CODEX=1` + HTTP 客户端 |
| **驱动者数** | 1（私属单个 Claude 会话） | N 父 → 一个共享 broker、各一线程 | N HTTP 客户端 → 一个共享池 |
| **线程寿命** | **task-scoped**——`codex_start` → `codex_stop`/任务完成;不驻留 | **residency-scoped**——绑定某父、liveness-sweep、反复驱动 | 由 MA `/v1/sessions` 生命周期定的会话级 |
| **steer (S) 粒度** | mid-turn `turn/steer`（工具调用=通道、进程内） | mid-turn `turn/steer` 走 bus（SendMessage） | mid-turn `turn/steer` 走 HTTP `POST /events` |
| **隔离** | 进程内、per-session（无 Redis、无别名） | 共享 keyspace、固定别名 `"codex"` | 共享 MA 进程、bind+limits |
| **回父传输** | 进程内缓冲、`codex_poll` 抽干 | intercom-Redis | MA SSE / 事件日志 |

承重的新要点（用户的澄清）:**codex subagent 是 task-scoped**——它为一个任务而在、做完即退,却在整个任务*全程*可 steer。这与 peer 的*驻留*性质不同,正是 MCP 面独有且天然提供的形态。

codex-broker 的三轴设计（transport `src/codex/` · bus `src/bus/` · relationship `src/relationship/`）本就预留此扩展。MCP 面是 `src/bus/intercom.mjs` **旁边的一张新 front/bus adapter**;`src/codex/`（`CodexConnection`/`CodexSession` 池）与 relationship 状态机原样复用。**新 adapter 很薄:** 它把 port 的 `send`-给-父映射到一个内存缓冲、由 `codex_poll` 抽干,把 `poll` 映射到 `codex_send` 入队的东西,并把 `register`/`beat`/`listPeers` 退化为进程内 no-op（无 Redis、无远程 peer——「父」就是调用的 Claude 会话）。这正是 port 已预期的 `direct-parent` adapter（`src/bus/port.mjs`）。三面**不冗余**——各服务不同协作拓扑:- **MCP 面（新）=「我的私有 codex subagent（们）」**（1 会话 → 1 私有 codex *设施*:自己的 MCP host + app-server,会话在其上开**一个或多个并发的 task-scoped subagent**（§5）:各一个线程、`codex_start` 诞生、任务中被 steer、`codex_stop`/任务完成即消失——都不驻留。主动、隔离,← 用户诉求）;intercom peer 面（留）=「项目室里的共享 codex 队友」（N 会话驱动一个共享 broker、每个父得**自己的**隔离线程,out-of-band、可广播/进房、且 **residency-scoped**:绑定线程存活一段、被反复驱动）;MA 面（留）=「codex 作 managed-agents 后端」（HTTP 客户端 → codex 池）。区分三面的两条轴:**驱动者数**（1 vs N）与**寿命**（task-scoped vs residency-scoped）——MCP subagent 是 1 驱动者 + task-scoped、peer 是 N 驱动者 + residency-scoped,同一个池上真正不同的拓扑。

## 4. Proposed tool surface (intent, not final signatures) / 拟定工具面（意图,非最终签名）

The MCP server exposes a small, stateful tool set over a per-session `CodexConnection`. Names/params are illustrative — the plan finalizes them.

| Tool | Intent |
|---|---|
| `codex_start` | Open a codex thread for a task (cwd, optional model/sandbox/approval policy); returns a handle. This is capability **(L)**. |
| `codex_send` | Inject text into the handle — idle → new turn, running → `turn/steer` (mid-flight). Capability **(S)**. |
| `codex_poll` | Drain neutral events since last poll (assistant output, turn lifecycle, token pressure, requires-action gates). At-least-once, cursor-advancing. |
| `codex_answer` | Answer a held approval / user-input / elicitation gate the worker raised. |
| `codex_interrupt` | `turn/interrupt` the active turn (cancel without tearing down the thread). |
| `codex_stop` | Close the handle (detach thread; free the slot). |

MCP server 在 per-session `CodexConnection` 上暴露一组小的、有状态的工具。名字/参数是示意——plan 定稿。`codex_start`（为任务开 codex thread、返回句柄,= 能力 **(L)**）;`codex_send`（把文本注入句柄——idle→新 turn、running→`turn/steer` mid-flight,= 能力 **(S)**）;`codex_poll`（抽干上次以来的中立事件:助手输出、turn 生命周期、token 压力、requires-action gate;at-least-once、推进游标）;`codex_answer`（应答 worker 提的 approval/user-input/elicitation gate）;`codex_interrupt`（`turn/interrupt` 活跃 turn、取消但不拆 thread）;`codex_stop`（关句柄、detach thread、释放槽）。

**Poll is native, not a degradation.** The `MessageBusPort` is **already a PULL contract** — "a PULL receive (poll + per-message ack), because intercom has no server-push primitive" (`src/bus/port.mjs`). So MCP's tool-call cadence **is** the port's existing poll/ack loop; `codex_poll` is not a compromise MCP imposes but the exact shape the relationship already runs in over intercom. What MCP does *not* do is server-initiated wake into the conversation — a future push variant could bridge worker output via a hook (mirroring intercom's channel), but that is an **additive future**, not a missing piece of (S).

**poll 是天然的、非降级。** `MessageBusPort` **本就是 PULL 契约**——「PULL 收取（poll + 逐条 ack）,因 intercom 无 server-push 原语」（`src/bus/port.mjs`）。故 MCP 的工具调用节奏**就是**该 port 既有的 poll/ack 循环;`codex_poll` 不是 MCP 强加的妥协、而是 relationship 在 intercom 上本就跑的形态。MCP *不*做的是 server 主动唤醒进对话——未来可加 push 变体、经 hook 桥接 worker 输出（镜像 intercom channel）,但那是**增量的未来**、非 (S) 缺的一块。

## 5. Lifecycle & isolation / 生命周期与隔离

**Three distinct lifetimes — don't conflate them.** The word "subagent" here means the *innermost* one:

1. **MCP host process** — **session-scoped.** Claude Code spawns it per session and reaps it at session end (inherent to MCP; §3). Not the subagent.
2. **`codex app-server` process** — **shared plumbing**, spawned lazily on the first `codex_start` and reused across tasks. It persists across `codex_start`/`codex_stop` cycles (the reused core's `closeThread` is a local detach that never kills the child); only session-end teardown reaps it. (Whether to also auto-reap it when the *last* task thread closes — to free an idle app-server sooner — is a plan decision; the reused core does not do this today.) A pooled connection, not the subagent.
3. **codex subagent instance = a task-scoped thread** — **THIS is the subagent.** It is born at `codex_start` for a specific task, steered mid-task via `codex_send`/`codex_answer` (bidirectional throughout), and **exits at `codex_stop` or when its task completes.** It does NOT reside; a session opens one when it has a task and closes it when the task is done. This is `CodexConnection.openThread()` → `closeThread(threadId)` — the existing per-thread lifecycle. Contrast the **peer face**, whose thread is *residency-scoped*: bound to a parent and kept alive (liveness-swept) for a span, driven repeatedly. Same pool, opposite lifetime intent — task-scoped subagent vs residency-scoped peer. A session may hold several concurrent task-scoped subagents (thread-per-handle), each independently steerable and each exiting on its own task's completion.

- **Ownership.** The session's one MCP host owns the shared `codex app-server` (layer 2); each `codex_start` opens a task-scoped thread (layer 3) on it. `codex login` remains a prerequisite; the server fails a tool call loudly (not silently) if unauthenticated.
- **Teardown.** `codex_stop` (or task completion) closes just that thread (`closeThread` — a local detach; the app-server child lives on for other handles). On MCP disconnect / session end the host closes the whole `CodexConnection` (which is what kills the `codex app-server` child — SIGKILL-escalation close, ADR-029), reaping any still-open task threads. Reuse the intercom `_exit-on-disconnect` pattern.
- **Death handling.** Reuse the connection-death posture: a mid-run app-server death terminates the session's open task threads; whether the MCP face auto-restarts or fails-the-next-tool-call is a plan decision, but it should mirror one of the two ratified postures (daemon clean-exit-vs-reconnect ADR-032, MA auto-restart ADR-033) — **most likely fail-the-next-call + a fresh `codex_start` respawns**, since a task-scoped thread has nothing to resume across a restart and the model can just re-start the task.
- **Isolation.** Per-session `CLAUDE_CONFIG_DIR`/cwd isolation as the codex plugin does, so two Claude sessions' codex workers don't collide.

**三个不同的寿命——别混为一谈。** 这里的「subagent」指最内层那个:

1. **MCP host 进程** —— **会话级。** Claude Code 按会话 spawn、会话结束回收（MCP 固有,§3）。不是 subagent。
2. **`codex app-server` 进程** —— **共享管道**,首次 `codex_start` 时 lazy spawn、跨任务复用。它跨 `codex_start`/`codex_stop` 循环存活（复用 core 的 `closeThread` 只本地 detach、绝不杀子进程）;仅会话结束才回收。（是否在*最后一个*任务线程关闭时也顺带回收——好更早释放空闲 app-server——是 plan 决策;复用 core 今天不这样做。）一个池化连接,不是 subagent。
3. **codex subagent 实例 = 一个 task-scoped 线程** —— **这才是 subagent。** 它为一个特定任务在 `codex_start` 诞生、任务过程中经 `codex_send`/`codex_answer` 被 steer（全程双向）、**在 `codex_stop` 或任务完成时退出**。它**不驻留**:会话有任务时开一个、任务做完就关。这就是 `CodexConnection.openThread()` → `closeThread(threadId)` 的既有 per-thread 生命周期。对照 **peer 面**,其线程是 *residency-scoped*:绑定某父、存活一段（liveness-sweep）、被反复驱动。同一个池、相反的寿命意图——task-scoped subagent vs residency-scoped peer。一个会话可并发持有多个 task-scoped subagent（thread-per-handle）,各自独立可 steer、各自在自己任务完成时退出。

- **所有权。** 会话的单个 MCP host 拥有共享 `codex app-server`（第 2 层）;每个 `codex_start` 在其上开一个 task-scoped 线程（第 3 层）。`codex login` 仍前置;未认证时工具调用**大声**失败（非静默）。
- **拆除。** `codex_stop`（或任务完成）只关那一个线程（`closeThread`——本地 detach;app-server 子进程为其他句柄继续活着）。MCP 断开/会话结束时 host 关整个 `CodexConnection`（= 杀 `codex app-server` 子进程;SIGKILL 兜底 close,ADR-029）,回收任何仍开着的任务线程。复用 intercom 的 `_exit-on-disconnect` 模式。
- **死亡处理。** 复用连接死亡姿态:运行中途 app-server 死亡终止该会话开着的任务线程;MCP 面 auto-restart 还是 fail-next-call 由 plan 定,但应镜像两个已拍板姿态之一（daemon clean-exit-vs-reconnect ADR-032、MA auto-restart ADR-033）——**很可能是 fail-next-call + 新 `codex_start` 重开**,因 task-scoped 线程跨重启无可 resume、模型直接重开任务即可。
- **隔离。** per-session `CLAUDE_CONFIG_DIR`/cwd 隔离（同 codex 插件）,使两会话的 codex worker 不撞。

## 6. Acceptance criteria / 验收标准

1. A Claude session, with only the MCP plugin installed and `codex login` done, can **proactively** open a codex worker via a single `codex_start` tool call — **no out-of-band daemon, no namespace flag, no HTTP boot**.
2. The session can **steer mid-flight**: after `codex_start`, a `codex_send` while the worker's turn is running injects via `turn/steer`, and its output is retrievable via `codex_poll` (behavior; the billed proof lives in criterion 8).
3. A worker-raised approval/input gate surfaces through `codex_poll` and is answerable via `codex_answer`, unblocking the turn.
4. Two concurrent Claude sessions each get an **isolated** codex worker (no cross-wire).
5. On MCP disconnect the `codex app-server` child is reaped (no orphan).
6. **Task-scoped teardown (the lifetime the model turns on):** `codex_stop` (or task completion) closes **only that task thread** (`closeThread`) while the `codex app-server` child **survives**; a subsequent `codex_start` opens a fresh thread on the **same** child (no re-spawn). This distinguishes layer-3 (task thread) from layer-2 (app-server) teardown, per §5.
7. The `src/codex/` core and relationship state machines are **reused unchanged**; the MCP face is additive (a new thin bus adapter mapping `send`→buffer / `codex_poll`→drain, per §3.2), and the intercom + MA faces still pass their existing test suites.
8. `$0` self-check tier(s) for the tool contract over a fake `CodexConnection`; **one** billed E2E for the real start→steer→answer→stop loop (the single billed proof for criteria 2+3).

1. 只装 MCP 插件 + `codex login` 的 Claude 会话,经单个 `codex_start` 工具调用**主动**开 codex worker——**无 out-of-band daemon、无 namespace flag、无 HTTP boot**。2. 会话能**运行中 steer**:`codex_start` 后,worker turn 跑时 `codex_send` 经 `turn/steer` 注入,输出经 `codex_poll` 可取（行为;billed 证明在准则 8）。3. worker 提的 approval/input gate 经 `codex_poll` 浮现、经 `codex_answer` 应答、解阻 turn。4. 两并发 Claude 会话各得**隔离**的 codex worker（不串线）。5. MCP 断开时 `codex app-server` 子进程被回收（无孤儿）。6. **task-scoped 拆除（模型立足的寿命）:** `codex_stop`（或任务完成）只关**那一个任务线程**（`closeThread`）、而 `codex app-server` 子进程**存活**;随后的 `codex_start` 在**同一个**子进程上开新线程（不 re-spawn）。这区分第 3 层（任务线程）与第 2 层（app-server）拆除,见 §5。7. `src/codex/` core 与 relationship 状态机**原样复用**;MCP 面是增量（一张薄 bus adapter、`send`→缓冲 / `codex_poll`→抽干,见 §3.2）,intercom + MA 两面既有套件仍绿。8. 工具契约对 fake `CodexConnection` 的 `$0` self-check tier;真 start→steer→answer→stop 闭环**一个** billed E2E（准则 2+3 的唯一 billed 证明）。

## 7. Non-goals / 非目标

- **Not** replacing the intercom peer or MA faces — they serve different topologies (§3.2); this is additive.
- **Not** multi-Claude-shared-codex — the MCP face is private to one Claude session (a session may open several concurrent task-scoped subagents, but they are not shared with *other* sessions; cross-session shared codex is the intercom peer face's job).
- **Not** server-initiated push into the conversation — poll-based this iteration; a hook-bridged push is a deferred seam (§4).
- **Not** an Agent/Task-subagent front (it would re-cripple steering, §3.1).
- **Not** Windows support (per the module's existing ADR posture).

**不**替代 intercom peer / MA 面（各守拓扑,§3.2,增量而非替代）;**不**做多-Claude-共享-codex——MCP 面私属单个 Claude 会话（一个会话可并发开多个 task-scoped subagent,但不与*其他*会话共享;跨会话共享 codex 是 peer 面的活）;**不**做 server 主动 push 进对话（本轮 poll 式;hook 桥接 push 是推迟接缝,§4）;**不**走 Agent/Task-subagent 前置（会自废 steer,§3.1）;**不**支持 Windows（按模块既有 ADR 姿态）。

## 8. References / 参考

- [`docs/SUBAGENT.md`](../../../plugins/intercom/docs/SUBAGENT.md) — why an Agent/Task subagent can't be an intercom peer; plus the granularity gap this spec turns on: `SendMessage` steers a running subagent at agent-loop-boundary/mailbox granularity (blocked behind the subagent's in-flight tool call), coarser than codex's mid-turn `turn/steer` — so a subagent relay flattens the bidirectionality the MCP face preserves.
- [`docs/ARCHITECTURE.md`](../../../plugins/intercom/docs/ARCHITECTURE.md) (the intercom `chat` server: client-owned, "寿命≈会话", the single liveness source — the fact that gives (L) its clean host lifecycle) — see the `chat`/MCP-lifecycle discussion (around lines 24, 108, 187).
- [`codex-broker/README.md`](../../codex-broker/README.md) — the three-axis design + the two existing faces this one joins.
- [ADR-027](../decisions/2026-07-04-codex-broker-transport.md) transport · [ADR-028](../decisions/2026-07-04-codex-broker-pooling.md) pool/peer · [ADR-029](../decisions/2026-07-04-codex-broker-ma-backend.md) MA backend · [ADR-032](../decisions/2026-07-04-codex-broker-connection-death.md) daemon death · [ADR-033](../decisions/2026-07-04-ma-codex-connection-auto-restart.md) MA auto-restart — the reused core + death postures to mirror.
- OpenAI `codex` reference plugin (`~/.claude/plugins/marketplaces/openai-codex/plugins/codex/`) — the per-session-broker + fire-and-collect subagent model this contrasts with.
