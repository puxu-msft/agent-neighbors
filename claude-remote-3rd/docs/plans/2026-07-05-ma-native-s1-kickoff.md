# Kick-off — S1 per-session identity & native argv (foundation for ma-api native-fidelity) / Kick-off —— S1 per-session 身份与原生 argv(ma-api 原生保真度地基)

> **What this is / 这是什么.** A kick-off for a NEW session to implement the S1 plan: [`docs/plans/2026-07-05-ma-native-s1-plan.md`](2026-07-05-ma-native-s1-plan.md) (the *how*), which implements spec [`docs/specs/2026-07-05-ma-native-session-identity-spawn.md`](../specs/2026-07-05-ma-native-session-identity-spawn.md) (the *what & why*). The spec is *what & why*; the plan is *how*; this kick-off is *how to start*. **The plan-of-record already exists and its OPEN DECISIONS are resolved — go straight to Phase 1** (do NOT re-plan).

> **这是什么.** 给新会话执行 S1 计划的 kick-off:[计划](2026-07-05-ma-native-s1-plan.md)(*how*)落实 [spec](../specs/2026-07-05-ma-native-session-identity-spawn.md)(*what & why*)。计划已存在且开放决策已落定——**直接进 Phase 1**,不要重新规划。

## Current state / 当前状态

The `managed-agents-api` cloud backend is on `main` and green. S1 makes it spawn `claude` per-session instead of with one global minimal argv. What you BUILD ON (read, mostly do-not-modify except the named edit points):

`managed-agents-api` cloud 后端在 `main` 上、绿。S1 让它按会话 spawn `claude`,取代全局单份最小 argv。你构建其上的(读、除具名编辑点外基本别改):

- [`core/argv.ts`](../../managed-agents-api/core/argv.ts) — `DEFAULT_ARGV` (line 4), the 9-element global argv, no `--session-id`. **Edit point:** add a pure `buildClaudeArgv` here (Phase 1). Keep the file's side-effect-free style.
- [`cloud-driver/session.ts`](../../managed-agents-api/cloud-driver/session.ts) — `SessionOpts` (line 7), `Bun.spawn(this.opts.argv, { …, env: {...process.env} })` **with no cwd key** (line 42), `watchExit`'s `code !== 0` branch (line 65) → `fail()` which emits `session.error` (line 243) on non-zero exit (reuse for the worktree honest-error path; confirmed not a hang). **Edit points:** add `cwd?` to `SessionOpts` + thread into `Bun.spawn` (Phase 2); add opt-in identity env (Phase 4). **NOTE:** `translate.ts` has no `system` case, so the claude `system/init` line is dropped — not on the ma wire.
- [`routes/server.ts`](../../managed-agents-api/routes/server.ts) — `POST /v1/sessions` handler (line 350), the `config.type` dispatch read (line 431), `new Session({ …, argv: opts.claudeArgv, … })` (line 469). **Edit point:** resolve+persist per-session fields at create (Phase 3).
- [`core/store.ts`](../../managed-agents-api/core/store.ts) — `sessions(id, json)` JSON-blob table (line 83), `putSession` (line 118). **Key fact: JSON-blob-per-row ⇒ new session fields need NO SQL migration.** Do not add a table.
- [`core/types.ts`](../../managed-agents-api/core/types.ts) — `SessionObj` (line 50, the SDK-faithful wire object), `metadata: Record<string,unknown>` (line 65), `EnvObj.config: unknown` (line 25). **Edit points:** add an `EnvConfig` type; runtime facts go under `metadata["ma:runtime"]`, NOT new top-level fields.
- [`test/fixtures/fake-claude-tool.mjs`](../../managed-agents-api/test/fixtures/fake-claude-tool.mjs) — the deterministic fake `claude` stream-json to extend for cwd/argv assertions. Test files to extend: `test/argv.test.ts` (new), `test/session.test.ts`, `test/store.test.ts`, `test/live.smoke.test.ts` (gated).

