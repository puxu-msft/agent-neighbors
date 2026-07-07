# Plan — codex-subagent §5:身份感知直驱 + 委派面(分阶段)

- 状态:**Phase 0 + Phase 1 均已实现 + 各过独立对抗代码复审(2026-07-07)。§5 完整交付。** commit `c7399e4`/`49a4b05`/`cd5a16d`/`d8f083a`(Phase 0)、`7a0970d`(resume)/`de2315c`(delegate)/`34c7e47`(driver+docs)/`dd0f978`(delegate 复审修:清幽灵 gate + 不吞 ERROR)。剩余为低优先 follow-up(driver tool-scope 收窄、resume billed probe、durable label→thread registry),见 ROADMAP。日期:2026-07-07。规格:[docs/spec/2026-07-07-codex-driver-face.md](../spec/2026-07-07-codex-driver-face.md)。
- 落点纪律:行为变更改 `claude-remote-3rd/codex-broker/src`,再 `cd plugins/codex-subagent && bun scripts/sync-core.mjs`,`bun test-selfcheck.mjs` 的 drift-guard 断言 vendored≡source。**绝不直接改 vendored 拷贝。** 多会话共享树:一律 `git add -- <paths>` 精确 pathspec、提交前 `git diff --cached --name-status` 验暂存集。
- wire 正确性判据用**独立 oracle**(FakeCodexClient 录到的 `sent`),不 byte-pin 模板;见 skill `intercom-test-discipline`。

## Phase 0 复审结论 + follow-ups(2026-07-07)

Phase 0 全量对抗代码复审通过:wire 字段名/枚举与 generated 类型逐字节一致、merged 校验不可被 thread_options 绕过、watchdog 五档无漏接、idle-GC 迭代安全无双 stop、teardown 清理链完整、两套件全绿、vendored 零行为漂移。三条**可延 follow-up**(不阻塞 Phase 0,记此):
- **[Phase 1 硬要求] `waitForIdle` 默认 `timeoutMs=0`=无界等**:app-server 死时 manager 只置 `connectionDead`、不经 session 传播,`timeoutMs:0` 的阻塞 waiter 会挂到下次 codex_start/teardown。现零消费者(inert),但 **codex_delegate(S1-1)必须显式传有限 `timeoutMs`**(见 S1-1)。
- **passthrough `sandbox`/`approvalPolicy` 本地枚举校验**:`thread_options` 里塞非法 `sandbox:"bogus"` 不过本地校验、裸发上 wire 靠 app-server 兜底(非 fail-loud-local)。可在 `validateThreadOptions` 加枚举校验。低危可延。
- **user-input gate `decline` 语义**:`buildGateResult` 的 USER_INPUT 分支忽略 decision,decline 仍提交空答案而非跳过。边缘低危可延。

---

## Phase 0 — codex_start 能力面(core,drift-guarded,惠及直驱)

目标:修 sandbox correctness bug + 把 codex worker 的身份/能力面透传出来 + 加 `codex_list` 与 idle-GC。全部落 `codex-broker/src`,惠及直驱面,且是 Phase 1 硬依赖。

### 步骤

**S0-1 修 sandbox no-op(普通 correctness 项,非紧急)** — `src/mcp/manager.mjs` `buildThreadOptions`:`o.sandboxPolicy = sandbox` → `o.sandbox = sandbox`。`src/mcp/tools.mjs` codex_start 的 `sandbox` 参数从 `OBJ(...)` 改字符串枚举 `STR("thread sandbox mode", {enumValues:["read-only","workspace-write","danger-full-access"]})`。同步改 `test-selfcheck.mjs` boot smoke 里 `startShape.safeParse({ sandbox: { type: "workspaceWrite" } })` 这条(object→枚举串)。**注**:用户当前不因 sandbox 苦恼,此项**不作安全紧急/独立首 commit**,只是顺手改对 no-op;真正沙箱诉求(容器化)见 spec §5 未来项、现在不做。
- **测试(独立 oracle)**:`scenarios/mcp-tools-contract.mjs` 加——`mgr.start({sandbox:"read-only"})` 后断言 `lastSent(client, METHOD.THREAD_START).params.sandbox === "read-only"` 且**无** `sandboxPolicy` 键(现状会失败,证明 bug)。

