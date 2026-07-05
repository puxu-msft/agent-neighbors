# Spec S1 — Session identity & native argv parameterization
# 规格 S1 —— 会话身份与原生 argv 参数化

**Status:** Accepted (implemented; ADR-035) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** none (foundation) · **Blocks:** S2, S3, S4 · **Decision:** [ADR-035](../decisions/2026-07-05-ma-native-s1-session-identity.md) · **Convention:** bilingual, English first.

**Implemented** in commits `2e3d6dd..9c59722` ([ADR-035](../decisions/2026-07-05-ma-native-s1-session-identity.md)); billed smoke vs real claude 2.1.191: **A1 = echoes-minted** (`system/init.session_id === minted` — the reported id; the resumable transcript key is still S2's §0 gate), **A1i = benign** (identity env injected, turn completed).

## 1. Goal / 目标

**One line.** Replace ma-api cloud's single global minimal `DEFAULT_ARGV` with a **per-session argv builder** that fully wires Claude Code's native session-identity and spawn surface: caller-minted `--session-id`, per-session `cwd`, and the native spawn-mode model (`same-dir` / `worktree`).

**一句话。** 把 ma-api cloud 那个全局单份的最小 `DEFAULT_ARGV` 换成 **per-session argv builder**,充分接入 Claude Code 原生的会话身份与 spawn 面:调用者铸造的 `--session-id`、per-session `cwd`、以及原生 spawn-mode 模型(`same-dir` / `worktree`)。

This is the foundation module: S2/S3 extend the same builder, S4's `spawn_peer` relies on cwd/spawn-mode being settable.

这是地基模块:S2/S3 扩展同一个 builder,S4 的 `spawn_peer` 依赖 cwd/spawn-mode 可设。

## 2. Current state (traced) / 现状(已溯源)

- `DEFAULT_ARGV` is a frozen 9-element array ([`core/argv.ts:4`](../../managed-agents-api/core/argv.ts#L4)): `claude --print --verbose --output-format stream-json --input-format stream-json --permission-prompt-tool stdio`. **No `--session-id`.**
- It is parsed once at boot from `CCM_CLAUDE_ARGV` into a single `claudeArgv` ([`main.ts:28`](../../managed-agents-api/main.ts#L28)) and threaded verbatim into every `new Session({ argv: opts.claudeArgv, … })` ([`routes/server.ts:469`](../../managed-agents-api/routes/server.ts#L469)).
- `Session.start()` does `Bun.spawn(this.opts.argv, { stdin, stdout, stderr, env: {...process.env} })` — **no `cwd` key** ([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42)).
- **Native flag *acceptance* is proven in-repo; identity *semantics* are NOT.** ccr-ingress's [`spawnArgsFor`](../../ccr-ingress/src/spawn.mjs#L21) already emits `--session-id sessionId … --replay-user-messages`, and [`spawnWorker({…, cwd})`](../../ccr-ingress/src/spawn.mjs#L80) already accepts a `cwd` — but this only proves the binary **accepts the flag without error**, not that `--session-id` becomes the transcript key. **Counter-evidence (load-bearing):** the real 2.1.191 E2E in [`rc-bridge/README.md`](../../rc-bridge/README.md#L63) records that the worker's transcript is *"keyed by the worker's own UUID (not the bridge `--session-id`)"*. So a passed `--session-id` may **not** set the resumable transcript identity. This directly threatens A1 (`system/init.session_id === minted`) and is the foundation S2 reawaken stands on — see **§7 blocking pre-verification**.
- The native spawn-mode set `MMf = ["session","same-dir","worktree"]` with precedence `resume → --spawn → config → same-dir` is documented in [report 01 §Spawn modes](../../rc-bridge/reports/01-architecture.md#L54) (spawn-mode *existence* is documented; per-session wiring is what S1 adds).

## 3. What "full native" means here / 这里「充分原生」指什么

Not a subset. S1 wires **all three** native identity/placement levers:

不是子集。S1 接入**全部三个**原生身份/落位杠杆:

1. **Caller-minted session id** — the caller MAY supply the claude `--session-id` (a UUID). If supplied, the worker spawns with it and the id is deterministic/known before the first turn. If omitted, ma-api mints one (never left implicit). The MA session id and the claude `--session-id` are correlated and both persisted.
2. **Per-session cwd** — settable via `environment.config.cwd` (and/or session body). Defaults to the server cwd (current behavior) when unset — permissive, non-breaking.
3. **Native spawn-mode** — `environment.config.spawn_mode ∈ {same-dir, worktree}`. `same-dir` (default) = current behavior. `worktree` = the worker runs in its own git worktree of the target repo (native concept; requires a repo or a WorktreeCreate hook, else the native binary `process.exit(1)` — surface that as an honest session error, not a hang).

Also inject the native worker-side identity env the real cloud spawner sets ([report 05](../../rc-bridge/reports/05-redirect-feasibility.md#L107)): `CLAUDE_CODE_REMOTE_SESSION_ID`, `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE`, `CLAUDE_CODE_REMOTE` — so the worker natively knows its own remote session id (S5 builds on this).

同时注入真 cloud spawner 会设的原生 worker 侧身份 env([report 05](../../rc-bridge/reports/05-redirect-feasibility.md#L107)):`CLAUDE_CODE_REMOTE_SESSION_ID`、`CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE`、`CLAUDE_CODE_REMOTE`——让 worker 原生知道自己的远程 session id(S5 据此扩展)。

## 4. Shape of the change / 改动形态

- Introduce `buildClaudeArgv(base, perSession)` in `core/argv.ts` (or a new `core/spawn-opts.ts`): takes the operator base (`CCM_CLAUDE_ARGV`) and per-session fields `{ sessionId, cwd?, spawnMode?, extraArgs? }`, returns the composed argv with `--session-id` (and, where relevant, `--replay-user-messages` for resume-friendliness — coordinate with S2).
- Extend `SessionOpts` ([`cloud-driver/session.ts:7`](../../managed-agents-api/cloud-driver/session.ts#L7)) with `cwd?: string` and thread it into the `Bun.spawn(argv, { cwd, … })` call.
- At session create ([`routes/server.ts:469`](../../managed-agents-api/routes/server.ts#L469)), read `env.config.{cwd,spawn_mode}` + the caller/minted session id and pass them into the builder + `SessionOpts`.
- Persist the claude `--session-id` alongside the MA session (needed by S2 reawaken).

- Persist, alongside the MA session, the claude `--session-id` **and** the resolved `cwd` + `spawn_mode` (needed by S2 reawaken to re-spawn in the same place). This implies a `SessionObj` schema addition (today's [`SessionObj`](../../managed-agents-api/routes/server.ts#L382) carries no claude-session-id / cwd fields) — call it out at plan time as a store migration.

Keep the pure, side-effect-free, testable style of `core/argv.ts` (its comment already notes "kept side-effect-free so tests can import it"). Note: `DEFAULT_ARGV` is a `const` binding, **not** `Object.freeze`d — "frozen" earlier meant "compile-time constant, one shared array", not runtime-immutable.

保持 `core/argv.ts` 纯、无副作用、可测的风格(其注释已声明「side-effect-free so tests can import it」)。注:`DEFAULT_ARGV` 是 `const` 绑定、**非** `Object.freeze`,前文「frozen」指「编译期常量、共享单数组」,非运行时不可变。

## 5. Acceptance criteria / 验收标准

- **A1.** Caller supplies a session id → worker argv contains `--session-id <that id>`; the id surfaces in the session's `system/init` stream-json line. **Caveat (see §2 counter-evidence):** whether the passed id also becomes the *resumable transcript key* is NOT assumed — that is the S2 blocking pre-verification. A1 as written asserts only argv-presence + `system/init` echo; the transcript-identity claim lives in S2's gated verification. (maps S0 A1)
- **A2.** `environment.config.cwd` set → `Bun.spawn` receives that `cwd`; unset → server cwd (non-breaking). `spawn_mode: worktree` → worker lands in its own git worktree; missing repo → honest `session.error`, not a hang. (maps S0 A2)
- **A1e.** Session id omitted by caller → ma-api mints a UUID, spawns with it, persists it — never implicit/opaque.
- **A1i.** `CLAUDE_CODE_REMOTE_SESSION_ID` (+ the two sibling env vars) present in the worker env. **Effect, not just presence:** [report 05](../../rc-bridge/reports/05-redirect-feasibility.md#L107) proves these are live worker-side signals but does NOT characterize their behavioral effect; report 05 (L28 region) shows related signals drive remote-session attribution (`WHt()==="remote"`). Plan must verify injecting `CLAUDE_CODE_REMOTE` does not adversely change worker self-attribution/gating — an effect-check against real claude, not a presence-check. If it has adverse side effects, injecting the id via `--append-system-prompt` (S5) may be preferable to the env var.
- **Regression.** With no per-session fields set, spawn **env and cwd** are byte-equivalent to today's behavior (permissive, non-breaking default). Note: the **argv** always gains a minted `--session-id <uuid>` even when the caller supplies nothing (A1e) — this is the intended core change, proven honored by real claude 2.1.191 (A1); byte-equivalence therefore scopes to env+cwd, not argv.

## 6. Test strategy / 测试策略

Per [[intercom-test-discipline]]: test **behavior**, not a byte-pinned argv template. Unit-test `buildClaudeArgv` for **properties** (contains `--session-id X`, cwd honored, mode mapping) against an independent expectation, not by freezing the whole array. Prove native acceptance against **real `claude`** in a `CCM_LIVE`-gated smoke: mint an id, spawn, assert `system/init.session_id === minted`. Do not assert wire correctness only by ma-api's own encode↔decode.

按 [[intercom-test-discipline]]:测**行为**不 byte-pin argv 模板。`buildClaudeArgv` 单测按**属性**(含 `--session-id X`、cwd 生效、mode 映射)对独立预期断言,不冻结整个数组。原生接受性用 `CCM_LIVE` 门控的真 `claude` smoke 验证:铸 id、spawn、断言 `system/init.session_id === 铸的 id`。别只用自家 encode↔decode 证 wire 正确。

## 7. Open questions (for plan) / 待定(留给 plan)

- Session id source of truth: caller-supplied vs MA-minted — precedence + collision handling (reject duplicate live id?).
- `cwd` / `spawn_mode` home: `environment.config` (per-env, reused across sessions) vs session body (per-session). Leaning `environment.config` (matches the existing `config.type` dispatch at [`routes/server.ts:431`](../../managed-agents-api/routes/server.ts#L431)).
- Does `worktree` mode need a WorktreeCreate hook contract, or rely on the native default?
- **Ownership of the reawaken argv combo (resolves H2 with S2):** the `--session-id` flag is S1's; the `--resume` flag is S2's; the *combination* used on reawaken (`--session-id <same>` vs `--resume <id>` vs both — they may be mutually exclusive in the CLI) is owned by **S2**, which pins it against real claude in its blocking pre-verification. S1 only guarantees a stable persisted id for S2 to resume from.

## 8. Living-doc touch on completion / 完成时活文档回写

Update [`managed-agents-api/README.md`](../../managed-agents-api/README.md) execution-backends section + [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) to document per-session argv/cwd/spawn-mode. New ADR records the "per-session builder replaces global constant" decision.