**Greenfield you create:** `buildClaudeArgv`, `EnvConfig`, the `metadata["ma:runtime"]` runtime record, the per-session resolve at create, identity-env injection, `test/argv.test.ts`.

**In-flight caveat:** the S1 spec Status is Draft (Phase 5 flips it to Accepted). Peers may edit this shared worktree — honor the git discipline below; the S1 spec + this plan are on `main` as of the commit that added them.

## Paste-ready kick-off prompt / 可粘贴的 kick-off 提示词

```text
You are implementing S1 (per-session identity & native argv) in /home/xp/src/neighbors — a
SHARED, multi-session, Bun-native git repo (other Claude sessions may work here concurrently;
honour the SHARED-REPO git discipline below).

THE GOAL: replace managed-agents-api's cloud backend single global minimal DEFAULT_ARGV with a
per-session argv builder that wires Claude Code's native session-identity + placement surface:
a caller-minted (or MA-minted) claude --session-id, a per-session cwd, and native spawn_mode
(same-dir default / worktree), plus the native worker-side identity env. This is the FOUNDATION
module — S2 (reawaken), S3 (config/MCP), S4 (/mcp face) all extend the same builder. Additive
and non-breaking: with no per-session fields set, spawn is byte-equivalent to today.

CWD CONVENTION: run all `bun`/`git` from `claude-remote-3rd/managed-agents-api/`; READ paths
below prefixed `managed-agents-api/…` are from the neighbors repo ROOT, bare `core/…`/`test/…`
resolve from INSIDE `managed-agents-api/`. Run `bun test` from `managed-agents-api/`.

READ, IN ORDER, BEFORE TOUCHING CODE:
  1. docs/specs/2026-07-05-ma-native-session-identity-spawn.md — the what & why (esp. §3 the three
     levers, §4 shape, §5 acceptance A1/A2/A1e/A1i/Regression). NOTE the §2 counter-evidence: a
     passed --session-id may NOT become the transcript key — S1 does NOT assert transcript identity;
     that is S2's gated pre-verification. S1's A1 is scoped to argv-presence + system/init echo.
  2. docs/plans/2026-07-05-ma-native-s1-plan.md — the plan of record. Its §1 OPEN DECISIONS are
     RESOLVED (do not relitigate): #1 fields on environment.config; the claude id comes in on the
     create body as `claude_session_id` (NOT `session_id`); cwd/spawn_mode are cloud-only (bridge/
     codex ignore them). #2 runtime facts under SessionObj.metadata["ma:runtime"], NOT new top-level
     wire fields; the fidelity guard is a structural diff vs the SDK .d.ts key set (NOT sdk.e2e, which
     ignores unknown keys). #3 worktree = native default + honest session.error on missing repo, DEFER
     a hook contract; #4 identity env is OPT-IN, default OFF (MA_INJECT_REMOTE_IDENTITY), effect-checked
     in the gated smoke.
  3. REUSE-UNCHANGED (read, edit only at the named points): core/argv.ts (DEFAULT_ARGV L4),
     cloud-driver/session.ts (SessionOpts L7, Bun.spawn L42, watchExit→fail L62),
     routes/server.ts (POST /v1/sessions L350, config.type L431, new Session L469),
     core/store.ts (sessions(id,json) L83 — JSON-blob, NO SQL migration; putSession L118),
     core/types.ts (SessionObj L50, metadata L65, EnvObj.config L25).
  4. REFERENCE (read-only, do NOT modify): ccr-ingress/src/spawn.mjs — spawnArgsFor (L21, emits
     --session-id + --replay-user-messages) and spawnWorker({cwd}) (L80) prove the native flags are
     ACCEPTED; they do NOT prove transcript-identity semantics. Native spawn-mode set + precedence:
     rc-bridge/reports/01-architecture.md §Spawn modes (L54).
  5. test/fixtures/fake-claude-tool.mjs (a fake claude — NOTE: it ignores process.argv/cwd, so
     Phase 2/3 need a NEW cwd+argv-echoing fake or a Session-constructor argv spy); test/session.test.ts,
     test/store.test.ts (suites you extend); new test/argv.test.ts ($0 property tests) + new
     test/argv.live.test.ts (the gated direct-spawn A1/A1i smoke). NOTE: MA drops the claude
     `system/init` line (translate.ts has no `system` case), so system/init.session_id is NOT on the
     ma event wire — the A1 smoke must spawn claude directly and read raw stdout.

LOCKED DECISIONS (from the plan; do not relitigate):
  - Per-session cwd/spawn_mode live on environment.config (cloud-only; bridge/codex silently ignore
    them — document, don't reject). The claude id comes in on the POST /v1/sessions body as
    `claude_session_id` (NEVER `session_id` — it sets the claude --session-id, DISTINCT from
    SessionObj.id which stays session_<ULID>, core/ids.ts:24; a caller must not expect
    sessions.get(that) to resolve). It is a non-SDK request extension: accepted, but note it.
    Resolve where config.type is already read (server.ts:431).
  - Runtime facts (claude_session_id, cwd, spawn_mode) persist as a JSON-STRING value under
    metadata["ma:runtime"] on the existing SessionObj (JSON.stringify(...); the value is a STRING,
    not an object — the SDK .d.ts declares metadata as {[key:string]:string}, so an object value
    would itself be a nested type divergence). NEVER add a top-level SessionObj field (wire divergence
    — SessionObj is returned verbatim on /v1/sessions, pinned to the SDK .d.ts). No SQL migration.
  - The wire-fidelity guard is a SUBSET check: every top-level key ma emits on SessionObj is declared
    by the SDK .d.ts BetaManagedAgentsSession type (optional-aware — the SDK has keys ma omits like
    deployment_id?, so subset/no-extra-key, NOT strict equality), plus an assertion that
    metadata["ma:runtime"] is a string. sdk.e2e.test.ts / api-compat.test.ts do NOT catch an extra
    top-level key (the SDK decoder ignores unknown keys; api-compat only tests the negotiate seam) —
    they are regression guards, not this tripwire.
  - buildClaudeArgv is a PURE, side-effect-free function; test by PROPERTIES, never byte-pin the
    whole array. Omitting per-session fields returns the base argv unchanged (the regression anchor).
  - worktree mode: native default; missing repo → honest session.error via the watchExit code!==0
    branch (session.ts:65) → fail() emits session.error (session.ts:243), never a hang. Do NOT build a
    WorktreeCreate hook contract (deferred to S2 §4b).
  - Identity env (CLAUDE_CODE_REMOTE_SESSION_ID/_ENVIRONMENT_TYPE/CLAUDE_CODE_REMOTE) is OPT-IN,
    default OFF, gated by MA_INJECT_REMOTE_IDENTITY. Default-off preserves the Regression byte-
    equivalence (env stays {...process.env}). The gated smoke (flag ON) is the effect-check; S5
    decides whether to promote it or use --append-system-prompt instead.
  - S1 does NOT assert transcript-resume identity. A1 = argv contains --session-id X AND (via a DIRECT
    claude spawn reading raw stdout) system/init.session_id === X. The transcript-key question is S2's.

WIRE-FIDELITY INVARIANTS (the safety net the unit tests must enforce):
  - Every top-level key ma emits on SessionObj MUST be declared by the SDK .d.ts
    BetaManagedAgentsSession type — assert as a SUBSET / no-extra-key check (optional-aware; the SDK
    declares keys ma omits, e.g. deployment_id?, so NOT strict equality). Runtime facts ride ONLY as a
    JSON-STRING under metadata["ma:runtime"] (the SDK metadata type is {[key:string]:string} — a
    string value honors it; an object value would be a nested divergence). Assert the value is a
    string. Failure mode: an extra top-level key (or an object metadata value) is a Role-4 divergence
    the SDK E2E will NOT catch (it ignores unknown keys).
  - With the identity flag OFF (default), Bun.spawn argv/env/cwd is byte-equivalent to today (omit the
    cwd key when undefined; do not inject identity env). Asserting cwd/env-equivalence needs a fixture
    that ECHOES process.cwd()/process.argv — neither existing fake does; add a small echoing fake or
    spy on the Session constructor argv (do not assert at a phantom wire).
  - Reserve the `ma:` metadata prefix (mirrors the ma:sess Redis key convention); server value wins
    on a caller-metadata collision.

TASK — implement in phases (each phase: its test slice green + a pathspec commit):
  Phase 1  buildClaudeArgv pure builder + test/argv.test.ts (property tests).            [$0]
  Phase 2  cwd?: on SessionOpts threaded into Bun.spawn + EnvConfig type; regression via a
           cwd-echoing fake fixture.                                                      [$0]
  Phase 3  session-create resolves claudeSessionId (body claude_session_id ?? crypto.randomUUID())
           + env.config.{cwd,spawn_mode}, persists metadata["ma:runtime"] = JSON.stringify({...}) (a
           STRING value), spawns via buildClaudeArgv; argv observed via a constructor-argv spy or
           argv-echoing fake; collision reject; wire-fidelity = top-level-keys SUBSET of the SDK .d.ts
           (optional-aware, not equality) + metadata["ma:runtime"] is a string.            [$0]
  Phase 4  A1 init-echo smoke that SPAWNS CLAUDE DIRECTLY (buildClaudeArgv + Bun.spawn, read the
           child's RAW stdout for system/init.session_id — MA drops the system line, so it is NOT on
           the ma wire); assert === minted, WITH a fallback: if claude echoes its OWN uuid, downgrade
           A1 to argv-presence-only and hand the identity question to S2. Opt-in identity env
           (MA_INJECT_REMOTE_IDENTITY=1) A1i effect-check in the same gated file (new
           test/argv.live.test.ts).                                                       [~cents, gated]
  Phase 5  flip S1 spec Status Draft→Accepted; write the ADR (per-session builder replaces global
           constant; runtime under metadata["ma:runtime"]; wire SessionObj unchanged; cwd/spawn_mode
           cloud-only; identity env opt-in); update managed-agents-api/README.md execution-backends +
           docs/ARCHITECTURE.md.

SHARED-REPO GIT DISCIPLINE (this repo is edited by parallel sessions):
  - Stage with EXACT pathspec only: `git add -- <paths>` / `git commit -m <msg> -- <paths>`. NEVER
    `git add -A`/`-am`/`reset --hard`/`clean -f`/bare `git stash -u` (they sweep or destroy peers' WIP).
  - Before each commit: `git diff --cached --name-status` — the staged set must contain ONLY your files.
  - Conventional commits; commit each green phase; don't let a red/half tree block others.
  - Put `-m <msg>` BEFORE the `-- <paths>` separator (a message after `--` is read as a pathspec and
    the commit silently no-ops). Verify EVERY git write with `git log -1 --format=%h%x20%s` — never
    trust the echo.
  - BILINGUAL DOCS: any doc you write/update = English paragraph first, then a CN mirror (code blocks
    / commands need not be translated).

VERIFY (per phase + at the end):
  - Each phase: `bun test` (from managed-agents-api/) stays fully green — the whole MA suite is the
    regression guard, not just the new slice.
  - Wire-fidelity: the ACTUAL guard is Phase 3's top-level-keys SUBSET check vs the SDK .d.ts
    (optional-aware) + the metadata["ma:runtime"]-is-a-string assertion. test/sdk.e2e.test.ts +
    test/api-compat.test.ts must also stay green, but they do NOT catch an extra top-level key or an
    object metadata value (SDK ignores unknown keys) — treat them as regression guards, not the oracle.
  - Live proof (once, gated): `CCM_LIVE=1 bun test test/argv.live.test.ts` — A1 init-echo via DIRECT
    claude spawn + raw stdout (NOT through ma-api), plus MA_INJECT_REMOTE_IDENTITY=1 A1i effect-check.
    A few cents. A1's echoes-own-uuid fallback means the result is RECORDED, not an unconditional gate.
  - Adversarial review at each phase boundary + a merged-state closeout review before "done";
    two-sided closure (return to the SAME reviewer to confirm AGREED-RESOLVED), never self-certify.

DONE = all 5 phases committed + full MA suite green + the SessionObj top-level-keys SUBSET check vs
the SDK .d.ts passes (optional-aware) + metadata["ma:runtime"] asserted a string (sdk.e2e/api-compat
also green as regression) + the CCM_LIVE argv.live smoke ran and its A1 finding is RECORDED
(echoes-minted → A1 full; echoes-own-uuid → A1 downgraded to argv-presence, handed to S2 — either
reaches Accepted) + the A1i effect-check recorded (identity env stays opt-in default-off) + S1 spec
flipped to Accepted + ADR written + README/ARCHITECTURE updated + closeout review closed.
```