**S0-2 identity 一等参数** — `src/mcp/tools.mjs` codex_start 增参数:`base_instructions`/`developer_instructions`(STR)、`personality`(STR enum none/friendly/pragmatic)、`permissions`(STR)、`model_provider`(STR)、`service_tier`(STR)、`config`(OBJ)。`buildThreadOptions` 映射 snake_case→camelCase wire(`base_instructions→baseInstructions`/`developer_instructions→developerInstructions`/`model_provider→modelProvider`/`service_tier→serviceTier`/`personality`/`permissions`/`config` 原样,均经复审对 ThreadStartParams.ts 核对无误)。
- **测试**:`start({base_instructions:"X", personality:"pragmatic"})` → 断言 `THREAD_START.params.baseInstructions==="X"` 且 `.personality==="pragmatic"`。

**S0-3 thread_options 透传逃生舱** — codex_start 增可选 `thread_options`(OBJ)。`buildThreadOptions` 流程:thread_options 浅拷贝 → **denylist** 删 `experimentalRawEvents`/`mockExperimentalField`(常量 `THREAD_OPTIONS_DENYLIST`)→ 一等 param 覆盖(一等优先)→ **得到 merged 对象**。denylist 是卫生非安全边界:thread_options 能塞任意字段,故校验在 merged 上跑(S0-4)。
- **测试**:`thread_options:{runtimeWorkspaceRoots:["/abs"], experimentalRawEvents:true}` + 一等 `model:"m"` → wire 有 `runtimeWorkspaceRoots`、**无** `experimentalRawEvents`、`model==="m"`。

**S0-4 校验跑在 merged 对象上(不是仅一等参数)** — 对合并后的 thread options 校验:`permissions && sandbox` 同在 → `throw "codex_start: permissions and sandbox are mutually exclusive"`;`personality` 非枚举、`runtimeWorkspaceRoots` 含相对路径 → 大声报错。**关键**:校验 merged(不是一等参数),否则 `thread_options.permissions` + 一等 `sandbox` 会绕过 broker 校验。
- **测试**:一等 `sandbox` + `thread_options.permissions` → 抛(证明 merged 校验);经 handler 转 `[codex_start failed] …`(不 hang/吞)。

**S0-5 `codex_list` 工具** — `McpCodexManager.list()` 遍历 handles 回 `{handle, thread_id, status, turn_age_ms, open_gates, last_activity_ms}`。`status` **gate 优先**派生:`gates.size>0`→`gated`,否则 `activeTurnId≠null`→`running`,否则 `idle`(与看门狗 tier-1 一致,别把待应答 gate 显示成 running)。**复用 B 档已加的 `handle.lastActivityAt`/`turnStartedAt`**;handle 加只读 getter。`tools.mjs` 加 `codex_list`(无参)+ 文本渲染。工具 6→7,**改两处断言 + 全仓 sweep**:`plugins/codex-subagent/test-selfcheck.mjs:60-61`(名串)**与** `claude-remote-3rd/codex-broker/scenarios/mcp-tools-contract.mjs:200`(+注释 :192)"exactly the 6 tools",且 `grep -rE "6 tools|exactly the 6"` 全仓 triage(含插件 [README.md](../../../plugins/codex-subagent/README.md) 工具表、[plugin.json](../../../plugins/codex-subagent/.claude-plugin/plugin.json) description、tools/manager/selfcheck 注释)——见 skill `intercom-sweep`。
- **测试**:开 running/gated/idle 三态 handle → `list()` status 正确(gate 优先)+ age-null 窗口(send 后 TURN_STARTED 未到)覆盖。

**S0-6 idle-handle GC(默认仅提示,不误杀 keep-alive)** — 看门狗加第 5 档(优先级最低):`!hasGate && !running && idle ≥ IDLE_STALE_MS`(新 env/userConfig,默认宽,60min)→ **默认仅 push `{kind:"stale", reason:"idle"}` 提示,不自动 stop**。idle handle 不计费、app-server 本就 survive,auto-stop 收益小、会砍掉 keep-alive 有意保留的 handle。auto-reap 为 opt-in(`CODEX_IDLE_REAP`),且**永不动带 `keepAlive` 标记的 handle**。名额泄漏由 codex_list(caller 主动 stop)兜底。
- **测试**:idle 超阈值→只 push idle 提示、**不** stop(默认);`CODEX_IDLE_REAP` 开且无 keepAlive→stop;有 keepAlive→即使 reap 开也不动;running/gated 走原四档不误伤。

