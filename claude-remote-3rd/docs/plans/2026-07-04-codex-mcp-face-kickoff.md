# Kick-off — codex-broker's MCP-server face (a Claude session's private, task-scoped, steerable codex subagent)
# Kick-off —— codex-broker 的 MCP-server 面（Claude 会话的私有、task-scoped、可 steer 的 codex subagent）

> **⚠️ SUPERSEDED / 已被取代 (shipped 2026-07-04).** This kick-off is preserved as history; it is NOT the current shape. The face **shipped** — plan of record: [`2026-07-04-codex-mcp-face-plan.md`](2026-07-04-codex-mcp-face-plan.md); decision: [ADR-034](../decisions/2026-07-04-codex-mcp-face.md); spec now Accepted. **Two things below are stale:** (1) the "LOCKED"/Phase-1 **`direct-parent` bus adapter** (`src/bus/<name>.mjs`, send→buffer/poll→drain) was NOT built — OPEN DECISION #1 resolved to **direct-drive a `CodexSession` per handle** (`src/mcp/handle.mjs`, the MA `codex-driver` shape; no bus adapter, no per-handle `SubagentRelationship`); (2) "Nothing of the MCP face exists yet" is no longer true. Read this only for the original problem framing + open-decision list; for the shipped shape read the plan + ADR-034. / 本 kick-off 作为历史保留、非现状。该面**已交付**——计划：[`2026-07-04-codex-mcp-face-plan.md`](2026-07-04-codex-mcp-face-plan.md)；决策：[ADR-034](../decisions/2026-07-04-codex-mcp-face.md)；spec 已 Accepted。**下文两处过时：**（1）「LOCKED」/Phase-1 的 **`direct-parent` bus adapter** 未建——OPEN DECISION #1 定为**每 handle 直驱 `CodexSession`**（`src/mcp/handle.mjs`，MA `codex-driver` 形态；无 bus adapter、无 per-handle `SubagentRelationship`）；（2）「MCP 面本身零存在」已不成立。此处仅供原始问题框架 + 开放决策清单参考；现状看计划 + ADR-034。