## Notes for the orchestrator / 给协调者的话

- **The dominant decision is #2 (wire fidelity), and its guard is subtle.** `SessionObj` is the SDK-faithful wire object; runtime facts go as a **JSON string** under `metadata["ma:runtime"]` (the SDK types metadata as `{[key:string]:string}` — a string value stays conformant; an object value would itself be a nested divergence). The trap: `sdk.e2e.test.ts`/`api-compat.test.ts` do NOT catch a stray top-level key OR an object metadata value (the SDK decoder ignores unknown keys), so the real guard is a **subset** check of top-level keys vs the SDK `.d.ts` (optional-aware, not equality — the SDK has keys ma omits) + a `metadata["ma:runtime"]`-is-a-string assertion. Make sure both exist, not just "the SDK E2E stays green".
- **The A1 init-echo smoke MUST spawn claude directly and read raw stdout** — MA drops the `system/init` line, so routing A1 through ma-api is impossible. And do NOT substitute a `metadata["ma:runtime"]` check for it (that's ma's own encode↔decode). Per the rc-bridge L63 counter-evidence, claude may echo its own UUID — A1 has a defined fallback (argv-presence-only, hand to S2), so the smoke result is *recorded*, not a hard gate.
- **Do NOT cargo-cult ccr-ingress's `spawnArgsFor` as proof of resume.** It proves the flags are *accepted*, nothing about transcript identity. S1 must stay scoped to argv-presence + `system/init` echo, or it inherits S2's unproven premise.
- **worktree mode is deliberately minimal** here (native default + honest error). Resist building a hook contract — its real requirements only appear with S2's reawaken-into-same-worktree design.