**S0-7 阻塞/续用核心原语(delegate 与看门狗自杀的根治)** — `src/codex/session.mjs` 加 `waitForIdle(turnId)`:注册时若 `activeTurnId==null` 立即 resolve;TURN_COMPLETED(turnId 匹配)resolve;`connectionDead` 早退 + wall-clock 上界 race(仿 handle.mjs `_interruptWithTimeout`)。handle 加 `keepAlive`/`blocking` 标记(`codex_start` 增 `keep_alive` 参数设),看门狗 tier-2(unattended+long→interrupt)**豁免**带标记的 handle(否则阻塞 delegate 的长 turn 被自家看门狗 interrupt=自杀)。
- **测试**:waitForIdle already-idle 立即 resolve;错过 completed 不永挂;connectionDead 早退;keepAlive/blocking handle 过 stale+stalled 阈值**不**被 tier-2 interrupt。

**S0-8 配置 + 活文档** — `plugin.json` userConfig 增 `IDLE_STALE_MS`(默认 3600000)+ `IDLE_REAP`(默认 false);`.mcp.json` 注入 `CODEX_IDLE_STALE_MS`/`CODEX_IDLE_REAP`。identity 参数**不进** userConfig(per-call 请求参数,非会话策略——见 config-scope 记忆)。回写 codex-broker README + 插件 README 工具表 + ROADMAP。

### Phase 0 验收
```bash
cd plugins/codex-subagent && bun scripts/sync-core.mjs && bun test-selfcheck.mjs   # drift-guard + 7-tool boot
cd claude-remote-3rd/codex-broker && bun scenarios/mcp-tools-contract.mjs && bun scenarios/mcp-handle-contract.mjs
```
drift-guard 绿;sandbox wire 字段=`sandbox` 枚举(独立 oracle);identity 透传;thread_options denylist + merged 校验;codex_list gate-first;idle-GC 默认仅提示、keepAlive 豁免;waitForIdle 竞态 + 看门狗豁免绿;全仓无残留 "6 tools"。

---

## Phase 1 — 委派面(薄封装 + agent + 契约,核心原语已在 Phase 0)

目标:在 Phase 0 能力面 + 原语之上,交付上下文隔离的两张委派面。

### 步骤

**S1-1 `codex_delegate` 工具(薄封装于 Phase 0 原语)** — `src/mcp/`:阻塞工具,内部 `start(L2/L3 params, keep_alive?)→send(prompt)→await session.waitForIdle(turnId, { timeoutMs })(P0-7,带 blocking 豁免不自杀;**必须显式传有限 timeoutMs**——默认 0 是无界等,app-server 死不经 session 传播,见 Phase 0 follow-up)→收终帖 assistant message→one-shot 则 stop→返回终帖 + footer(thread_id/tokens/status)`。gate 靠预授权自动过;**自订阅 events、见 requires-action 立即按安全默认 decline 并在返回标注**(不等 30min);wall-clock 上界=该 timeoutMs。多 delegate 并发各占一个 maxHandles 名额——文档说明。
- **测试**:fake transport 驱动 delegate,emit turn/started→message→turn/completed,断言只回终帖、stop 已发、footer 正确;撞 gate→自动 decline + 标注。

**S1-2 `codex-driver.md` 薄操作员 agent** — `plugins/codex-subagent/agents/codex-driver.md`(**插件产物、非 vendored core**,不受 drift-guard 约束)。frontmatter:`name: codex-driver`、`description`(何时用)、`tools: mcp__codex__codex_start, ..._send, ..._poll, ..._answer, ..._interrupt, ..._stop, ..._list`、`model`(便宜档,它是操作员)。prompt 内容:
  - 循环机制(poll 节奏、gate 处置、token 压力 P5 应对)。
  - **人格不烤进**——领域灵魂由派发指令经 L2(`base_instructions` 等)传给 codex,driver 只忠实操作。
  - **收尾二分(P1-3)**:派发指令声明 `one-shot`→结束强制 `codex_stop`;`keep-alive`→quiesce(确保 turn 完成+无 open gate)后 detach-idle、不 stop。
  - **返回契约(P1-2)**:蒸馏正文 + 机器可解析 footer(`handle`/`thread_id`/`status`/`stopped|detached-idle`/tokens);**one-shot 也回 handle**。
  - **审批姿态(L3)**:默认收紧;自治委派按派发声明选 never+收紧 sandbox/permissions。
- `plugin.json` 若需登记 agents 字段则加(核对 CC 插件 agent 装载约定)。

**S1-3 abort 恢复 + 安全文档** — driver/delegate 文档:driver abort→主会话 `codex_list` 发现孤儿+`codex_stop`;`base/developer_instructions` 透传=改写 codex 系统指令;`never`+`danger-full-access`=无人审批全权 codex,默认收紧、显式告警。