> **What this is / 这是什么.** A **kick-off prompt** for a NEW session that implements the MCP-server face specified in [`docs/specs/2026-07-04-codex-mcp-subagent-face.md`](../specs/2026-07-04-codex-mcp-subagent-face.md). The spec is the *what & why* (posture decision, adversarially reviewed, two-sided closure). This kick-off is the *how to start*: current state, paste-ready prompt, locked decisions, open decisions the plan must settle, load-bearing invariants, and risks. **The new session should FIRST write a TDD plan off the spec** (the repo's `spec → plan → exec` discipline), get it adversarially reviewed, THEN implement.

> 这是给**新会话**的 kick-off,实现 [spec](../specs/2026-07-04-codex-mcp-subagent-face.md) 里定的 MCP-server 面。spec 是*做什么/为什么*(姿态决策、经对抗复审双边闭环);本 kick-off 是*怎么起步*:当前状态、可粘贴提示词、锁定决策、plan 必须定的开放决策、承重不变量、风险。**新会话应先从 spec 出一份 TDD plan**(仓库的 `spec → plan → exec` 纪律)、经对抗复审、再实现。

## Current state / 当前状态

**Everything the MCP face reuses is already on `main` and green.** The spec's whole thesis is that this face is **additive** — a new thin bus adapter + an MCP server process, reusing the existing core unchanged:

- `src/codex/` — the `CodexConnection`/`CodexSession` pool. `openThread()` → `closeThread(threadId)` is the per-thread (task-scoped) lifecycle the face leans on; `inject()` is the `turn/steer` (running) / `turn/start` (idle) RPC that IS capability (S); gate machine (`onServerRequest` held-gate + `resolveGate`) + neutral `EVENT` model already built. **Do not modify.**
- `src/bus/port.mjs` — `MessageBusPort` is **already a PULL contract** (poll + per-message ack) and explicitly names a future `direct-parent` adapter (`port.mjs:5`). `InMemoryBus` in the same file is the closest reuse for the new adapter's buffer semantics.
- `src/relationship/subagent.mjs` — `SubagentRelationship` drives a `CodexSession` over any bus, bidirectionally (inbound → `inject`; assistant output → `bus.send`; gate → `bus.send(expects_reply)` → reply resolves the gate). **Read it — but see OPEN DECISION #1: it is single-session-bound.**
- 14-tier `$0` `test-selfcheck.mjs` + `scenarios/*.mjs` (fake-`CodexConnection` pattern in `scenarios/_lib.mjs`) + a billed `e2e-subagent.mjs` — the test scaffolding the new tier + E2E slot into.

**Nothing of the MCP face exists yet.** No `src/bus/` MCP adapter, no MCP server entry, no `codex_*` tools. This is a greenfield additive build against a stable core.

**已复用的一切都在 `main`、绿的。** spec 的全部论点就是这张面**增量**——一张薄 bus adapter + 一个 MCP server 进程,原样复用现有 core:`src/codex/`(池 + `openThread/closeThread` task-scoped 生命周期 + `inject()`=（S）+ gate 机 + 中立 EVENT,**别改**)、`src/bus/port.mjs`(**本就是 PULL 契约**、已点名未来 `direct-parent` adapter;同文件 `InMemoryBus` 是新 adapter 缓冲语义的最近复用)、`src/relationship/subagent.mjs`(双向驱动 `CodexSession`——**读它,但见开放决策 #1:它单会话绑定**)、14 层 `$0` selfcheck + `scenarios/_lib.mjs` 的 fake-client 模式 + billed `e2e-subagent.mjs`。**MCP 面本身零存在**,是稳定 core 上的绿地增量。

## Paste-ready kick-off prompt / 可粘贴的 kick-off 提示词

```text
You are implementing a NEW execution face for the `codex-broker` module in
/home/xp/src/neighbors — a SHARED, multi-session, Bun-native git repo (other Claude
sessions may work here concurrently; honour the SHARED-REPO git discipline below).

THE FACE: an MCP server that lets a Claude session PROACTIVELY launch a private,
TASK-SCOPED, mid-flight-steerable codex subagent. Claude Code spawns the MCP server
per session; the model calls codex_start/send/poll/answer/interrupt/stop tools; each
codex_start opens a task-scoped thread (born for a task, steered throughout, gone at
codex_stop/task-completion — NOT resident, unlike the peer face). This is codex-broker's
FOURTH face, alongside intercom-peer, MA-backend, and the (default) subagent relationship.

CWD CONVENTION: run all `bun`/`git` for this module from `claude-remote-3rd/codex-broker/`;
paths below are relative to the neighbors repo ROOT (i.e. `claude-remote-3rd/codex-broker/...`
from the root, bare `src/...`/`scenarios/...` from INSIDE `codex-broker/`).

READ, IN ORDER, BEFORE WRITING ANY PLAN OR CODE:
  1. claude-remote-3rd/docs/specs/2026-07-04-codex-mcp-subagent-face.md — THE SPEC (what & why;
     adversarially reviewed, two-sided closure). §3.3 is the consolidated face-distinction table;
     §4 the tool surface; §5 the THREE lifetimes (host=session / app-server=shared / thread=task);
     §6 the acceptance criteria (esp. #6 task-scoped teardown); §7 non-goals.
  2. claude-remote-3rd/docs/plans/2026-07-04-codex-mcp-face-kickoff.md — this kick-off.
  3. The code you REUSE UNCHANGED (read, do not modify):
     - src/codex/connection.mjs (openThread ~85 / closeThread ~141 / close ~148 — task-thread vs
       app-server teardown), src/codex/session.mjs (inject() ~135-172 = turn/steer running /
       turn/start idle; onServerRequest gate machine; neutral events), src/codex/events.mjs (EVENT).
     - src/bus/port.mjs (MessageBusPort = PULL contract; InMemoryBus; the `direct-parent` seam it names).
     - src/relationship/subagent.mjs (bidirectional drive over a bus — READ, but it is single-session-
       bound; see OPEN DECISION #1).
     - src/relationship/peer.mjs (contrast: residency-scoped, N parents). managed-agents-api/codex-driver/
       index.ts (the OTHER existing consumer that drives CodexSession DIRECTLY, no relationship — a
       precedent for OPEN DECISION #1).
  4. The MCP-server REFERENCE (how Claude Code spawns/owns a stdio MCP server, lifecycle=session):
     plugins/intercom/mcp/intercom-server.mjs (bootstrap), intercom-server.impl.mjs (tool registration
     + per-tool handlers + startBeatLoop), _exit-on-disconnect.mjs (the stdin/onclose wiring that
     reaps the server on disconnect — CRITICAL for teardown / no-orphan, acceptance criterion #5).
  5. Test scaffolding you extend: test-selfcheck.mjs (append a Tier), scenarios/_lib.mjs (FakeCodexClient),
     scenarios/subagent-contract.mjs + compact-contract.mjs (the $0 contract-scenario pattern),
     scenarios/e2e-subagent.mjs (the billed E2E pattern — the new billed loop slots here).

LOCKED DECISIONS (from the spec; do not relitigate):
  - POSTURE: MCP-server face. NOT an Agent/Task-subagent front (it flattens codex's mid-turn steer to
    the subagent's coarse mailbox boundary — spec §1/§3.1). NOT a launch-hook on the peer daemon
    (orphan-reparent + fixed-alias collision — spec §3.1).
  - ADDITIVE: reuse src/codex/ core + the relationship state machines UNCHANGED; the face is a new
    src/bus/ adapter + an MCP server. The intercom + MA faces MUST still pass their existing suites.
  - (S) IS INHERITED, not invented: turn/steer already works over any MessageBusPort. The adapter is
    THIN — map the port's `send`-to-parent onto an in-memory buffer that codex_poll drains; map poll
    onto what codex_send enqueues; degrade register/beat/listPeers to in-process no-ops (no Redis,
    no alias — the "parent" is the calling Claude session). This is the `direct-parent` adapter.
  - POLL, not push: codex_poll is the port's native PULL cadence, not a degradation. Server-initiated
    push into the conversation (a hook bridge) is OUT OF SCOPE this iteration (spec §4/§7).
  - TASK-SCOPED threads: codex_stop (or task completion) closes ONLY that thread (closeThread — a local
    detach); the codex app-server child SURVIVES for other/future handles; only session-end / MCP
    disconnect reaps the child (CodexConnection.close()). Acceptance criterion #6 asserts exactly this.
  - LAZY app-server: spawn the shared `codex app-server` on the FIRST codex_start; a session that never
    calls a codex tool spawns nothing. codex login stays a prerequisite; fail a tool call LOUDLY if
    unauthenticated (not silently).
  - PER-SESSION isolation + no Windows (module's existing ADR posture).

OPEN DECISIONS the PLAN must settle (flag + resolve with an adversarial reviewer BEFORE coding):
  #1 [LOAD-BEARING] One-relationship-per-handle vs direct-CodexSession-drive. SubagentRelationship is
     SINGLE-session-bound (one this.session; rejects non-parent senders; per-instance gate maps). The
     spec says "several concurrent task-scoped subagents (thread-per-handle)" per session. Two ways to
     honour that with an unchanged core: (a) instantiate ONE SubagentRelationship PER handle, each with
     its own CodexSession + its own direct-parent bus buffer (cleanest "reused unchanged"; the codex_poll
     for handle H drains H's buffer); or (b) drive CodexSession DIRECTLY per handle (what codex-driver
     does in MA — no relationship), letting the MCP server own the event→buffer + gate correlation. Pick
     one with rationale; (a) maximizes reuse, (b) is thinner if the relationship's single-parent binding
     / alias / setName machinery is dead weight here. Do NOT modify SubagentRelationship to be multi-handle.
  #2 codex_poll cursor + at-least-once. Per-handle cursor; ack semantics (does codex_poll auto-advance,
     or return a cursor the next call passes back?). Bound the buffer (a never-polled handle must not grow
     unboundedly — cap + drop-oldest-with-notice, or backpressure). Decide gate-event ordering vs output.
  #3 codex_answer gate correlation. The held gate has a gateId (JSON-RPC int, internal). The tool must
     expose a STABLE handle-scoped id the model round-trips (like MA's driver mints its own sevt_ id) —
     do NOT leak the raw app-server gateId. Reuse the neutral REQUIRES_ACTION event's shape.
  #4 Death handling for the MCP face. Spec §5 says most likely fail-the-next-call + a fresh codex_start
     respawns (a task-scoped thread has nothing to resume). Confirm: mirror which of ADR-032 (daemon
     clean-exit/reconnect) / ADR-033 (MA auto-restart)? Recommend fail-next-call (no in-flight session to
     resume; model just re-starts the task). Settle it; don't hand-wave.
  #5 MCP dependency bootstrap. The intercom server has an ensure-deps bootstrap (@modelcontextprotocol/sdk
     etc. into plugin data dir). Decide whether the codex MCP server needs the same, or ships deps a
     simpler way. Do NOT cargo-cult intercom's Redis machinery — this face needs NO Redis.

CONSUMER-CORRECTNESS INVARIANTS (carry these into the plan; they are the safety net the billed E2E can't
fully cover):
  - codex_send maps to inject(): running → turn/steer (mid-generation), idle → turn/start. NEVER swallow a
    non-steerable rejection wrong — the core already returns INJECT_DEFERRED for a compact/review turn
    (session.mjs); the MCP face must surface "deferred, retry" to the model, not a hard error.
  - Every held gate is answered or safe-defaulted: on codex_stop / thread teardown / app-server death,
    reject-all-gates (the core does this in session.close()); the MCP face must not leave a tool call
    hanging on a gate whose thread is gone.
  - Task-scoped teardown is EXACT: codex_stop closes ONE thread (closeThread) and does NOT touch the
    client; only CodexConnection.close() (session end / disconnect) kills the app-server child. A test
    MUST assert child-survives-codex_stop + subsequent-codex_start-reuses-same-child (criterion #6).
  - No cross-handle wire: two concurrent handles in one session must not see each other's events/gates
    (per-handle buffer + per-handle gate map). Two concurrent SESSIONS get isolated app-servers (criterion #4).
  - No orphan: MCP disconnect reaps the codex app-server child (criterion #5) via the _exit-on-disconnect
    stdin/onclose wiring — DO wire it; a client-spawned stdio server that ignores stdin-close leaks children.

TASK — write the PLAN first, then implement in phases (each phase: $0 tier green + pathspec commit):
  Phase 0  Plan-of-record off the spec (files, the direct-parent adapter shape, the 6 tools' contracts,
           resolve OPEN DECISIONS #1–#5) → adversarial review → two-sided closure → commit the plan.
  Phase 1  The direct-parent bus adapter (src/bus/<name>.mjs): send→buffer, poll→drain, no-op
           register/beat/listPeers. $0 contract scenario (fake CodexConnection) + a selfcheck Tier.
  Phase 2  The handle manager + the 6 codex_* tool handlers (over the adapter + OPEN-DECISION-#1 choice):
           start/send/poll/answer/interrupt/stop, per-handle cursor + gate correlation. $0 contract tier.
  Phase 3  The MCP server entry (stdio, session-lived) + _exit-on-disconnect wiring + lazy app-server
           spawn + auth fail-loud. Plugin manifest / .mcp.json registration.
  Phase 4  One billed E2E: real codex_start → codex_send (mid-turn steer) → codex_answer (a real gate) →
           codex_stop; assert child-survives-stop + reuse (criterion #6). Gated like e2e-subagent.mjs.
  Phase 5  Living docs: flip the spec Status Draft→Accepted (or write an ADR-034 recording the shipped
           shape + any OPEN-DECISION resolutions that diverged from the spec's "most likely"); update
           codex-broker/README (add the face to Layout + a run/verify line), ROADMAP (Near-term→Shipped),
           CHANGELOG, decisions/README.

SHARED-REPO GIT DISCIPLINE (this repo is edited by parallel sessions):
  - Stage with EXACT pathspec only: `git add -- <paths>` / `git commit -- <paths>`. NEVER `git add -A`/
    `-am`/`reset --hard`/`clean -f`/bare `git stash -u` (they sweep or destroy peers' uncommitted WIP).
  - Before each commit: `git diff --cached --name-status` — the staged set must contain ONLY your files.
  - Conventional commits; commit each green phase; don't let a red/half tree block others.
  - Bash-output caution: this repo has seen polluted tool output where a `git commit` echoes success but
    did NOT land. VERIFY every git write with an independent minimal command (`git log -1 --format=%h%x20%s`),
    never trust the commit echo. Write commit messages to /tmp/msg-*.txt and `git commit -F` (no heredoc).

VERIFY (per phase + at the end):
  - `bun test-selfcheck.mjs` ($0, all tiers incl. the new one) green; the intercom + MA faces' existing
    suites still green (run `bun test` in managed-agents-api/ too — the MA face imports src/codex/).
  - The billed E2E (Phase 4) run once, gated, on your own model channel (~$0.3).
  - Adversarial review at each phase boundary + a merged-state closeout review before "done"; two-sided
    closure (return to the SAME reviewer to confirm AGREED-RESOLVED), never self-certify.
```

## Notes for the orchestrator / 给协调者的话

- **The plan is the first deliverable, not code.** The spec deliberately leaves the tool signatures and the relationship-vs-direct-drive choice (OPEN DECISION #1) unsettled — those are plan-level, and #1 is load-bearing enough to warrant its own adversarial review before any tool handler is written.
- **The single biggest reuse risk** is treating `SubagentRelationship` as multi-handle. It is single-parent by construction (rejects non-parent senders, one `this.session`). The clean reuse is *one instance per handle*; the alternative is direct `CodexSession` drive (MA's `codex-driver` precedent). Either keeps the core unchanged — the plan just must pick and justify.
- **Don't cargo-cult intercom's Redis/alias/beat machinery.** The `direct-parent` adapter's whole point is that register/beat/listPeers are no-ops and there is no Redis, no namespace, no alias. The spec's §3.2 "thin adapter" bullet is the contract.
- **The billed E2E must prove the task-scoped seam** (criterion #6), not just start→steer→stop: assert the app-server child survives `codex_stop` and a second `codex_start` reuses it. That is the headline behavior the whole lifetime model turns on.

- **plan 是第一交付物、不是代码。** spec 刻意把工具签名与「relationship vs 直驱」(开放决策 #1)留给 plan——#1 承重到值得在写任何工具 handler 前单独对抗复审。
- **最大的复用风险**是把 `SubagentRelationship` 当多 handle 用。它构造上单父(拒非父发送方、单 `this.session`)。干净复用是*每 handle 一个实例*;备选是直驱 `CodexSession`(MA `codex-driver` 先例)。两者都不改 core——plan 只需选一个并论证。
- **别照搬 intercom 的 Redis/别名/beat。** `direct-parent` adapter 的全部要点就是 register/beat/listPeers 都是 no-op、无 Redis、无 namespace、无别名。spec §3.2「薄 adapter」那条是契约。
- **billed E2E 必须证 task-scoped 缝**(准则 #6),不止 start→steer→stop:断言 app-server 子进程扛过 `codex_stop`、第二个 `codex_start` 复用它。这是整个寿命模型立足的头号行为。
