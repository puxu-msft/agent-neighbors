# Kick-off — S3 native config & MCP passthrough / Kick-off —— S3 原生配置与 MCP 透传

> **What this is / 这是什么.** A kick-off for a NEW session to implement the S3 plan: [`docs/plans/2026-07-06-ma-native-s3-plan.md`](2026-07-06-ma-native-s3-plan.md) (the *how*), implementing spec [`docs/specs/2026-07-05-ma-native-config-mcp-passthrough.md`](../specs/2026-07-05-ma-native-config-mcp-passthrough.md) (the *what & why*). Plan OPEN DECISIONS are resolved — **go straight to Phase 1** (do NOT re-plan). Builds on S1 ([ADR-035](../decisions/2026-07-05-ma-native-s1-session-identity.md)).

> **这是什么.** 新会话执行 S3 计划的 kick-off。计划开放决策已落定——直接进 Phase 1。建立在 S1(ADR-035)之上。

## Current state / 当前状态

S1 shipped a per-session `buildClaudeArgv` + cwd/spawn-mode + opt-in identity env (commits up to the S1 HEAD, all green). S3 extends the SAME builder with the native config surface. What you BUILD ON:

S1 已交付 per-session `buildClaudeArgv` + cwd/spawn-mode + opt-in 身份 env。S3 扩展**同一个** builder 接入原生配置面。你构建其上的:

- [`core/argv.ts`](../../managed-agents-api/core/argv.ts) — `buildClaudeArgv(base, { sessionId, extraArgs? })` (L21). **Edit point:** add an optional `config` param (Phase 1). Keep it PURE.
- [`core/types.ts`](../../managed-agents-api/core/types.ts) — `EnvConfig = { type?; cwd?; spawn_mode? }` (L34); `SessionAgentSnapshot` carries `model/system/tools/skills/mcp_servers`. **Edit point:** extend `EnvConfig` with `permission_mode?/add_dirs?/config_dir?` + a `WorkerConfigMode` type (Phase 3).
- [`cloud-driver/session.ts`](../../managed-agents-api/cloud-driver/session.ts) — the identity-env pattern (L47, gated by `MA_INJECT_REMOTE_IDENTITY`) is the template for threading `CLAUDE_CONFIG_DIR`. `CUSTOM_SERVER = "acp-custom"` (L23) is the HIGH-LEVEL curated MCP face — do NOT touch it (the layering keeps raw mcp_servers on a SEPARATE face).
- [`routes/server.ts`](../../managed-agents-api/routes/server.ts) — the cloud dispatch builds `agentSnapshot` (~L390) with all agent config fields, and calls `buildClaudeArgv` + `new Session`. **Edit point:** assemble the `config` object from the agent snapshot + `EnvConfig` at cloud create (Phases 1-4).
- S1 fixtures to reuse: `test/fixtures/fake-claude-env.mjs` (echoes env), `test/fixtures/fake-claude-argv.mjs` (echoes argv), `test/fixtures/fake-claude-cwd.mjs`. Test files: `test/argv.test.ts` (extend), new `test/mcp-config.test.ts`, new `test/worker-config-mode.test.ts`.

**Greenfield you create:** the `config` param on `buildClaudeArgv`; `core/mcp-config.ts`; the `WorkerConfigMode`; the config-dir threading; a throwaway http-MCP server test helper.

**Load-bearing context — the PARTIAL ADR-022 rewrite + the url-only reality:** ADR-022 (2026-06-30) declined raw `mcpServers` passthrough as a HARD CEILING, across two surfaces (the acp-adapter's ACP `session/new.mcpServers` AND forwarding to the worker's `--mcp-config`). The user REVISED this (2026-07-06): raw passthrough IS offered, but on a MCP server SEPARATE from the curated one. Spec §3.5/§3.6 record it. Crucially: (a) the SDK `mcp_servers` element is **url-only** (`{name,type:'url',url}`) — S3 accepts that url type (http/sse, covering Q5) PLUS an **accepted non-SDK stdio extension** (`{type:'stdio',command}`); (b) `acp-custom` (custom_tools, high-level curated) stays UNCHANGED; agent `mcp_servers` → native `--mcp-config` (low-level raw) is a SEPARATE face where claude is the MCP client and ma-api only writes config (no `@modelcontextprotocol/sdk` dependency); (c) Phase 5 **PARTIALLY** supersedes ADR-022 — ONLY the ma-api agent `mcp_servers` surface; the acp-adapter's `session/new.mcpServers` stays accepted-and-ignored.

