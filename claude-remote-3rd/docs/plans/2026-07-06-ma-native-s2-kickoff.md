# Kick-off — S2 reawaken / resume lifecycle / Kick-off —— S2 重新唤醒 / 续接生命周期

> **What this is / 这是什么.** A kick-off for a NEW session to implement the S2 plan: [`docs/plans/2026-07-06-ma-native-s2-plan.md`](2026-07-06-ma-native-s2-plan.md) (the *how*), implementing spec [`docs/specs/2026-07-05-ma-native-reawaken-lifecycle.md`](../specs/2026-07-05-ma-native-reawaken-lifecycle.md) (the *what & why*). The **§0 gate is PASSED** (native `--resume` confirmed) and the plan OPEN DECISIONS are resolved — **go straight to Phase 1** (do NOT re-run the gate, do NOT re-plan). Builds on S1 ([ADR-035](../decisions/2026-07-05-ma-native-s1-session-identity.md)) + S3 ([ADR-036](../decisions/2026-07-06-ma-native-s3-config-mcp.md)).

> **这是什么.** 新会话执行 S2 计划的 kick-off。**§0 门槛已过**(原生 `--resume` 实证),开放决策已落定——直接进 Phase 1。建立在 S1(ADR-035)+ S3(ADR-036)之上。

## Current state / 当前状态

S1 (per-session identity + a persisted `claude_session_id`/`cwd`/`spawn_mode` under `metadata["ma:runtime"]`) and S3 (agent config + a **persistent, per-session, id-keyed `config_dir`** where the transcript lives) both shipped and are green. S2 turns idle-reclaim + reconcile from KILL into HIBERNATE + reawaken. What you BUILD ON:

S1(per-session 身份 + `ma:runtime` 里持久化的 `claude_session_id`/`cwd`/`spawn_mode`)与 S3(agent 配置 + 持久、per-session、id-keyed 的 `config_dir`,transcript 就在其中)都已交付且绿。S2 把 idle-reclaim + reconcile 从「杀」变「休眠 + 唤醒」。你构建其上的:

