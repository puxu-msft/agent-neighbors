# Spec S2 — Reawaken / resume lifecycle
# 规格 S2 —— 重新唤醒 / 续接生命周期

**Status:** Accepted (implemented; [ADR-037](../decisions/2026-07-06-ma-native-s2-reawaken.md)) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** S1 (stable persisted session id + cwd/spawn_mode), S3 (config-dir/transcript-persistence decision — LANDED, ADR-036) · **Blocks:** S4 (durable `send_and_wait`) · **Decision:** [ADR-037](../decisions/2026-07-06-ma-native-s2-reawaken.md) · **Convention:** bilingual, English first.

> **Implemented in commits `d7af4c7..d617e77` ([ADR-037](../decisions/2026-07-06-ma-native-s2-reawaken.md)).** The billed A3 continuity proof PASSES in BOTH `inherit` + `isolated` modes — a hibernated session reawakened through ma-api via `claude --resume` has the real model recall prior context end-to-end (oracle = model continuity, not ma-api's own state flag). / **实现于提交 `d7af4c7..d617e77`（[ADR-037](../decisions/2026-07-06-ma-native-s2-reawaken.md)）。** billed A3 连续性证明在 `inherit` + `isolated` **两种**模式下均**通过**——经 ma-api 经 `claude --resume` 重新唤醒的休眠会话让真模型端到端回忆先前上下文（oracle = 模型连续性、非 ma-api 自家状态标志）。

## 0. BLOCKING pre-verification — PASSED / 阻断前置验证 —— 已过

> **§0 GATE RESULT (billed probe, real claude 2.1.191, 2026-07-06): PASSED. Native transcript resume WORKS for `--print`/stream-json.** A minted-UUID `--session-id` DID become the resumable transcript key — the rc-bridge L63 counter-evidence is **REFUTED for the cloud `--print` path**. Measured: (1) turn 1 `claude --print --input-format stream-json --session-id <uuid>` established a secret; `system/init.session_id === minted`. (2) A FRESH process `claude --print … --resume <uuid>` (alone) **recalled the exact secret** — `recalled=true`, same `system/init.session_id`. (3) `--session-id <id> --resume <id>` is **rejected**: *"--session-id can only be used with --continue or --resume if --fork-session is also specified."* So **the reawaken argv is `--resume <id>` ALONE** (H2 pinned: the two flags are mutually exclusive; drop `--session-id` on reawaken). The transcript lives under `CLAUDE_CONFIG_DIR` (the probe shared one persistent dir across both runs — confirming S3's persistent-config-dir decision is the enabler). **S2 takes the native layer-1 path, NOT Plan B.**
>
> **§0 门槛结果(billed 探针,真 claude 2.1.191,2026-07-06):已过。原生 transcript resume 对 `--print`/stream-json 成立。** 铸的 UUID `--session-id` 确实成为可 resume 的 transcript key——rc-bridge L63 反证对 cloud `--print` 路径**被推翻**。实测:(1) turn 1 建立秘密、`system/init.session_id === minted`;(2) 一个**全新进程** `--resume <uuid>`(单独)**回忆出确切秘密**;(3) `--session-id <id> --resume <id>` **被拒**(二者互斥,须加 `--fork-session`)。故**唤醒 argv 是 `--resume <id>` 单独**(H2 钉定:唤醒时丢掉 `--session-id`)。transcript 存于 `CLAUDE_CONFIG_DIR`(探针跨两次运行共享一个持久 dir——坐实 S3 持久 config-dir 决策是使能件)。**S2 走原生 layer-1 路径、非 Plan B。**

This entire spec rested on one **unproven** premise: that a cloud worker's transcript can be resumed by the session id ma-api controls. The repo's only real-`claude` evidence **contradicted** it: the 2.1.191 E2E in [`rc-bridge/README.md`](../../rc-bridge/README.md#L63) records the worker transcript is *"keyed by the worker's own UUID (not the bridge `--session-id`)"*. **The §0 gate above refuted that for the `--print` path** — the counter-evidence was specific to the RC-bridge *data-plane* worker, not the in-proc `--print` cloud subprocess this spec targets.

本 spec 曾建立在一个**未证**前提上:cloud worker 的 transcript 能靠 ma-api 掌控的 session id 恢复。仓内唯一的真-`claude` 证据曾**反证**它([`rc-bridge/README.md`](../../rc-bridge/README.md#L63))。**上面的 §0 门槛对 `--print` 路径推翻了该反证**——那条反证特定于 RC-bridge *数据面* worker,不是本 spec 针对的 in-proc `--print` cloud 子进程。

**Gate (PASSED before S2 entered plan):** a gated real-claude probe — mint an id, spawn `claude --print --input-format stream-json --session-id <id>`, run a turn, kill, then re-spawn and attempt resume; assert the second worker replays prior context **and** report the exact working flag combination. **Result: `--resume <id>` alone works; `--session-id`+`--resume` is mutually exclusive.** This probe was owned by S2 and pinned H2.

**门槛(S2 进 plan 前已过):** 一个 gated 真-claude 探针——已如上执行。**结果:`--resume <id>` 单独可用;`--session-id`+`--resume` 互斥。**

## 1. Goal / 目标

**One line.** Turn ma-api cloud's idle-reclaim and restart-reconcile from **"kill / close honestly"** into **"hibernate + on-demand reawaken"**: a reclaimed or restart-orphaned session that receives a new inbound event **re-spawns `claude --resume <session-id>`** (context replayed) instead of returning 404/terminated.

**一句话。** 把 ma-api cloud 的 idle-reclaim 与重启 reconcile 从**「杀掉 / 诚实关闭」**变成**「休眠 + 按需唤醒」**:被回收或重启孤儿化的会话收到新 inbound 事件时,**重启 `claude --resume <session-id>`**(重放上下文),而不是返回 404/terminated。

This is the user's Q3: "再次发往它的命令,能否重新唤醒而不是起一个全新的？" — answered natively.

这正是用户的 Q3:「再次发往它的命令,能否重新唤醒而不是起一个全新的?」——用原生机制回答。

## 2. Current state (traced) / 现状(已溯源)

- **Idle → kill.** A cloud session idle beyond `MA_IDLE_MS` (default 30m) is `stop()`-ed via `terminateLive` — child killed, terminal event emitted ([`routes/server.ts:206`](../../managed-agents-api/routes/server.ts#L206) region). `armIdle`/`clearIdle`/`reclaimIdle` drive the clock ([`routes/server.ts:231`](../../managed-agents-api/routes/server.ts#L231)).
- **Restart → close.** Boot reconciliation transitions each orphaned cloud session (its claude child died with the previous process) to an honest terminal state; a post-reconcile inbound gets a **409** (the session is marked terminated, so `POST events` returns 409, [`routes/server.ts:721`](../../managed-agents-api/routes/server.ts#L721) — the reconcile comment's "would 404" describes the pre-reconcile hazard, not the actual response) ([`core/reconcile.ts:15`](../../managed-agents-api/core/reconcile.ts#L15)).
- **Interrupt → SIGINT.** `child.kill("SIGINT")` on interrupt ([`cloud-driver/session.ts:122`](../../managed-agents-api/cloud-driver/session.ts#L122)).
- **Persistence today** stores the catalog + event log (SQLite, [ADR-023](../decisions/2026-06-30-ma-sqlite-persistence.md)) — **not** the live child, and **not** (yet) a durable claude session id to resume from.

## 3. Native mechanisms (layer 2 proven in-repo; layer 1 UNVERIFIED) / 原生机制(层2仓内可证;层1待验证)

Two candidate native layers. **Only layer (2) is proven in-repo; layer (1) — the cloud primary path — is `[I]` unverified** and is exactly what §0's gate probes.

两个候选原生层。**仅层 (2) 仓内可证;层 (1)——cloud 主路——是 `[I]` 未验证**,正是 §0 门槛所探。

1. **Transcript resume `[I] UNVERIFIED for --print/stream-json`.** `claude --resume <session-id>` / `--continue` re-attaches a prior transcript in *interactive* CLI usage — but the repo has **no evidence** it works for a `--print` non-interactive stream-json worker, and the rc-bridge L63 counter-evidence (§0) suggests the transcript may be keyed by a different UUID. Requires the transcript to still exist (not isolated into a wiped temp `CLAUDE_CONFIG_DIR` — joint constraint with S3). **This is the §0 gate.**
2. **RC sequence-reattach `[C] proven`** ([report 03 §3](../../rc-bridge/reports/03-transport.md#L65)): process-spawn reattach via `CLAUDE_BRIDGE_REATTACH_SESSION` / `_SEQ` / `_OUTBOUND_ONLY`, or a persisted on-disk bridge pointer; the data plane resumes from `from_sequence_num` / `Last-Event-ID` and dedups by seq — **missed messages replayed by sequence number.** In-session, `reattachSequenceNum → initialSequenceNum`; null creds → fresh-session fallback. This is the **bridge** backend's proven reawaken; it does not directly cover the cloud in-proc subprocess.

For the cloud backend (in-proc `claude` subprocess, not the RC data plane), layer **(1)** is the *intended* primary path but must clear the §0 gate; layer (2) is the proven reference for the bridge backend's reawaken.

对 cloud 后端(in-proc `claude` 子进程,非 RC 数据面),层 **(1)** 是*意图*主路但须过 §0 门槛;层 (2) 是 bridge 后端重唤醒的已证参照。

## 4. Shape of the change / 改动形态

- **Stable session id + placement (from S1).** Every MA session has a persisted, stable claude `--session-id` **and** its resolved `cwd` + `spawn_mode` (S1 §4). Reawaken re-spawns **in the same cwd/spawn-mode** — critically for `worktree` mode, the same worktree (see §4b). S2 **owns the exact reawaken argv combo** (`--session-id <same>` vs `--resume <id>` vs both — possibly mutually exclusive), pinned by the §0 gate against real `claude`.
- **Idle-reclaim becomes hibernate.** Instead of emitting `status_terminated`, an idle session transitions to a new non-terminal **`hibernated`** internal state: child stopped (resource freed) but session **not** terminal, `live` entry dropped, catalog status marks resumable. The idle timer still fires; the difference is the *effect*.
- **Lazy reawaken on inbound.** The `POST /v1/sessions/{id}/events` dispatch (the `!live → 404` guard, [`routes/server.ts:723`](../../managed-agents-api/routes/server.ts#L723) — NOT the later `session.send` line) currently requires a live entry. New: if the session is `hibernated` (or reconcile-orphaned but resumable), **re-spawn** the worker synchronously AT THAT GUARD (reusing persisted id + cwd + spawn_mode + config_dir), re-register `live`, then deliver the event — transparent to the caller.
- **Reconcile re-spawns, not closes.** [`core/reconcile.ts`](../../managed-agents-api/core/reconcile.ts) marks resumable orphans as `hibernated` rather than terminal, so the first post-restart inbound reawakens them.
- **Don't isolate the transcript into a wiped dir.** Interacts with S3's `CLAUDE_CONFIG_DIR` choice — reawaken requires the transcript to persist across the child's death. **S3's config-dir decision lands first**; S2 depends on it (resolves the M3 ordering concern — S2 is *not* freely parallel with S3).

### 4a. Plan B if the §0 gate fails / §0 门槛不过时的 Plan B

If a `--print`/stream-json session genuinely cannot be transcript-resumed by a controllable id, S2 does not silently degrade. Options, decided at plan time: **(B1)** ma-api re-injects the prior conversation itself on reawaken (replay stored events as context — ma-api already archives the full event log in SQLite), independent of claude's own transcript; **(B2)** hibernate is disabled and the honest current behavior (terminate) is kept, with the durability gap documented; **(B3)** adopt the proven layer-(2) seq-reattach for the bridge backend only. Never pretend continuity that isn't real (see A3f).

若 `--print`/stream-json 会话确实无法用可控 id resume,S2 不静默降级。plan 时择一:**(B1)** ma-api 自己在唤醒时重注入先前对话(重放存储的事件为上下文——ma-api 已在 SQLite 归档完整事件日志),不依赖 claude 自带 transcript;**(B2)** 禁用 hibernate、保留诚实的现行为(terminate)、记录耐久缺口;**(B3)** 对 bridge 后端采用已证的层-(2) seq-reattach。绝不伪造不存在的连续性(见 A3f)。

### 4b. Worktree-on-reawaken / worktree 唤醒

For `spawn_mode: worktree`, reawaken must reuse the **same** git worktree the session first ran in. Plan must decide: is the worktree persisted and reattached, or recreated? A recreated worktree loses uncommitted WIP — surface that. (Interacts with the shared-worktree discipline this repo lives by.)

`spawn_mode: worktree` 时,唤醒须复用会话首次运行的**同一** git worktree。plan 须定:worktree 是持久化重连,还是重建?重建会丢未提交 WIP——须 surface。(与本仓赖以生存的共享工作树纪律相关。)

## 5. Acceptance criteria / 验收标准

- **A3.** A session idle past `MA_IDLE_MS`, then sent a new event, **reawakens via `--resume`** and continues with prior context (assert the worker sees earlier turns), not a fresh empty session. (maps S0 A3)
- **A3r.** After an ma-api process restart, a previously-active session's first inbound event reawakens it (reconcile marked it resumable, not terminal).
- **A3f.** If the transcript is genuinely gone (e.g. resume creds null / transcript purged), fall back to a fresh session **honestly** (mirrors the native `bridge_repl_v2_reattach_fallback`), with an observable signal — never silently pretend continuity.
- **A3i.** Interrupt semantics unchanged (SIGINT ends the turn); interrupt is not hibernate.
- **Resource bound.** Hibernated sessions hold **no** live child (the fork/DoS bound at [`routes/server.ts:429`](../../managed-agents-api/routes/server.ts#L429) counts only live). Reawaken re-checks `maxSessions` before spawning.

## 6. Test strategy / 测试策略

Behavior-first ([[intercom-test-discipline]]): drive a real (`CCM_LIVE`) session, force idle-reclaim, send a follow-up, assert the resumed worker references earlier context — the **oracle is the model's actual continuity**, not ma-api's own state flag. Unit-test the state machine (`live → hibernated → live`) and the fallback branch (resume-null → fresh) with a fake claude. Verify reconcile re-spawn with a simulated restart (persisted resumable session → inbound → live again).

行为优先([[intercom-test-discipline]]):跑真(`CCM_LIVE`)会话、强制 idle-reclaim、发后续、断言恢复的 worker 引用了早前上下文——**oracle 是模型真实的连续性**,不是 ma-api 自家状态标志。状态机(`live → hibernated → live`)与 fallback 分支(resume-null → fresh)用 fake claude 单测。reconcile 重启重生用模拟重启验证。

## 7. Open questions (for plan) / 待定(留给 plan)

- Exact resume flags for the cloud subprocess: `--resume <id>` alone vs `--session-id <id> --resume` vs `--continue`. Pin against real `claude` 2.1.191 — do not guess.
- Hibernate vs eager-terminate policy: is hibernate the default, or opt-in per `environment.config`? (Leaning default-on with a max-hibernation TTL to bound disk.)
- Bridge/codex backends: do they get an analogous reawaken (RC seq-reattach for bridge; codex thread re-open), or is S2 cloud-only for now? (Scope note, not necessarily in-spec.)
- Transcript retention interplay with S3 `CLAUDE_CONFIG_DIR` — joint constraint.

## 8. Living-doc touch on completion / 完成时活文档回写

Update [`managed-agents-api/README.md`](../../managed-agents-api/README.md) (the `MA_IDLE_MS` row semantics change from "reclaimed/terminated" to "hibernated/reawakenable") + [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) session-lifecycle. New ADR records the hibernate-vs-kill decision. Note interplay in the `docs/todo/redis-session-lifecycle.md` candidate if it touches session ownership.
