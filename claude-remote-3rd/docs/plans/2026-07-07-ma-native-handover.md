# Handover — ma-api native-fidelity uplift (S0–S5)
# 交接 —— ma-api 原生保真度提升(S0–S5)

**Date:** 2026-07-07 · **For:** a fresh session picking up the ma-api native-fidelity work · **North star:** [S0 index](../specs/2026-07-05-ma-native-fidelity-index.md) — *ma-api 绝不做最小子集,充分接入原生支持。* · **Convention:** bilingual, English first.

> **One-line status.** S1 + S3 + S2 + **S4 + S5** are **Accepted & implemented** (ADR-035 / 036 / 037 / **038 / 039**), all on `main`, suite green. **The S0–S5 native-fidelity stack is COMPLETE.** S5 (workers as first-class peers — token-derived identity, per-tree `/mcp` drive, intercom mesh membership) shipped subagent-driven across P1-P5 (`649d243..e02b4a0`); both keystones proven live with real claude (a real worker's native MCP client spawned a sub-peer in its tree; a real worker registered in a real redis intercom mesh + was reachable). Details: [`2026-07-07-ma-native-s5-plan.md`](2026-07-07-ma-native-s5-plan.md) + [ADR-039](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md).
>
> **一句话状态。** S1 + S3 + S2 + **S4 + S5** 均**已接受并实现**(ADR-035 / 036 / 037 / **038 / 039**),全部在 `main`,测试全绿。**S0–S5 原生保真度栈已完整。** S5(workers 成为一等 peer——token 派生身份、per-tree `/mcp` 驱动、intercom mesh 成员)以 subagent-driven 分 P1-P5 交付(`649d243..e02b4a0`);两个拱心石均以真 claude 真跑证明(真 worker 原生 MCP client 在树内 spawn sub-peer;真 worker 注册进真 redis intercom mesh 且可达)。详见 [`2026-07-07-ma-native-s5-plan.md`](2026-07-07-ma-native-s5-plan.md) + [ADR-039](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md)。

---

## 0. What this work is / 这项工作是什么

The user's original question — *"can a Claude session spawn a same-project peer and talk to it?"* — expanded into a full **native-fidelity uplift** for `managed-agents-api` (ma-api), the local Anthropic-compatible Managed Agents `/v1/sessions` backend that spawns **real `claude` stream-json subprocesses** (the "cloud" execution backend; Role-4 backend impersonator). The build is decomposed into six modules S0–S5. Governing directive: **never a minimal subset — fully wire native `claude` support**, permissive-by-default with opt-in restriction.

用户最初的问题——*「一个 Claude 会话能否 spawn 一个同项目 peer 并与之对话?」*——扩展成对 `managed-agents-api`(ma-api)的完整**原生保真度提升**。ma-api 是本地 Anthropic 兼容的 Managed Agents `/v1/sessions` 后端,spawn **真 `claude` stream-json 子进程**(「cloud」执行后端;Role-4 后端扮演者)。构建拆成六个模块 S0–S5。总纲:**绝不做最小子集——充分接入原生 `claude` 支持**,默认宽松、限制 opt-in。

---

## 1. Module roadmap & status / 模块路线图与状态

| Module | Spec | Status | ADR | Plan |
|---|---|---|---|---|
| **S0** index / north star | [index](../specs/2026-07-05-ma-native-fidelity-index.md) | Draft (living index) | — | — |
| **S1** session identity & native argv | [s1](../specs/2026-07-05-ma-native-session-identity-spawn.md) | **Accepted ✓ implemented** | [ADR-035](../decisions/2026-07-05-ma-native-s1-session-identity.md) | [plan](2026-07-05-ma-native-s1-plan.md) · [kickoff](2026-07-05-ma-native-s1-kickoff.md) |
| **S3** native config & MCP passthrough | [s3](../specs/2026-07-05-ma-native-config-mcp-passthrough.md) | **Accepted ✓ implemented** | [ADR-036](../decisions/2026-07-06-ma-native-s3-config-mcp.md) | [plan](2026-07-06-ma-native-s3-plan.md) · [kickoff](2026-07-06-ma-native-s3-kickoff.md) |
| **S2** reawaken / resume lifecycle | [s2](../specs/2026-07-05-ma-native-reawaken-lifecycle.md) | **Accepted ✓ implemented** | [ADR-037](../decisions/2026-07-06-ma-native-s2-reawaken.md) | [plan](2026-07-06-ma-native-s2-plan.md) · [kickoff](2026-07-06-ma-native-s2-kickoff.md) |
| **S4** HTTP MCP server face | [s4](../specs/2026-07-05-ma-native-http-mcp-face.md) | **Accepted ✓ implemented** | [ADR-038](../decisions/2026-07-07-ma-native-s4-http-mcp-face.md) | [plan](2026-07-07-ma-native-s4-plan.md) · [kickoff](2026-07-07-ma-native-s4-impl-kickoff.md) |
| **S5** worker identity & peer comms | [s5](../specs/2026-07-05-ma-native-worker-identity-peer-comms.md) | **Accepted ✓ implemented** | [ADR-039](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md) | [plan](2026-07-07-ma-native-s5-plan.md) · [kickoff](2026-07-07-ma-native-s5-impl-kickoff.md) |

**Dependency edges:** S1 → {S2, S3, S4}; S3 → {S2, S4}; S2 → S4 (durable `send_and_wait`); S4 → S5. So with S1/S2/S3 done, **S4's prerequisites are all satisfied.**

**依赖边:** S1 → {S2, S3, S4};S3 → {S2, S4};S2 → S4(耐久 `send_and_wait`);S4 → S5。故 S1/S2/S3 完成后,**S4 的前置条件全部满足。**

---

## 2. Measured billed-probe facts (real `claude` 2.1.191) / 实测计费探针事实

These are **empirical**, pinned against real `claude` (each probe cost tokens, user approved). Treat as ground truth; **do not re-guess**.

这些是**实测**、对真 `claude` 钉定的(每个探针花 token、用户已批)。当作 ground truth,**别再猜**。

- **`--session-id` must be a UUID.** A minted UUID passed to `--session-id` becomes the resumable transcript key.
- **`--resume <id>` ALONE resumes a `--print`/stream-json transcript.** A fresh process with `--resume <uuid>` recalled the exact secret from a prior turn. The rc-bridge L63 counter-evidence ("keyed by worker's own UUID") was specific to the RC **data-plane** worker, **not** the in-proc `--print` cloud subprocess — refuted for the cloud path.
- **`--session-id <id> --resume <id>` is REJECTED** — *"--session-id can only be used with --continue or --resume if --fork-session is also specified."* → the reawaken argv is **`--resume <id>` alone** (drop `--session-id`).
- **Transcript lives under `CLAUDE_CONFIG_DIR`** — a persistent config dir is the enabler (S3 decision). Isolating into a wiped temp dir would break resume.
- **`--resume <missing>` fails LOUD** (exit=1, *"No conversation found with session ID: &lt;id&gt;"*) → A3f fresh-fallback is mechanizable, not a silent-continuity guess.
- **BILLED A3 continuity PROOF passed in BOTH `inherit` + `isolated` modes:** a hibernated session reawakened through ma-api via `claude --resume` had the **real model recall** the prior codeword (`MAGENTA-OTTER-7712`) end-to-end. Oracle = model continuity, not ma-api's own state flag.
- **`--mcp-config` target** is a **file** containing `{mcpServers:{<name>:{type:"http",url}}}` for url servers (confirmed billed); stdio shape `{command,args}` still provisional.
- **Permissive-inherit footgun:** a worker inheriting a HEAVY operator `~/.claude` (plugins/MCP/hooks) can wedge a headless stream-json turn; E2E for inherit-mode must seed a clean `CLAUDE_CONFIG_DIR`. This is the S3-documented default-permissive footgun, not a defect.

---

## 3. Key code seams (where the machinery lives) / 关键代码接缝

All under [`managed-agents-api/`](../../managed-agents-api/).

- **`core/argv.ts`** — `buildClaudeArgv(base, {sessionId, resume?, extraArgs?, config?})` pure fn. `resume:true` → `--resume <id>` ALONE (unconditionally strips base `--session-id` **and** base `--resume`); `resume` falsy → `--session-id`. `ClaudeConfig` = {model, systemPrompt{flag,text}, disallowedTools[], allowedTools[], permissionMode, addDirs[], mcpConfigPath, strictMcpConfig}; `configFlags()` maps them. `--allowedTools` emitted ONLY in `allowlist` mode (S3 N1 fix — else it would strip inherited+custom tools and break permissive default); `enabled:false` → `--disallowedTools`.
- **`core/mcp-config.ts`** — `buildMcpConfig(mcpServers)` writes a temp file: `{type:"http",url}` for url, `{command,args}` for stdio. url/http target billed-confirmed; stdio provisional.
- **`core/runtime.ts`** — `readRuntime/markHibernated/markAwake` on `metadata["ma:runtime"]`, a **JSON STRING** (SDK types metadata as `{[key:string]:string}` — non-SDK data must ride inside it, never as new top-level fields). Carries claude_session_id, cwd, spawn_mode, config_dir, mode, hibernated, hibernated_at. `writeRuntime` UNCONDITIONALLY adds the key — **caller must guard for non-cloud** (M1 fix guards it via `wasHibernated`).
- **`routes/server.ts`** — `spawnCloudWorker({...,resume})` (create + reawaken share it); **`hibernateLive(id)`** is SEPARATE from `terminateLive` (child stop + clearIdle + unmarkLive + writeSessRecord(idle) + move subscribers to a separate `hibernated = new Map<id,{subscribers,claudeSessionId,hibernatedAt}>()` + `live.delete` + `markHibernated`; **NO terminal, status stays `idle`**). `terminateLive` is hibernation-aware (also checks `hibernated`, clears stale flag via `markAwake` guarded by `wasHibernated`). **Reawaken fires SYNCHRONOUSLY at the POST-events `if (!l) return ERR(404)` guard (~L950-960)** — reads PERSISTED config_dir+mode, resume:true, reuses the carried Set for SSE continuity, then delivers. `reclaimIdle` kind-gates cloud+resumable+`MA_HIBERNATE≠0`. `sweepHibernated` TTL-terminates + rms ONLY the ma-derived `<dataDir>/worker-config/<claude_session_id>` dir.
- **`cloud-driver/session.ts`** — SessionOpts gained `cwd?, configDir?, captureStderr?, onResumeMiss?, identity?`; `watchExit` routes a resume-miss (nonzero exit + stderr "No conversation found") to `onResumeMiss` else `fail()`.
- **`core/reconcile.ts`** — `reconcileOnBoot` hibernation-aware: preserves a resumable cloud orphan as **idle+hibernated** when `MA_HIBERNATE≠0`, so the first post-restart inbound reawakens it.
- **`core/types.ts`** — `EnvConfig{type?,cwd?,spawn_mode?,permission_mode?,add_dirs?,config_dir?}`, `WorkerConfigMode = "inherit"|"isolated"|"allowlist"`. SDK `SessionStatus` enum UNCHANGED.

**Env vars added:** `MA_INJECT_REMOTE_IDENTITY` (S1, default off), `MA_WORKER_CONFIG_MODE` (S3, default `inherit`), `MA_HIBERNATE` (S2, default ON; `=0` opt-out → byte-equivalent terminate), `MA_HIBERNATE_TTL_MS` (24h), `MA_HIBERNATE_SWEEP_MS` (5m).

---

## 4. S4 — the next module (recommended) / 下一模块

**Goal:** a **co-mounted Streamable-HTTP MCP server** at `/mcp` exposing `spawn_peer` / `send` / `send_and_wait` / `tail_events` / `interrupt` / `list_sessions`, so **any MCP client — including a spawned worker — can programmatically create and drive a same-project peer**, no external operator/SDK client. This is the user's Q5 keystone that turns "external client drives" into "a running Claude self-serves". Full spec: [s4](../specs/2026-07-05-ma-native-http-mcp-face.md).

**Load-bearing open items the plan MUST settle (from S4 spec §5/§8):**

1. **H3 transport feasibility (plan-time spike, do NOT assume):** ma-api serves via a **Bun `fetch`-handler** ([`main.ts:64`](../../managed-agents-api/main.ts#L64) `Bun.serve({fetch: app.fetch})`), but `@modelcontextprotocol/sdk`'s `StreamableHTTPServerTransport` is built around Node `http.IncomingMessage`/`ServerResponse` — **not a drop-in**. Plan must choose (a) a Bun `Request/Response` ↔ sdk-transport adapter, (b) a hand-rolled Streamable-HTTP JSON-RPC handler against `Request`/`Response`, or (c) a Node-compat shim. **A6t acceptance:** an independent MCP client completes `initialize` + `tools/list` + `tools/call` against the Bun-hosted `/mcp`.
2. **Topology is INVERTED vs codex-broker (ADR-034):** that face is per-session, single-in-process-client, stdio, no-auth. S4 is **shared, multi-client, remote, authenticated** → it keeps the direct-drive-the-engine pattern but **needs** `MA_MCP_TOKEN` (A6a), per-client session scoping, and a **per-client/per-tree spawn quota** (A6q — not merely the global `maxSessions=1000`; prevents recursive `spawn_peer` fork-bomb that S5 A7p depends on).
3. **`spawn_peer` convenience:** default toolset, `cwd = caller's project`, config inherited from server (S3 permissive); one worker call should birth a same-project peer. Decide: auto-mint a throwaway agent/env vs require pre-created (leaning convenience path minting permissive defaults + explicit override).
4. **`send_and_wait`** returns completed-turn assistant text synchronously; durable over long gaps because S2 reawaken (A6s). Ship both sync + async-subscribe, `send_and_wait` primary.

**Test strategy (S4 §7):** behavior-first with an **independent MCP client** (sdk or raw JSON-RPC oracle, NOT ma-api's own caller) — `spawn_peer` then `send_and_wait`, assert returned assistant text (oracle = a real turn completing). A `$0` fake-claude tier proves wiring; a gated `CCM_LIVE` E2E proves a real peer turn. Follow codex-broker tiering. Verify wire against MCP spec / sdk `.d.ts`, not self-consistent encode↔decode.

**S4 阻断待定项(plan 必须敲定):** ① **H3 传输可行性**是 plan 期 spike、**不可假设**——ma-api 是 Bun `fetch`-handler,sdk 的 `StreamableHTTPServerTransport` 绕 Node `http.*` 建,**非 drop-in**,三选一(Bun 适配器 / 手写 JSON-RPC framing / Node-compat shim),A6t 用独立 MCP client 过 `initialize`+`tools/list`+`tools/call` 验;② 拓扑相对 codex-broker(ADR-034)**反转**(共享/多客户端/远程/需鉴权)→ 保留直驱、但需 `MA_MCP_TOKEN`+逐客户端 session 作用域+**逐客户端/逐树 spawn 配额**(A6q,防 S5 A7p 的递归 fork-bomb);③ `spawn_peer` 便捷默认(默认 toolset、`cwd=调用方项目`、继承 server config);④ `send_and_wait` 同步返回、靠 S2 唤醒耐久。测试用**独立 MCP client** 做 oracle,$0 fake-claude 验接线 + gated E2E 验真回合。

---

## 5. Working disciplines (MUST follow) / 工作纪律(必守)

The new session inherits every repo + user rule. The non-negotiable ones for THIS work:

- **Shared-worktree git:** multiple Claude sessions share ONE worktree/index. **pathspec-only staging** — `git add -- <paths>` / `git commit -m "..." -- <paths>` (`-m` BEFORE `--`), **NEVER** `git add -A`/`.`/`-am`, NEVER `reset --hard`/`clean -f`/`restore`/bare `stash -u` on the shared tree. Verify every commit with `git log -1` + `git show --name-status`. Coordinate before touching shared files. (`git-commit-discipline` plugin's `avoiding-shared-worktree-conflicts` skill has the command-level how-to.)
- **spec → plan → exec → verify** with **independent adversarial subagent review at EVERY boundary** + **two-sided closure** (return to the SAME reviewer to confirm AGREED-RESOLVED; never self-certify; never `ExitPlanMode` on an un-reviewed fix). Repo skill: `spec-plan-exec-workflow`.
- **subagent-driven implementation:** fresh implementer subagent per task (TDD, pathspec commit) + a task reviewer (spec compliance + code quality) + a final whole-branch review. Guide subagents with the user's judging axis (long-term-correctness over ROI, never-minimal-subset, permissive-default).
- **Billed probes ON APPROVAL only:** any real-`claude` (`CCM_LIVE`) probe costs tokens — ask the user first (they've been approving each with "现在跑(推荐,花 token)"). Gate them behind `CCM_LIVE`; `$0` fake-claude tiers otherwise.
- **Role-4 wire fidelity:** SessionObj stays faithful to the SDK `.d.ts`; non-SDK data rides inside `metadata["ma:runtime"]` as a JSON STRING, never new top-level fields; never change the `SessionStatus` enum.
- **Never-minimal-subset + permissive-default:** wire full native support; default unrestricted, restriction opt-in.
- **Output in Chinese** to the user (English terms/code stay English). No hard-wrapping prose.
- **git-discipline-guard hook footgun:** a bash heredoc containing the literal string "git add -A" (even inside doc text) trips the PreToolUse guard. Use the **Write tool** to create brief/doc files, not a bash heredoc.

---

## 6. Verification snapshot (at handover) / 交接时验证快照

- **HEAD** = `f90d57f` (a peer's acp-adapter README commit). All **9 S2 commits** (`94f8edc, 219bd20, 0fb411d, f1be727, ee7256a, 3252495, d617e77, d1e4941, 166cda5`) intact in history.
- **Suite green** at HEAD: `bun test` in `managed-agents-api/` → **0 fail** (Ran 225 tests across 48 files, ~206 pass / 19 skip).
- **S1/S2/S3 specs** show `**Status:** Accepted`; **S4/S5 specs** show `**Status:** Draft`; **no S4/S5 plan/kickoff files exist.**

---

## 7. Start the new session with / 新会话如何开始

Copy the kickoff prompt in [`2026-07-07-ma-native-s4-kickoff.md`](2026-07-07-ma-native-s4-kickoff.md). It directs the new session to pick up **S4**: read this handover + the S4 spec, run the `spec-plan-exec-workflow` starting from **planning** (the spec is Draft — the plan must first settle the H3 transport spike + auth/quota topology before any code), with adversarial review at each boundary and billed probes only on approval.

复制 [`2026-07-07-ma-native-s4-kickoff.md`](2026-07-07-ma-native-s4-kickoff.md) 里的 kickoff 提示词。它指示新会话接手 **S4**:读本交接 + S4 spec,从 **planning** 开始跑 `spec-plan-exec-workflow`(spec 尚 Draft——plan 须先敲定 H3 传输 spike + 鉴权/配额拓扑再写代码),每边界对抗复审、计费探针仅在批准后跑。

---

## 8. Post-S5 roadmap / S5 之后的路线图 (2026-07-08)

The S0–S5 stack is COMPLETE. Remaining items are the explicitly-DEFERRED scope recorded across the specs/ADRs (each with a why + what-un-defers-it, per the S0-index rule) + the closed follow-ups. **Refs (authoritative Anthropic MA docs) now live at `~/refs/claude-code-<ver>/managed-agents-docs/MA-*.md`** (moved from the old in-tree git-ignored `refs/`).

**Closed follow-ups (done, on `main`):** S4 ADV-1 redis-up (ephemeral-redis harness runs redis-mode `send_and_wait` + SSE for real) · `archive` MCP tool (ownership-checked) · `observeToolCalls` audit-log consumer (+ forensic seam-widen: target + outcome) · parametrized registry-derived cross-tree isolation sweep (auto-covers new drive tools) · **C1** `list_sessions` owner-filter over the FULL set (P3-m2).

**Open (grounded, prioritized by the user 2026-07-08 as C → A → B):**

| Item | Size | Status / notes |
|---|---|---|
| **A — honor agent `skills`** | **DONE** ✓ ([ADR-040](../decisions/2026-07-08-ma-native-a-skills-materialization.md), spec Accepted, commits `2107ff2..f84a7b0`) | Both arms billed-proven with real claude 2.1.202: an anthropic `xlsx` ref + a custom Skills-API-uploaded skill each materialize into the worker's `<CLAUDE_CONFIG_DIR>/skills/<directory>/` (isolated/allowlist) and are LOADED + INVOKED (`Skill` tool fires; a file-only nonce surfaces). Implemented: `parseSkillRefs`+max-20 in `mintAgent`, synchronous `materializeSkills` (path-traversal/control-char/never-throw hardened), `spawnCloudWorker` wire (create + both reawaken paths, ma-derived dir only), the `/v1/skills` Skills API (`skills-2025-10-02`: multipart upload, frontmatter-extracted name/directory, versions, `fflate` ZIP download), custom-ref materialization. Un-defers ADR-036. Spike + probes: [`../../exp/2026-07-08-ma-skills-materialization/`](../../exp/2026-07-08-ma-skills-materialization/). Follow-ups (ADR-040 §deviations): the systemic bare-`session.error` shape + list-route page cursors, fix catalog-wide together. |
| **W — wire-fidelity follow-ups (of A)** | **DONE** ✓ ([plan](2026-07-08-ma-wire-fidelity-followups-plan.md), commits `cb24fc2..e7451f6`) | The three systemic ADR-040 §deviations, fully fixed (user-directed): **W1** `session.error` → SDK `error:{unknown_error,message,retry_status}` for genuine terminal failures (codex `EVENT.ERROR` keyed on `willRetry`=retrying/exhausted), informational notes (skills + codex gate-expired) → a new ma-specific **`session.notice`** event (SDK-client deserialization oracle in `test/sdk.e2e.test.ts`); **W2** all 5 GET list routes → SDK **`PageCursor` `{data,next_page}`** (real `for await …list()` auto-pagination oracle); **W3** materialize into operator-supplied `config_dir` too, leak-free via an ma-managed manifest + a `sharedByLivePeer` skip-sweep guard (never deletes a concurrent peer's live skill, incl. custom-`"latest"` version-drift). Suite 411 pass / 0 fail. ADR-040 §deviations #1/#2/#3 → RESOLVED. |
| **B — rc-bridge workers as peers** | ✅ **DONE (2026-07-09)** | Shipped: a bridge worker is now a first-class callback-capable peer via `spawn_peer {backend:"bridge"}` — [ADR-041](2026-07-08-ma-native-b-rc-bridge-peer.md), [spec](../specs/2026-07-08-ma-native-b-rc-bridge-peer.md) (Accepted-implemented), [plan](2026-07-08-ma-native-b-rc-bridge-peer-plan.md). REUSED S5's machinery; the change was the injection point (ccr-ingress spawn builders) + the cross-component identity handoff (ma-api → rc-bridge engine → spawn) + the `isolated`+`bypassPermissions` permission model (allowlist reversed). **Billed-proven:** BP5 (worker-identity callback) + BP10 (non-subset bypass) + BP6 (mesh join + two-system sid cross-check + reachability), ~$0.50. Follow-ups (named, not cut): Q5 (post-restart token re-mint), Q3-(a) (ma-api seed intercom into the isolated dir at mint so bridge peers are mesh-capable out of the box — today a deployment must seed it). |
| **C2 — cwd/spawn_mode into bridge/codex** | ✅ **DONE ⊂ B** | Subsumed by B: the bridge dispatch threads `cwd` (and the full identity payload) onto the work item → the orchestrator's `spawnWorker` lands it. `spawn_mode`→`--spawn` remains deferred (see below), same as cloud. |
| `multiagent` passthrough | DEFER | Native Task/subagent orchestration is large; S4/S5 recursive `spawn_peer` IS the ma-api-native path. Un-defer: its own spec. |
| `spawn_mode`→`--spawn` flag | DEFER | Persisted, not emitted; `--spawn` unverified for `claude --print` (ADR-035). Un-defer: verify headless semantics. |
| output-styles / thinking-budget / partial-messages | DEFER | Cosmetic/streaming-granularity for a headless worker. Un-defer: a use case. |
| per-worker token rotation (`headersHelper`) | DEFER | Static per-worker token today; blast radius bounded (ADR-039). Un-defer: short-TTL rotation wanted. |
| per-worker uid isolation | out of S0 scope | The D2-accepted co-resident-token limit; needs a permissions/sandbox spec. |
| `/mcp` marketplace-plugin packaging | DEFER | In-tree `.mcp.json` today; marketplace packaging like codex-subagent's deferred-then-shipped path (S4 spec §8). |
| recursive/cascade `archive` (tree teardown) | small | The `archive` tool is per-session; a whole-subtree archive is a natural extension. |
