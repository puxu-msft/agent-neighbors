# Kick-off — governance pipeline + telemetry (v2 Stage 4, slice 1): plan + implement

> **Purpose / 用途:** paste the fenced block below into a FRESH, context-free Claude Code session to take the **design-of-record** ([`governance-pipeline-telemetry-design.md`](governance-pipeline-telemetry-design.md), consensus at commit `fe2201d`, 2 adversarial-review rounds) into an implementation plan and then implement it. The design is DONE + reviewed; this session does `writing-plans` → TDD implementation.
>
> 用途:把下面 fenced 块粘进一个**全新、无上下文**的会话,把已定稿 + 已复审的设计推进为实施计划并实现。设计已完成;本会话做 `writing-plans` → TDD 实现。

## Current state / 当前状态

The governance track's FIRST slice is **designed + adversarially reviewed to consensus** (spec `fe2201d`; review record in the spec's §10/§11). Server mode (the prerequisite operator surface) has shipped. **Nothing is implemented yet** — this session plans + builds it.

治理轨第一个切片**设计完成 + 对抗复审至共识**(spec `fe2201d`);server 模式已交付。**尚未实现**——本会话计划 + 构建。

---

## Paste-ready kick-off prompt / 可粘贴的 kick-off 提示词

```text
You are implementing the FIRST slice of the v2 governance track in the `claude-acp`
subproject at /home/xp/src/neighbors/claude-remote-3rd/acp-adapter — a SHARED,
multi-session, Bun-native git repo (other Claude sessions work here concurrently;
honour the SHARED-REPO git discipline below). The feature: a general middleware
pipeline + a telemetry stage + an OTEL/HTTP sink.

CWD: run all bun/git/tsc from claude-remote-3rd/acp-adapter/. Paths below are relative
to that dir unless prefixed.

READ FIRST, IN ORDER:
  1. docs/governance-pipeline-telemetry-design.md — THE DESIGN-OF-RECORD (consensus at
     fe2201d, 2 adversarial rounds; §10/§11 = the review records). This is your spec —
     follow it. Pay special attention to the round-2 gating fixes (they are subtle):
     - The delivery channel is a TurnOutcome, NOT the ACP PromptResponse. "Extend
       TurnSettle" alone is INSUFFICIENT for the LONG-LIVED (primary) backend: the
       consumer discards cost/model at the PromptResponse boundary (consumer.ts:417-420)
       and every settleActive/boundarySettle site (consumer.ts:251-255,303,349,384)
       drops the rest. You MUST widen SessionRuntime.submit to deliver a TurnOutcome
       (or a parallel outcome channel) and thread cost/model/numTurns through every
       settle site. (§4)
     - Seam B (session-manager lifecycle-emit) is a try/finally: onTurnStart before,
       onTurnSettle in the FINALLY so error turns (which THROW past a post-return emit)
       still fire, with a SYNTHESIZED error TurnOutcome. Cancelled/error turns carry no
       usage → TurnRecord.usage is OPTIONAL. (§2/§4)
     - numTurns rides the settle channel (NOT a frame; add num_turns to SdkResultMessage
       + read it in handleResult). ttft/tools are egress-frame-derivable. (§4)
     - The 5 strict `expect(run.settle).toEqual({stopReason,usage})` assertions in
       reducer.test.ts (lines ~26,43,93,183,287) MUST be updated when TurnSettle grows
       fields — do NOT claim "stays green". Frame goldens/neutral-compat/gap-8 DO stay
       verbatim (usageFrames untouched). (§7)
     - All pipeline hooks are ASYNC (Promise) + a per-stage timeout. (§3)
     - Egress vs persist split: onFrame transforms the CLIENT frame; persisters
       (telemetry now, audit later) consume on a separate persist bus. (§2)
     - Sink: use the OTEL JS SDK OTLP/HTTP exporter (do NOT hand-roll the wire); metrics
       for counters (spec §7 names: claude_code.token.usage/cost.usage/active_time) + an
       OTLP log for the per-turn event; HTTP sink = NDJSON, HTTPS-required. fail-open +
       bounded ring buffer + drop-oldest-counted. flush() wired into shutdown via a flush
       handle returned up to runServer/stdio (createAcpServer/runServer must expose it). (§5)
     - Content-free is structural: closed TurnRecord type + a NEGATIVE test (adding a
       content field fails) + a KEY-WHITELIST serializer at the sink boundary. (§9)
     - Config operator-locked, env-only (CLAUDE_ACP_TELEMETRY[_*]); fail-closed at
       startup if enabled with no/invalid endpoint (serverConfigError-style). (§6)
  2. The code you will change / wrap: src/turn.ts (TurnConnection + TurnSettle + driveTurn),
     src/consumer.ts (SessionRuntime.submit + every settleActive/boundarySettle),
     src/session.ts (prompt = Seam B; ServerHooks-style optional pipeline injection),
     src/reducer/{reduce.ts (handleResult — bundle cost/model/numTurns into the settle;
     FRAME OUTPUT VERBATIM), types.ts (TurnSettle + SdkResultMessage.num_turns),
     usage.ts}, src/agent.ts + src/serve.ts + src/frontend/server.ts (install Seam A +
     the flush handle), src/config.ts (telemetry config + validator).
  3. The shipped server-mode code for the injection pattern to mirror: ServerHooks
     (session.ts:126-136), the ServerRegistry injection (optional, default-absent), and
     config.ts's serverConfigError validator + the frontend/server.ts shutdown handler.

TASK:
  - FIRST run superpowers:writing-plans to turn the design into a phased TDD
    implementation plan (save to docs/plan/ per the repo convention; a paste-ready
    kickoff beside it). Phase the plan so each phase is suite-green: e.g. (P1) the
    TurnOutcome delivery-channel refactor + settle extension (reduce.ts frames verbatim;
    update the 5 settle tests) — a pure, behaviour-preserving refactor provable by the
    existing tests; (P2) the pipeline interface + Seam A/B wiring + zero-cost-when-absent
    (no stages yet); (P3) the telemetry stage + TurnRecord + content-free serializer;
    (P4) the OTEL + HTTP sinks + config + validator + flush-on-shutdown + the fake-collector
    integration tests. Adjust phasing as the plan review sees fit.
  - Then implement phase by phase, TDD, each phase suite-green + independent adversarial
    subagent review to consensus (double-sided closure) BEFORE the pathspec commit.

HARD RULES:
  - SHARED-REPO GIT: stage ONLY your own claude-remote-3rd/acp-adapter/ paths with an
    explicit pathspec (git add -- <paths>); NEVER git add -A/./-am; verify git diff
    --cached --name-status is your files only before each commit; conventional commits
    via git commit -F <file>.
  - reduce.ts FRAME OUTPUT is verbatim (golden/neutral-compat/gap-8 stay green); only the
    settle struct + SdkResultMessage type grow.
  - The pipeline injection is optional/default-absent → the stdio agent + existing tests
    show ZERO behaviour change when no telemetry is configured (prove it).
  - battle-tested-over-hand-rolled: use the OTEL SDK exporter + a maintained OTLP path;
    don't hand-roll the wire. Pin the latest stable dep versions.
  - PER-PHASE adversarial review (correctness + the round-2 subtleties + non-vacuous
    tests via mutation probes) to consensus before each commit. bun test + bun run
    typecheck + bun run lint green; >=80% per-file coverage.

EXIT CRITERIA: telemetry records reach a fake OTEL/HTTP collector for every turn
(normal/cancelled/error, no content ever), fail-open (dead collector never blocks a
turn), flush-on-shutdown, operator-locked + fail-closed config; the stdio agent and all
existing suites unchanged when telemetry is off; living docs (the plan's File-by-file
as-built, README/spec status, the design's §-as-built) updated at close.
```

## Notes for the orchestrator / 给协调者的话

The design already absorbed TWO adversarial rounds; the subtle traps (long-lived delivery gap, error-turn emit, settle-test blast radius, numTurns sourcing) are called out in the spec so the plan doesn't re-discover them. Let each phase finish (review + commit) before the next. If a phase's review surfaces a DESIGN problem (not a bug), pause + update the design-of-record + discuss — don't push through.

设计已过两轮对抗复审;隐蔽坑(长命交付缺口、错误轮发射、settle 测试波及面、numTurns 来源)已在 spec 点明,计划不必重新发现。每 phase 完成(复审 + 提交)再下一个;若复审暴露设计问题(非 bug),暂停、更新设计依据并讨论。