**承重上下文 —— ADR-022 的部分重写 + url-only 实况:** ADR-022(2026-06-30)把裸 `mcpServers` 透传定为硬上限,覆盖两条缝(acp-adapter 的 ACP `session/new.mcpServers` 与转发给 worker `--mcp-config`)。用户 2026-07-06 修订:透传要做,但放在与精选面分离的 MCP server 上。spec §3.5/§3.6 记录之。关键:(a) SDK `mcp_servers` 元素是 **url-only**(`{name,type:'url',url}`)——S3 接受该 url 型(http/sse、覆盖 Q5)+ 一个**接受的非-SDK stdio 扩展**;(b) `acp-custom`(custom_tools、高层精选)不变;agent `mcp_servers` → 原生 `--mcp-config`(底层裸)是独立面、claude 当 client、ma-api 只写配置(不引入 sdk);(c) Phase 5 **部分**取代 ADR-022——仅 ma-api agent `mcp_servers` 面;acp-adapter 的 `session/new.mcpServers` 仍 accepted-and-ignored。

## Paste-ready kick-off prompt / 可粘贴的 kick-off 提示词

```text
You are implementing S3 (native config & MCP passthrough) in /home/xp/src/neighbors — a SHARED,
multi-session, Bun-native git repo (other Claude sessions may work here concurrently; honour the
SHARED-REPO git discipline below).

THE GOAL: fully wire Claude Code's native config surface through managed-agents-api's CLOUD backend —
agent model/system/tools/mcp_servers + env.config permission_mode/add_dirs/config_dir — with a
PERMISSIVE default (worker inherits the server's ~/.claude, as today) and an opt-in MA_WORKER_CONFIG_MODE
restriction. Extend S1's per-session buildClaudeArgv; never a subset. Additive: with no config beyond the
required model and mode=inherit(default), the cloud spawn is byte-equivalent to S1 HEAD EXCEPT the
always-emitted --model (model is a required agent field). SKILLS ARE DEFERRED from S3.

CWD CONVENTION: run bun and git from `claude-remote-3rd/managed-agents-api/`; READ paths prefixed
`managed-agents-api/…` are from the repo ROOT, bare `core/…`/`test/…` resolve from INSIDE
managed-agents-api/. Run `bun test` from managed-agents-api/.

READ, IN ORDER, BEFORE TOUCHING CODE:
  1. docs/specs/2026-07-05-ma-native-config-mcp-passthrough.md — what & why. ESP §3 (lever table),
     §3.5 (MCP layering rewriting ADR-022), §3.6 (SOURCE-SHAPE REALITIES — mcp_servers is url-only in the
     SDK + a non-SDK stdio extension; tools is a config-object union; skills deferred; --model always
     emitted), §4 (MA_WORKER_CONFIG_MODE), §5 (A4/A4t/A4x/A5/A4c/A4h).
  2. docs/plans/2026-07-06-ma-native-s3-plan.md — the plan of record. §1 OPEN DECISIONS are RESOLVED (do
     not relitigate): #1 config param extends buildClaudeArgv (skills NOT wired); #2 mcp_servers = SDK url
     + non-SDK stdio extension → native --mcp-config, a SEPARATE low-level face (acp-custom unchanged),
     PARTIAL ADR-022 supersede; #2b tools-union → --allowedTools must keep mcp__acp-custom__* (A4c); #3
     MA_WORKER_CONFIG_MODE=inherit(default)|isolated|allowlist, --strict-mcp-config ONLY in allowlist; #4
     CLAUDE_CONFIG_DIR from env.config.config_dir, MUST be persistent (never os.tmpdir for a resumable
     session — gates S2 reawaken).
  3. docs/decisions/2026-07-05-ma-native-s1-session-identity.md (ADR-035, the S1 foundation you extend)
     and docs/decisions/2026-06-30-form-c-mcp-scope.md (ADR-021/022 — you PARTIALLY supersede ADR-022 in
     Phase 5; ADR-021 stays; read it fully to scope the supersede correctly).
  4. REUSE-UNCHANGED (read, edit only at the named points): core/argv.ts (buildClaudeArgv L21),
     core/types.ts (EnvConfig L34, SessionAgentSnapshot), cloud-driver/session.ts (identity-env pattern
     ~L47; acp-custom CUSTOM_SERVER L23 — DO NOT TOUCH, it's the separate high-level face; env assignment
     ~L50), routes/server.ts (agentSnapshot build ~L390, cloud dispatch, custom_tools at b.custom_tools ~L495).
  5. test fixtures to reuse: test/fixtures/fake-claude-env.mjs, fake-claude-argv.mjs, fake-claude-cwd.mjs;
     test/custom-tool.e2e.test.ts (the A4c path — note it uses NO agent tools, so it can't catch the
     --allowedTools-strips-custom-tools regression; a NEW tools+custom_tools test is required).

LOCKED DECISIONS (from the plan; do not relitigate):
  - buildClaudeArgv stays PURE. config is a RESOLVED value object (flags already decided); the builder just
    maps config→argv, NO I/O. The one impure bit (writing an mcp-config temp file) lives in core/mcp-config.ts;
    the builder receives a PRE-RESOLVED path.
  - mcp_servers SOURCE shape: SDK url-only ({name,type:'url',url}) PLUS an accepted non-SDK stdio extension
    ({name,type:'stdio',command,args?}). Both → native --mcp-config. WIRE-HONESTY (N3): a stdio element rides
    INSIDE the SDK-typed agent.mcp_servers array, so it surfaces in the agent + SessionObj.agent.mcp_servers
    responses — a response-wire deviation (NOT "strictly SDK-faithful", unlike S1's off-wire claude_session_id).
    The ADR records it as an accepted deviation. The $0 mcp-config test asserts SOURCE-side invariants ONLY
    (servers appear, names preserved, empty→no flag); the --mcp-config TARGET schema (inline JSON vs file path;
    exact url/stdio form) has NO in-repo oracle → PROVISIONAL until the Phase-2 gated probe. Do NOT assert a
    guessed target as oracle-verified.
  - Two MCP surfaces stay STRUCTURALLY SEPARATE (§3.5): acp-custom (custom_tools, high-level curated)
    UNCHANGED; agent mcp_servers → native --mcp-config (low-level raw) SEPARATE. claude is the MCP client;
    ma-api ONLY writes the config file. Do NOT add @modelcontextprotocol/sdk. Do NOT bridge raw into acp-custom.
  - tools is a union of config objects, each with TWO orthogonal axes (SDK-verified): enabled:boolean
    (availability) and permission_policy: AlwaysAllow|AlwaysAsk (gate — NO deny). Map them to DIFFERENT
    surfaces: enabled:false → --disallowedTools (any mode); permission_policy → the GATE axis
    (can_use_tool wire / --permission-mode), NOT the tools flags (pushing always-ask into --disallowedTools
    would wrongly block it — N2). --allowedTools (restrictive allowlist) is emitted ONLY in allowlist mode,
    NEVER in inherit/isolated — so the permissive default strips nothing and A5 + custom_tools hold by
    construction (N1). In allowlist mode, an emitted --allowedTools MUST include mcp__acp-custom__* when
    custom_tools present (H1). --allowedTools restrict-vs-auto-approve semantics are UNVERIFIED → Phase-4 gate.
  - MA_WORKER_CONFIG_MODE default=inherit (permissive). --strict-mcp-config AND --allowedTools ONLY in
    allowlist; assert BOTH ABSENT in inherit/isolated.
  - CLAUDE_CONFIG_DIR must be PERSISTENT (env.config.config_dir; or a stable per-session dir under the store
    dataDir for isolated-without-config_dir) — NEVER os.tmpdir() for a resumable session. Settles S2's contract.
  - --model is ALWAYS emitted (required agent field) — the byte-equivalence invariant is "except --model".
    SKILLS are DEFERRED (not wired, not in any A4 gate). system→--append-system-prompt vs --system-prompt is
    UNVERIFIED — pin replace-vs-append in the Phase-4 gate before trusting the flag choice.
  - Model channel stays the operator's own (--model only selects among it; no inference forging).

UNVERIFIED-IN-REPO — pin against real claude in the gates (do NOT guess):
  - Phase 2: does --mcp-config take INLINE JSON or a FILE PATH? the exact url/stdio target schema? A gated
    CCM_LIVE probe stands up a throwaway url(http) MCP server, declares it, runs a real turn, asserts the
    worker CALLS the tool (A4h) — oracle = tool FIRING. Correct core/mcp-config.ts to match real claude.
  - Phase 4: does the agent `system` map to --append-system-prompt (append) or --system-prompt (replace)?
    Pin by observing whether the model reflects it as append vs full-prompt; record the choice.

TASK — implement in phases (each phase: its $0 test slice green + a pathspec commit):
  Phase 1  buildClaudeArgv gains a pure `config` param (model[always]/system[flag-per-gate]/disallowedTools
           [from enabled:false]/allowedTools[only when config sets it = allowlist, +acp-custom names]/
           permission_mode/add_dirs + a pre-resolved mcp-config path). Property tests in test/argv.test.ts.
           Skills NOT here.                                                                      [$0]
  Phase 2  core/mcp-config.ts: agent mcp_servers (url + stdio extension) → --mcp-config + temp-file write +
           cleanup-on-terminate. $0 SOURCE-side property tests (SDK .d.ts oracle for url; target provisional)
           + a NEW $0 tools+custom_tools A4c/N1 guard (inherit→no --allowedTools; enabled:false→--disallowedTools;
           allowlist→--allowedTools incl. mcp__acp-custom__*) + a GATED CCM_LIVE url-MCP probe pinning the real
           --mcp-config target contract and proving the tool fires (A4h).                        [$0 + gated]
  Phase 3  EnvConfig gains permission_mode/add_dirs/config_dir; WorkerConfigMode resolution; CLAUDE_CONFIG_DIR
           threaded into spawn env; three modes applied; --strict-mcp-config AND --allowedTools only in
           allowlist (assert BOTH absent in inherit/isolated); config_dir persistence enforced (per-env;
           isolated-without-config_dir → stable per-session dir under store dataDir, never os.tmpdir).  [$0]
  Phase 4  A5 POSITIVE inheritance probe (operator-config-dir marker visible in a default worker) +
           permission_mode/add_dirs end-to-end; GATED CCM_LIVE agent-config smoke (A4 model/system[pin
           replace-vs-append]/url-mcp/stdio-mcp honored; A4t pin --allowedTools restrict-vs-auto-approve
           semantics; allowlist restricts, enabled:false not callable, custom_tools still fire, inherit=all
           callable). Skills NOT in this gate.                                                    [$0 + gated]
  Phase 5  New ADR-036 (verify it's free — S1 took 035) recording "honor agent config + permissive default +
           opt-in MA_WORKER_CONFIG_MODE + url/stdio mcp_servers passthrough" AND PARTIALLY superseding ADR-022
           (ONLY the ma-api agent mcp_servers surface; acp-adapter session/new.mcpServers stays accepted-and-
           ignored). Per-ADR annotation in docs/decisions/2026-06-30-form-c-mcp-scope.md (strike only the
           misleading "deliberate scope ceiling, not a deferral" sentence, keep body + ADR-021 Accepted; do
           NOT whole-file banner; do NOT delete). Register in docs/decisions/README.md. Update
           managed-agents-api/README.md (agent-config-honored note + two MCP layers + MA_WORKER_CONFIG_MODE
           env row + env.config.{permission_mode,add_dirs,config_dir} + the non-SDK stdio mcp_servers
           extension). Flip S3 spec Status Draft→Accepted.

NON-REGRESSION (must stay green every phase): full `bun test` from managed-agents-api/; ESPECIALLY
test/sdk.e2e.test.ts, test/api-compat.test.ts, test/custom-tool.e2e.test.ts (the acp-custom path — A4c),
and the S1 test/session-identity.test.ts. Config passthrough must not perturb the wire or acp-custom.

SHARED-REPO GIT DISCIPLINE (parallel sessions edit this repo):
  - Stage EXACT pathspec only: `git add -- <paths>` / `git commit -m <msg> -- <paths>`. NEVER git add
    -A/-am/reset --hard/clean -f/bare git stash -u.
  - Before each commit: `git diff --cached --name-status` — staged set must be ONLY your files.
  - Put `-m <msg>` BEFORE the `-- <paths>` separator (a message after `--` is read as a pathspec → silent
    no-op). Verify EVERY git write with `git log -1 --format=%h%x20%s`.
  - Conventional commits; commit each green phase. BILINGUAL DOCS: English paragraph first, then a CN mirror.

VERIFY (per phase + end): $0 slice green + full suite green; the gated CCM_LIVE probes (Phase 2 http-MCP,
Phase 4 agent-config) run separately (controller decides the billed run) but must PARSE+SKIP by default.
Oracle = the tool FIRING / the model HONORING config, never ma-api echoing config. Adversarial review at
each phase boundary + a merged-state closeout; two-sided closure (same reviewer confirms AGREED-RESOLVED).

DONE = all 5 phases committed + full suite green (custom_tools/acp-custom + sdk.e2e + api-compat green) +
the gated probes' findings recorded (real --mcp-config target contract pinned; A4/A4t/A4h honored;
system replace-vs-append pinned) + new ADR-036 written + ADR-022 PARTIALLY superseded (ma-api surface only;
acp-adapter surface untouched) with per-ADR annotation + README updated + S3 spec flipped Accepted +
closeout closed. Skills are explicitly DEFERRED (not a DONE item).
```