- [`core/argv.ts`](../../managed-agents-api/core/argv.ts) — `buildClaudeArgv(base, { sessionId, extraArgs?, config? })` (pure). **Edit:** add a `--resume` mode (Phase 1) — when resuming, emit `--resume <id>` and NOT `--session-id <id>` (§0-pinned mutually exclusive).
- [`routes/server.ts`](../../managed-agents-api/routes/server.ts) — cloud create spawn assembly at **~L574-620** (`resolveWorkerConfigMode` L83/L574 → `buildMcpConfig` → configDir → `buildClaudeArgv` L610 → `new Session` + the L616-619 tail); `terminateLive` L206 (emits the terminal — hibernate must NOT reuse it); `reclaimIdle` L231; `armIdle` L232; the POST-events **`!l → 404` guard at ~L723** (THIS is the reawaken hook), the terminal-drains-subscribers path ~L681, the terminated→409 guard ~L721, the `session.send` line ~L743 (only reached when already live — NOT the hook); the `live` map + `MA_IDLE_MS` L201; maxSessions ~L429. **Edit:** extract `spawnCloudWorker` (Phase 2); add `hibernateLive` + reawaken at the L723 guard (Phase 3).
- [`core/reconcile.ts`](../../managed-agents-api/core/reconcile.ts) — `reconcileOnBoot` L15 marks cloud orphans `terminated`. **Edit:** resumable orphan → hibernated (Phase 4).
- [`core/types.ts`](../../managed-agents-api/core/types.ts) — `SessionStatus = 'running'|'idle'|'rescheduling'|'terminated'` L51 (the SDK enum — DO NOT add a `hibernated` wire status; hibernated reports `idle`).
- Reuse S1's `ma:runtime` JSON-string (holds `claude_session_id`/`cwd`/`spawn_mode`; S2 adds an internal `hibernated` flag there). Reuse S3's config-dir resolution (the transcript's home). Fakes: `test/fixtures/fake-claude-*.mjs`. Test files: `test/argv.test.ts`, `test/idle.test.ts`, `test/reconcile.test.ts` (extend); a new `test/reawaken.test.ts` + a gated `test/reawaken.live.test.ts`.

**§0 GATE + micro-probes (already run — do NOT re-run; billed):** real claude 2.1.191, `--print`/stream-json: (§0) a minted-UUID `--session-id` DOES become the resumable transcript key; a fresh `claude --print … --resume <same-uuid>` (ALONE) recalled prior context; `--session-id <id> --resume <id>` is REJECTED ("can only be used with --continue or --resume if --fork-session is also specified"). (H4) **inherit-mode resume WORKS too** (no `CLAUDE_CONFIG_DIR` override, default `~/.claude`, `recalled=true`). (H5) resuming a **missing** transcript **fails LOUD** — `exit=1`, stderr `"No conversation found with session ID: <id>"`. So: **reawaken argv = `--resume <id>` alone; native layer-1; hibernate safe default-on for both modes; A3f catches the loud failure → fresh fallback + signal.**

## Paste-ready kick-off prompt / 可粘贴的 kick-off 提示词

```text
You are implementing S2 (reawaken / resume lifecycle) in /home/xp/src/neighbors — a SHARED,
multi-session, Bun-native git repo (other Claude sessions may work here concurrently; honour the
SHARED-REPO git discipline below).

THE GOAL: turn managed-agents-api's cloud idle-reclaim + restart-reconcile from KILL into HIBERNATE +
on-demand REAWAKEN. A reclaimed or restart-orphaned cloud session that receives a new inbound event
re-spawns `claude --resume <claude_session_id>` (context replayed), reusing the SAME cwd/config_dir/
config, instead of returning 409/terminated. Additive & opt-out: MA_HIBERNATE=0 reverts to today's
terminate-on-idle. The §0 gate is PASSED (native --resume proven) — this is mechanism-wiring, not research.

CWD CONVENTION: run bun and git from `claude-remote-3rd/managed-agents-api/`; READ paths prefixed
`managed-agents-api/…` are from the repo ROOT, bare `core/…`/`test/…` resolve from INSIDE
managed-agents-api/. Run `bun test` from managed-agents-api/.

READ, IN ORDER, BEFORE TOUCHING CODE:
  1. docs/specs/2026-07-05-ma-native-reawaken-lifecycle.md — what & why. §0 (GATE PASSED — the measured
     result: --resume <id> alone works, --session-id+--resume mutually exclusive, transcript under
     CLAUDE_CONFIG_DIR), §4 shape, §4a Plan B (NOT taken — native path won), §5 A3/A3r/A3f/A3i/Resource-bound.
  2. docs/plans/2026-07-06-ma-native-s2-plan.md — the plan of record. §1 OPEN DECISIONS are RESOLVED (do
     not relitigate): #1 wire status stays `idle`, internal `hibernated` flag under metadata["ma:runtime"]
     (NO new SDK status); #2 reawaken reuses the create-path config assembly but swaps --session-id → --resume
     (§0-pinned); #3 reawaken reuses S3's persistent per-session config_dir (transcript's home); #4 hibernate
     default-ON, MA_HIBERNATE=0 opt-out, MA_HIBERNATE_TTL_MS bounds disk; #5 reconcile marks resumable orphans
     hibernated not terminated.
  3. docs/decisions/2026-07-05-ma-native-s1-session-identity.md (ADR-035 — the ma:runtime key you extend) +
     docs/decisions/2026-07-06-ma-native-s3-config-mcp.md (ADR-036 — the config assembly + persistent config_dir
     you reuse).
  4. REUSE-UNCHANGED (read, edit only at the named points): core/argv.ts (buildClaudeArgv — add --resume mode);
     routes/server.ts (create spawn ~L574-620, terminateLive L206, reclaimIdle L231, armIdle L232, the
     POST-events `!l → 404` guard ~L723 [THE reawaken hook, NOT the session.send ~L743], terminal-drains-
     subscribers ~L681, terminated→409 ~L721, live map + MA_IDLE_MS L201, maxSessions ~L429);
     core/reconcile.ts (reconcileOnBoot L15); core/types.ts (SessionStatus L51 — DO NOT add a wire status).
  5. test fixtures test/fixtures/fake-claude-*.mjs; extend test/argv.test.ts, test/idle.test.ts,
     test/reconcile.test.ts; new test/reawaken.test.ts + gated test/reawaken.live.test.ts.

LOCKED DECISIONS (from the plan; do not relitigate):
  - Hibernate is a SEPARATE `hibernateLive(id)`, NOT a flag inside terminateLive. terminateLive emits
    session.status_terminated (closes SSE at ~L681) + adds to terminatedSids + sets status=terminated
    (→ POST-events 409s at ~L721) — all of which would DEFEAT reawaken. hibernateLive shares ONLY:
    session.stop() (kills child; stop() sets stopped=true so watchExit suppresses the terminal),
    clearIdle, unmarkLive, writeSessRecord(idle). NO terminal event, NO terminatedSids, status stays idle.
  - A hibernated session's `subscribers` Set lives in a SEPARATE `hibernated: Map<id,{subscribers,
    claudeSessionId,hibernatedAt}>` and its `live` entry is DELETED (do NOT keep a {kind:"hibernated"}
    entry in `live` — that makes live.get(id) truthy → the reawaken !l guard misfires → the event falls
    to l.driver.send on a driverless entry → TypeError; AND inflates live.size for maxSessions/healthz; AND
    the redis marker beat re-marks it live). Carrying the Set through the `hibernated` map keeps pre-
    hibernation SSE streams attached (reawaken reuses it, NOT a fresh Set). Wire SessionObj.status stays
    `idle` (unchanged SDK enum — NEVER a `hibernated` wire status, NEVER repurpose `rescheduling`). Internal
    flag `ma:runtime.hibernated`+`hibernated_at` persists resumability across restart; reawaken clears it (markAwake).
  - Reawaken hooks at the POST-events `!l → 404` guard (~server.ts:723) — which fires correctly because the
    hibernated session is OUT of `live`. Re-spawn SYNCHRONOUSLY there (before `await readJson` ~L727) via
    spawnCloudWorker({resume:true, subscribers}) when (!l AND (hibernated.has(id) OR reconcile-resumable)) —
    synchronous = race-free against concurrent inbounds (the create assembly has no await). argv = --resume
    <claude_session_id> ALONE (NOT --session-id; §0 mutually exclusive). Re-register claudeIdBySession (S1
    collision guard) + markLive via the spawnCloudWorker tail. Exclude `hibernated` from the marker-beat
    filter; count only child-bearing entries for maxSessions/live_sessions.
  - Termination must be HIBERNATION-AWARE: terminateLive's body is gated on live.get(id), so a hibernated
    session (out of live) would skip the terminal-emit + subscriber-drain + map-cleanup — making an
    archive/TTL-sweep of a hibernated session a partial no-op (store flips to terminated but no
    session.status_terminated event, a hung SSE stream, a leaked hibernated entry). So terminateLive must
    ALSO check the `hibernated` map (emit the terminal, drain that Set, hibernated.delete). Reawaken reuses
    the SAME Set object identity (bind the re-spawned makeSink to it, not a fresh Set).
  - PERSIST the RESOLVED config_dir (or null for inherit) + mode into ma:runtime AT CREATE; reawaken READS
    IT BACK (do NOT recompute — mode comes from process.env MA_WORKER_CONFIG_MODE + env.config, which drift
    across restart/env change → a recomputed dir would miss the transcript → silent continuity loss).
  - Factor the create cloud-spawn block (~server.ts:574-620) into spawnCloudWorker({resume, subscribers?})
    INCLUDING the L616-619 tail (live.set/claudeIdBySession.set/markLive/armIdle). Create calls resume:false.
    buildClaudeArgv stays PURE.
  - Hibernate default-ON (both inherit+isolated proven); MA_HIBERNATE=0 → today's terminate (byte-equivalent).
    Persist hibernated_at; a sweep (MA_HIBERNATE_SWEEP_MS) terminates + rms the ISOLATED-mode transcript dir
    past MA_HIBERNATE_TTL_MS (never the shared ~/.claude; inherit config_dir is null). Reawaken re-checks
    maxSessions → 503 honestly.
  - A3f: `--resume <missing>` fails LOUD (exit=1, stderr "No conversation found") — the reawaken spawn opts
    into stderr:"pipe" (create's is stderr:"inherit", uncaptured), matches that signature → re-spawns FRESH
    with --session-id <same> + emits an observable session.reawaken_fresh event; other nonzero exits → honest
    session.error. NEVER silently pretend continuity.
  - Reconcile: resumable CLOUD orphan (has claude_session_id, MA_HIBERNATE≠0) → hibernated; else terminate.
    codex/bridge sessions NEVER hibernate (no --resume path) — kind-gate on live.get(id)?.kind==="cloud".
  - Interrupt is UNCHANGED (child.kill SIGINT ends the turn, session stays live-idle) — interrupt is NOT
    hibernate (A3i). S2 is CLOUD-ONLY. No wire-status change, no new store table, no @modelcontextprotocol/sdk.
    The §0/H4/H5 probes are DONE — do not re-run them.

TASK — implement in phases (each phase: its $0 test slice green + a pathspec commit):
  Phase 1  buildClaudeArgv --resume mode: { sessionId, resume:true } → --resume <id>, NO --session-id;
           resume:false/absent keeps --session-id (regression); never both. Property tests.       [$0]
  Phase 2  extract spawnCloudWorker({resume,subscribers?}) from the create block (resume:false byte-
           equivalent) INCLUDING the live.set/claudeIdBySession.set/markLive/armIdle tail; PERSIST resolved
           config_dir+mode into ma:runtime at create; reawaken spawn opts into stderr:"pipe" (A3f capture);
           markHibernated/markAwake/readHibernated helpers (markAwake clears the flag). Unit tests.  [$0]
  Phase 3  a separate `hibernated` Map + hibernateLive (SEPARATE from terminateLive; no terminal, no
           terminatedSids, status idle, unmarkLive, move Set to `hibernated`, live.delete); reclaimIdle →
           hibernateLive for cloud+resumable when MA_HIBERNATE≠0 else terminateLive; reawaken at the L723
           !l guard (fires because hibernated is out of live) — synchronous, spawnCloudWorker({resume:true,
           subscribers}), hibernated.delete. Exclude hibernated from the marker-beat filter + maxSessions/
           live_sessions count. Teach /events/stream connect about the hibernated Set. Fake-claude tests:
           hibernate (no terminal/no 409/status idle), reawaken (no 404/no TypeError/delivers), SSE carried,
           MA_HIBERNATE=0 terminates, codex kind-gate, maxSessions excludes hibernated, live→hibernated→live.
           FIX test/idle.test.ts (set MA_HIBERNATE=0 — it asserts the old terminate/409 under the new default). [$0]
  Phase 4  reconcile marks resumable CLOUD orphans hibernated (else terminate); first post-restart inbound
           reawakens (rebuilds the hibernated entry at L723). A3f branch: a fake --resume that exits nonzero
           with "No conversation found" → ma-api re-spawns fresh + emits session.reawaken_fresh. GATED
           CCM_LIVE A3 continuity proof: establish secret → force idle-reclaim → follow-up → REAWAKENED
           worker RECALLS the secret (oracle = model continuity), inherit + isolated modes.         [$0 + gated]
  Phase 5  New ADR-037 (verify free) recording hibernate+reawaken (native --resume; wire status idle;
           §0/H4/H5 results). Register in docs/decisions/README.md. Update managed-agents-api/README.md
           (MA_IDLE_MS row: reclaimed→hibernated; new MA_HIBERNATE/MA_HIBERNATE_TTL_MS/MA_HIBERNATE_SWEEP_MS
           rows; reawaken note). Flip S2 spec Status → Accepted with the impl note + probe findings.

NON-REGRESSION (must stay green every phase): full `bun test` from managed-agents-api/; ESPECIALLY
test/sdk.e2e.test.ts, test/api-compat.test.ts, test/reconcile.test.ts, test/idle.test.ts, and the S1
test/session-identity.test.ts + the S3 config suites. Hibernate must not perturb the wire status enum or the
config assembly. With MA_HIBERNATE=0 the behavior is byte-equivalent to today.

SHARED-REPO GIT DISCIPLINE (parallel sessions edit this repo):
  - Stage EXACT pathspec only: `git add -- <paths>` / `git commit -m <msg> -- <paths>`. NEVER git add
    -A/-am/reset --hard/clean -f/bare git stash -u.
  - Before each commit: `git diff --cached --name-status` — staged set must be ONLY your files.
  - Put `-m <msg>` BEFORE the `-- <paths>` separator. Verify EVERY git write with `git log -1 --format=%h%x20%s`.
  - Conventional commits; commit each green phase. BILINGUAL DOCS: English paragraph first, then a CN mirror.

VERIFY (per phase + end): $0 slice green + full suite green; the gated CCM_LIVE A3 continuity proof runs
separately (controller decides the billed run) but must PARSE+SKIP by default. Oracle = the reawakened model
RECALLING prior context, never ma-api's own state flag. Adversarial review at each phase boundary + a
merged-state closeout; two-sided closure (same reviewer confirms AGREED-RESOLVED).

DONE = all 5 phases committed + full suite green (sdk.e2e + api-compat + reconcile + idle + S1/S3 suites green)
+ the gated A3 continuity proof's finding recorded (reawakened worker recalls context, inherit + isolated) +
new ADR-037 + README updated (MA_HIBERNATE) + S2 spec flipped Accepted + closeout review closed. MA_HIBERNATE=0
stays byte-equivalent to today.
```

## Notes for the orchestrator / 给协调者的话

- **The research risk is discharged; the MECHANISM risk was the real one (adversarial review caught it).** The §0/H4/H5 probes proved native `--resume` (isolated + inherit) and the loud missing-transcript failure. But the first plan draft mislocated the mechanism: it tried to make hibernate a `terminateLive` flag (which fires the terminal → closes SSE → 409s the reawaken) and hooked reawaken at L743 (unreachable — the handler 404s at L723 first). The revised plan fixes both: a SEPARATE `hibernateLive`, reawaken at the L723 guard synchronously. Do NOT let a subagent "simplify" hibernate back into a terminateLive branch.
- **The dominant correctness point is config_dir PERSISTENCE (#3)** — the dir is NOT a pure function of the id (it depends on `process.env.MA_WORKER_CONFIG_MODE`, which isn't persisted), so reawaken must READ BACK the resolved config_dir+mode persisted at create, not recompute. A recomputed dir silently misses the transcript on any env drift/restart.
- **Wire-status fidelity (#1):** a hibernated session reports `idle`, never a new/`rescheduling` status; the SDK-typed enum stays unchanged.
- **A3f is mechanized from H5:** `--resume <missing>` fails loud → catch → fresh + signal. Don't let it degrade to silent-fresh (un-signalable) or a hang.
- **`test/idle.test.ts` WILL break under default-on hibernate** (it asserts terminate/409 on a resumable session without MA_HIBERNATE=0) — Phase 3 must update it, not leave it red. This means Phase 3 is not purely additive.

- **研究风险已排除;真正的风险是机制(对抗复审抓到)。** §0/H4/H5 探针证明了原生 `--resume`(isolated + inherit)与缺失 transcript 的 fail-loud。但初版 plan 把机制放错了:想让 hibernate 当 `terminateLive` 的 flag(会发终态→关 SSE→令 reawaken 被 409)、把 reawaken 挂 L743(够不到——handler 在 L723 先 404)。修订版都修了:**独立 `hibernateLive`、reawaken 挂 L723 守卫、同步**。别让 subagent 把 hibernate「简化」回 terminateLive 分支。
- **最要紧的正确性点是 config_dir 持久化(#3)** —— dir 不是 id 的纯函数(依赖没被持久化的 `process.env.MA_WORKER_CONFIG_MODE`),故唤醒须**读回**创建时持久化的 config_dir+mode,别重算。重算的 dir 在任何 env 漂移/重启下会静默错过 transcript。
- **wire-status 保真(#1):** 休眠报 `idle`,绝不新增/repurpose `rescheduling`;SDK 类型 enum 不变。
- **A3f 从 H5 机制化:** `--resume <missing>` fail-loud → 捕获 → fresh + 信号。别退化成 silent-fresh(无法发信号)或 hang。
- **`test/idle.test.ts` 在默认开 hibernate 下会挂**(它对 resumable 会话断言 terminate/409、没设 MA_HIBERNATE=0)——Phase 3 须改它、别留红。故 Phase 3 非纯增量。
