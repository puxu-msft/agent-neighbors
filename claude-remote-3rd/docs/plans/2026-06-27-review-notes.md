# Adversarial review notes — restructure doc set (round 1)
# 对抗复审记录 —— 重构文档集（第 1 轮）

An independent adversarial reviewer audited the decision record + spec + 6 stage plans against the **real current code** (`ingress/`/`control/`/`sessions/`). It found 5 BLOCKERs and several false factual claims. This note records the outcome: what was fixed, and what remains as tracked (non-blocking) follow-ups. Per the decision record's audit ethos (ADR-015), defects and their resolution are logged, not silently patched.

一位独立对抗复审者拿决策记录 + spec + 6 份 stage plan 对照**真实现有代码**(`ingress/`/`control/`/`sessions/`)审计,发现 5 个 BLOCKER 与若干虚假事实声明。本记录:已修什么、剩什么作为可追踪(非阻塞)后续。按决策记录审计精神(ADR-015),缺陷与其解决被记录、非静默修补。

## Fixed in round 1 / 第 1 轮已修

| # | Sev | Defect | Fix |
|---|-----|--------|-----|
| 3 | BLOCKER | `control/bin/server.mjs` had no migration destination — silently deleted by Stage 2.6 | spec §4 row + Stage 2.2 `git mv … → rc-bridge/api/bin.mjs` |
| 4 | BLOCKER | `control/bin/drive.mjs` (operator CLI) had no destination | spec §4 row + Stage 2.1 `git mv … → rc-bridge/broker/drive.mjs` |
| 7 | BLOCKER | Stage 2.4 deleted `state/data-plane/work` while `test-selfcheck.mjs` still imported them (tree red) | Task 2.4 now PREREQUISITE: run after Task 2.5's rewire |
| 9 | BLOCKER | Stage 5 co-mount called non-existent `handleRcBridge` on a `node:http` server with no `fetch` interface | Stage 2.2 Step 4 adds the `handleRcBridge(Request)→Response\|null` export |
| 11 | BLOCKER | `buildServer` never threaded `dataDir`; MA persistence untested through the server | Stage 3 Step 3b widens `buildServer` opts + adds a server-level restart test |
| 17 | MAJOR | FALSE: "control's only Node APIs are `child_process/crypto/http`" | ADR-011 + spec §5 corrected to the real set `{…,url,path,fs,os}` |
| 18 | MAJOR | FALSE: "only one `node` invocation to switch" — really 4 scripts + in-scenario `spawn('node',…)` | ADR-011 + spec §5 + Stage 2.5 enumerate all |
| 19 | MAJOR | FALSE: "work.mjs field order is byte-asserted by spawn-contract" (it asserts values, not key order) | Stage 1.3 rationale corrected; the new test is *added* coverage |
| 12 | MAJOR | spec claimed a uniform `put/get/list/delete` store; the two stores have distinct shapes | spec §5 corrected + a Store-shape note added |

## Tracked follow-ups (non-blocking) / 可追踪后续（非阻塞）

These are real (MAJOR/MINOR) but do not block staged execution; fold them in during a round-2 pass or while executing the relevant stage.

这些是真问题(MAJOR/MINOR),但不阻塞分阶段执行;在第 2 轮或执行相关阶段时并入。

- **[MAJOR #15]** Lease-reclaim is unit-tested on the pure queue (Stage 1.1) but not end-to-end through the broker heartbeat + api reclaim route. Add a Stage 2 integration test: broker claims, stops heartbeating, engine/api reclaims.
- **[MAJOR #14]** The "uniform driver interface" (`start`/`send`/`stop`) shared by `cloud-driver` (the `Session` class) and `bridge-driver` is asserted but not defined/grounded. Define the shared interface and adapt `Session` to it so `routes/` can treat both uniformly (Stage 4.3).
- **[MINOR #16]** `reclaim_older_than_ms` is named in the ADRs but the queue takes ad-hoc `leaseMs`/`now`. Define one `reclaimOlderThanMs` engine constant used by both the claim lease and the broker heartbeat interval.
- **[MINOR #23]** Stage 2.3's "as the joint E2E already drives it" is imprecise: the E2E already injects via `ccr-ingress.push`, not control's `data-plane`. The real coupling to rewire is operator `/_say` + the `test-selfcheck` Tiers that import `pushClientEvent`/`session`. Sharpen the wording.
- **[MINOR #5/#6]** `ingress/server.mjs` (top-level entry) + the `*.sh` helpers + `payloads/` move via the `ingress/** → ccr-ingress/**` glob; call them out so a reviewer knows they survive.
- **[MINOR #1/#2]** Standardize the `e2e-joint.mjs` reference count as "5 import lines + 2 path strings (26, 47)"; add `test-selfcheck.mjs:51` to the spec's grounded reference list.
- **[MINOR #10/#13/#20/#21]** Wording/precision: verify the `managed-agents-api/test → ../../rc-bridge/` relative depth at execution; declare the final `buildServer` union type once; state precisely "today: unknown agent → stubbed snapshot; unknown environment_id → accepted unchecked" (Stage 3.4 rejects both); don't over-generalize "the E2E runs under bun" to all scenarios.

## Round 2 — consensus reached / 第 2 轮——达成共识

The fixes were sent **back to the same reviewer** (resumed via its agentId) to verify — closing the loop rather than self-certifying. Verdict: **all 5 BLOCKERs genuinely resolved (not relabeled), all 4 false-claim corrections factually accurate against the real code; execution-ready modulo the logged follow-ups, no round-2 BLOCKER.** It raised two residual MINORs from the fixes themselves, both now closed:

修复被**送回同一复审者**(经 agentId 续起)核验——闭环而非自证。结论:**5 个 BLOCKER 全真解决(非改标签)、4 处虚假声明更正对照真代码全准确;除已登记后续外可执行,无第 2 轮 BLOCKER。** 它指出修复本身引入的两个残留 MINOR,现均已闭合:

- **[from #9 fix] Duplicate "Step 4" in Stage 2 Task 2.2** — the fetch-handler step and the commit step were both "Step 4". Fixed: commit renumbered to Step 5.
- **[#7 robustness] prose prerequisite → physical renumber** — Tasks 2.4/2.5 physically swapped so the delete (now 2.5) follows the move+rewire (now 2.4); executor-proof for an isolated per-task subagent, not reliant on a banner being read.



The review inspected the real `control/`/`ingress/`/`sessions/` source, not just the docs — which is how it caught the orphaned `bin/` files, the `spawn('node',…)` calls, and the `buildServer` signature. The BLOCKERs were re-verified against the code before fixing (receiving-code-review discipline). A round-2 review after the follow-ups land would close the loop.

复审检查了真实 `control/`/`ingress/`/`sessions/` 源码、不只看文档——这才抓出孤儿 `bin/` 文件、`spawn('node',…)`、`buildServer` 签名。BLOCKER 修前都对照代码复核(receiving-code-review 纪律)。后续并入后再跑第 2 轮复审即闭环。