- **主导决策是 #2(wire 保真),且其守卫很微妙。** `SessionObj` 是 SDK 忠实 wire 对象;运行时事实以 **JSON 字符串**放 `metadata["ma:runtime"]`(SDK 把 metadata 声明为 `{[key:string]:string}`——字符串值守规,object 值本身是嵌套分歧)。陷阱:`sdk.e2e`/`api-compat` **抓不到**多出的顶层键或 object metadata 值(SDK 解码器忽略未知键),故真守卫是顶层键对 SDK `.d.ts` 的**子集**检查(optional-aware、非相等——SDK 有 ma 不 emit 的键)+ `metadata["ma:runtime"]` 是 string 的断言。确保两者都在,别只靠「SDK E2E 仍绿」。
- **A1 init-echo smoke 必须直接 spawn claude、读裸 stdout**——MA 丢弃 `system/init` 行,经 ma-api 走 A1 不可能。也别用 `metadata["ma:runtime"]` 检查替代(那是自家 encode↔decode)。按 rc-bridge L63 反证,claude 可能回显自生 UUID——A1 有 fallback(降级 argv-presence、交 S2),故 smoke 结果是*记录*、非硬门。
- **别把 ccr-ingress 的 `spawnArgsFor` 当 resume 证据。** 它只证 flag 被*接受*、不证 transcript 身份。S1 须锁在 argv-presence + `system/init` echo,否则继承 S2 未证前提。
- **worktree 模式此处刻意最小**(原生默认 + 诚实报错)。别建 hook 契约——其真实需求只在 S2 唤醒设计时才浮现。