**S1-4 `codex_resume` 工具(耐久 reattach,thread_id-passthrough 首切)** — `src/mcp/`:`McpCodexManager.resume({thread_id, label})` → double-attach guard(`connection.getSession(thread_id)` 已在册 或 任一 handle.threadId===thread_id → 大声报错)→ `_ensureConnection` → `connection.resumeThread(thread_id)`(现成、有 `resume-contract` 测试)→ 用 label(复用 label 的校验/collision)或 auto-mint 注册 handle → 回 `{handle, thread_id}`。`tools.mjs` 加 `codex_resume`(`thread_id` required、`label` optional)。**工具计数再 +1**(codex_list 之后 7→8)——同 S0-5 的两处断言 + 全仓 sweep 一并更新。driver 用法(用户认可):主会话把 thread_id 派给 driver subagent,driver codex_resume 重挂、继续 send/poll、回蒸馏结论。
- **测试**:fake connector 加 `THREAD_RESUME` 响应;`resume({thread_id:"thr_x", label:"resumed"})` → handle==="resumed" 且 `connection.getSession("thr_x")` 在册;double-attach(先 open/resume 同 thread_id 再 resume)→ 报错;resume 失败(connection.resumeThread reject)→ 无 phantom handle。caveats(in-flight turn 不恢复、gate 重放、同 CODEX_HOME)写工具描述;真·跨重启 resume 留 billed E2E。exec 时给 ADR-034 补 amendment。

**S1-4 活文档** — codex-broker README 第四张面补三张委派面表;ROADMAP §5 移入 Shipped;spec/plan 状态更新。

### Phase 1 验收
- `codex_delegate` $0 scenario 绿;`codex-driver.md` 存在且 frontmatter 工具 scope 正确;（可选真跑)对真实 codex 派一次一次性委派、验主上下文只收到蒸馏结论 + footer;keep-alive 派发后 `codex_list` 见 idle handle、二次派发续同一 thread_id。

---

## Kickoff prompts(新会话用)

**Phase 0 kickoff:**
> 实施 codex-subagent §5 Phase 0(codex_start 能力面)。规格 `claude-remote-3rd/docs/spec/2026-07-07-codex-driver-face.md`、计划本文件 Phase 0 节。源在 `claude-remote-3rd/codex-broker/src`,改完 `cd plugins/codex-subagent && bun scripts/sync-core.mjs && bun test-selfcheck.mjs`(drift-guard)。按 S0-1..S0-8(sandbox 只是顺手 correctness、非紧急);S0-4 校验跑在 merged 对象上;S0-5 改两处 6→7 断言 + 全仓 "6 tools" sweep;S0-6 idle-GC 默认仅提示;S0-7 waitForIdle+看门狗豁免。每步配独立-oracle 测试(wire 字段用 FakeCodexClient.sent 断言,不 byte-pin);落绿即 pathspec 提交。收尾回写 README/ROADMAP。多会话共享树,精确 pathspec、绝不 `git add -A`。

**Phase 1 kickoff:**
> 实施 codex-subagent §5 Phase 1(委派面),前置 Phase 0 已合入(waitForIdle/看门狗豁免/codex_list 等原语就位)。规格同上、计划本文件 Phase 1 节。交付 `codex_delegate`(薄封装于 P0-7 原语,core,drift-guarded)+ `plugins/codex-subagent/agents/codex-driver.md`(薄操作员,插件产物)+ 返回/收尾/审批契约 + abort 恢复文档。$0 scenario 覆盖 delegate(gate 即时 decline、wall-clock 上界);driver.md frontmatter 工具 scope 核对 CC 装载约定。

## 对抗复审(已完成一轮)
已过一轮独立对抗复审(2026-07-07)。4 项必修全部采纳并入:① S0-5 补 `mcp-tools-contract.mjs:200` 6→7 断言 + 全仓 sweep(否则 Phase 0 自身验收红);② idle-GC 默认改仅提示 + auto-reap opt-in + keepAlive 豁免(原无条件 auto-stop 会误杀 keep-alive);③ S0-4 校验改在 merged 对象上(堵 thread_options 绕过);④ delegate/waitForIdle 竞态硬化 + 看门狗自杀豁免,核心原语下沉 Phase 0(S0-7)。exec-time 项:S0-1 独立首 commit + 临时描述警示、codex_list status gate-first、base-vs-developer 语义、OBJ→STR breaking 记一句。identity snake↔camel 映射经复审逐字段核对无误。无未采纳项。