## Notes for the orchestrator / 给协调者的话

- **Two scope-accuracy corrections came from the plan review — hold them:** (1) the SDK `mcp_servers` is **url-only** — S3 adds a non-SDK stdio extension deliberately (like S1's `claude_session_id`), so don't let a "stdio is native" framing creep back; (2) `skills` is **deferred** (SDK `CustomSkill` needs config-dir materialization) — don't let a gate claim it honored.
- **The dominant risk is the unverified `--mcp-config` TARGET contract** (inline JSON vs file path; url/stdio schema). Phase 2's `$0` test asserts SOURCE-side only; the gated probe pins the target against real claude. This is the one place to insist the billed probe runs before trusting the bridge.
- **The A4c regression is subtle:** emitting `--allowedTools` from agent `tools` silently blocks `custom_tools` unless `mcp__acp-custom__*` rides along. The existing `custom-tool.e2e` (no `tools`) can't catch it — the NEW `tools`+`custom_tools` test is the real guard.
- **The ADR-022 supersede is PARTIAL** — only ma-api's agent `mcp_servers`; the acp-adapter's `session/new.mcpServers` stays accepted-and-ignored. A wholesale banner would misinform. Per-ADR annotation in the shared file, ADR-021 stays Accepted.
- **config_dir persistence quietly gates S2** — isolated mode must not default to a temp dir.

- **plan 复审带来两处 scope 修正,务必保持:**(1)SDK `mcp_servers` 是 **url-only**——S3 刻意加非-SDK stdio 扩展(像 S1 的 `claude_session_id`),别让「stdio 是原生」的说法回潮;(2)`skills` **推迟**(SDK `CustomSkill` 需 config-dir 物化)——别让 gate 声称它已兑现。
- **最大风险是未验证的 `--mcp-config` 目标契约**(inline JSON vs 文件路径;url/stdio schema)。Phase 2 `$0` 只测源侧;gated 探针对真 claude 钉定目标。这是最该坚持跑 billed 探针之处。
- **A4c 回归很隐蔽:** 从 agent `tools` 发 `--allowedTools` 会静默挡掉 `custom_tools`,除非 `mcp__acp-custom__*` 随行。既有 `custom-tool.e2e`(无 `tools`)抓不到——新的 `tools`+`custom_tools` 测试才是真守卫。
- **ADR-022 取代是部分的** —— 只 ma-api 的 agent `mcp_servers`;acp-adapter 的 `session/new.mcpServers` 仍 accepted-and-ignored。整文件 banner 会误导。共享文件里逐-ADR 注解,ADR-021 保持 Accepted。
- **config_dir 持久化悄悄 gate S2** —— isolated 模式不能默认临时目录。
