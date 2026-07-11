# Spec — codex-subagent §5:身份感知的直驱 + 委派面

- 状态:**✅ 已实现 + 复审 + 交付(2026-07-07)。Phase 0 + Phase 1 全部落地,§5 完整。** 见 [plan](../plans/2026-07-07-codex-driver-face-plan.md) 与 [ROADMAP](../../../plugins/codex-subagent/docs/ROADMAP.md)。日期:2026-07-07。
- 关联:[ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md)、[REVIEW §5](../../../plugins/codex-subagent/docs/archive/REVIEW.md)、[平台前提 PoC](../../../exp/mcp-shared-instance-probe/README.md)、[B 档加固 plan](../plans/2026-07-06-codex-subagent-b-hardening.md)。
- 源在 `claude-remote-3rd/codex-broker/src`;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝(改源→`sync-core`→drift-guard)。

## 1. Context / 为什么

`codex-subagent`(codex-broker 第四张面)当前把 6 个工具(`codex_start/send/poll/answer/interrupt/stop`)**在主会话直驱**:交互、可逐轮 steer,但 codex 的 raw 输出/reasoning/gate schema 全堆进主上下文——**没有上下文隔离**。REVIEW §5 提出补一张「driver 子代理」面买到隔离。

推进 §5 时,一次对抗架构审查暴露出这不是「写个 agent .md」那么小,而牵出一组结构性问题:

1. **身份分层被混淆**:「driver 的身份」≠「codex worker 的身份」,且 codex worker 的原生身份入口(`base_instructions`/`developer_instructions`/`personality`/`permissions`/`config`,见 `codex/.generated/v2/ThreadStartParams.ts`)**当前一个都没暴露**——`codex_start` 只透传 `cwd/model/sandbox/approval_policy`。这影响直驱面与 driver 面**两者**。
2. **已上线的 latent correctness/安全 bug**:`codex_start(sandbox=…)` 把值映射成 `o.sandboxPolicy`([manager.mjs buildThreadOptions](../../codex-broker/src/mcp/manager.mjs)),但 `thread/start` 的字段是 **`sandbox`**(`SandboxMode` 字符串枚举 `read-only|workspace-write|danger-full-access`);`sandboxPolicy` 是 **turn 级** `turn/start` 的富对象字段。→ 开线程时 sandbox 覆盖**从未生效**(静默 no-op)。传 `sandbox="read-only"` 以为受限、实际拿到 codex 默认权限——**安全相关**。ADR-034 的 billed E2E 没覆盖该路径。
3. **续用 vs 收尾的矛盾**:PoC 证明 handle 跨派发存活(主↔subagent 共享 session MCP server + handle Map),→ driver 可留 handle 供二次派发续 steer;但 P3「收尾强制 `codex_stop`」与「留着别 stop」直接冲突。
4. **空闲 handle 无 GC**:stale 看门狗四档全 gated 在 `hasGate||running`([handle.mjs watchdogTick](../../codex-broker/src/mcp/handle.mjs)),静置好的 detached handle(turn 完成、无 gate)命中不了任何档 → 永不回收,却占 `maxHandles` 名额、保活 app-server child。续用模式会静默泄漏名额。
5. **缺枚举原语**:只有 6 工具、无 `codex_list`。driver 子代理若中途 abort、无结构化返回,主会话**无从发现孤儿 handle** 去清理。
6. **返回契约太粗**:「只回蒸馏结论」的纯文本不够——续用与 abort 恢复都需要回传 `handleId` + 状态。

平台前提已实测成立([PoC](../../../exp/mcp-shared-instance-probe/README.md):同 instanceId/pid、subagent 读到主写入、整会话 1 个 server 进程,2/2 可复现),故 driver 面**可建**;本 spec 把它连同上述结构性问题一起定义完整。

## 2. 身份三层模型(核心心智)

| 层 | 是谁 | 由什么决定 | 谁变化 |
|---|---|---|---|
| **L1 driver 操作员** | Claude 侧子代理,跑 `start→poll→(send/answer)→stop` 循环、蒸馏结论 | driver agent 定义的 prompt(**薄、通用、机制而非人格**) | 一般固定;人格不烤进这里 |
| **L2 worker 灵魂** | codex 线程自身的身份/系统指令/人格/profile | `codex_start` 透传的 `base_instructions`/`developer_instructions`/`personality`/`permissions`/`config`(caller 每次派发可挑) | **每次派发可变**(领域灵魂在这里流动) |
| **L3 审批/自治姿态** | 谁替 codex 过 gate、以什么边界 | `approval_policy` + `sandbox` + `permissions` + 原生 `approvals_reviewer` 的组合 | 按面/委派意图定 |

**关键取向(richest-context-flow)**:领域人格/灵魂应经 L2 自由流到 codex worker,**不**硬编码进 L1 driver。这样一个薄 driver 就够用,worker 灵魂随调用变,且直驱面与其他 Claude 子代理也能复用同一 L2 入口。

**L3 是 driver 面必须先决策的一轴**:fire-and-distill 委派里若 codex 每 30s 撞 approval gate 而 driver 不 poll,`STALE_HANDLE_MS`(15min)/`GATE_TIMEOUT_MS`(30min)先到就 decline+interrupt → 委派瘫。故 driver 契约须显式选:`approval_policy=never` + 收紧 `sandbox`/`permissions` 做真自治,或声明边界内自动 approve,或走原生 `approvals_reviewer` 路由审批。

## 3. 三张委派面(additive,不改直驱默认)

1. **交互式直驱(现状默认)** — 主会话逐轮驱动、mid-flight steer、结构化 gate 应答。脏输出堆主上下文。**保留。**
2. **`codex-driver` Claude 子代理(Phase 1)** — 上下文隔离 + **完整 LLM 蒸馏** + 交互式 gate 处置。支持 one-shot(收尾 stop)/ keep-alive(quiesce 后 detach-idle 留 handleId 续用)。适合「去把 X 搞定、回来给结论,且过程中可能要答 gate」。
3. **`codex_delegate` server 侧阻塞工具(Phase 1,轻量第二面)** — 阻塞到 turn 完成、**只回 codex 终帖原文**(无 LLM 蒸馏,因 MCP server 不是 LLM),把中间 delta/reasoning/gate 挡在主上下文外。**代价**:无 mid-flight steer、gate 只能靠 `approval_policy`/`approvals_reviewer` 预授权自动过。适合「预授权、非交互」委派,**无需 Claude 子代理**。

> 为什么隔离必须靠子代理(而非让主会话读 codex 终帖):`codex_poll` 的中间噪声会污染**调用它的人**;只有让一个子代理吸收 poll、只回蒸馏结论,主上下文才干净。`codex_delegate` 则把「循环+吸收」下沉到 server 侧,代价是丢交互性。

## 4. 验收标准 / Acceptance

### Phase 0 — codex_start 能力面(core、drift-guarded、惠及直驱、无 driver 依赖)

- **P0-1 修 sandbox no-op(普通 correctness 项,非紧急)**:thread 级用 `sandbox`(`SandboxMode` 字符串枚举);工具类型声明从 `OBJ` 改字符串枚举;加**独立 oracle 测试**断言 wire 上发出 `sandbox=<enum>`(不是 `sandboxPolicy`)。一行修复即让 native 枚举生效、消除「宣称可用却 no-op」的说谎面。**注**:用户当前不因 sandbox 苦恼,故此项**不作安全紧急/独立首 commit**,只是顺手改对;真正的沙箱诉求(容器沙箱)见 §5 未来项。
- **P0-2 identity 一等参数**:`codex_start` 暴露 `base_instructions`/`developer_instructions`/`personality`(枚举 none/friendly/pragmatic)/`permissions`/`model_provider`/`service_tier`/`config`,连同修好的 `sandbox` + 已有 `approval_policy`,透传进 `thread/start`。
- **P0-3 thread_options 透传逃生舱**:一个可选 `thread_options` 对象兜长尾原生字段(`runtimeWorkspaceRoots`/`environments`/`dynamicTools`/`approvals_reviewer` 等),**denylist** 拦 `experimentalRawEvents`/`mockExperimentalField` 等 internal/test 字段;一等 param 与 thread_options 合并、一等优先。注意 denylist 是卫生、**不是安全边界**:thread_options 能塞任意 ThreadStartParams 字段(含 sandbox/permissions),故校验必须跑在合并后(P0-4)。
- **P0-4 校验跑在合并后对象上(而非仅一等参数)**:permissions-vs-sandbox 互斥(二者只能其一,ThreadStartParams 注释)、`personality` 枚举、`runtimeWorkspaceRoots` 绝对路径——三校验都对**合并后的 thread options** 做,冲突/非法**大声报错**(never-swallow)。否则 caller 可用 `thread_options.permissions` + 一等 `sandbox` 绕过 broker 校验,把干净报错降级成 app-server 不透明错。
- **P0-5 `codex_list` 工具**:回每个 handle 的 `{handle, thread_id, status, turn_age_ms, open_gates, last_activity_ms}`。`status` **gate 优先**派生(有 open gate→`gated`,否则 `activeTurnId≠null`→`running`,否则 `idle`)——与看门狗 tier-1 gate-first 一致,别让待应答 gate 被显示成 running 掩盖"需动作"。观测 + driver abort 后主会话发现孤儿。
- **P0-6 idle-handle GC(默认仅提示,不误杀 keep-alive)**:看门狗加一档「空闲 detached handle(turn 完成、无 gate)超 `IDLE_STALE_MS`(可配,默认宽如 60min)→ push `{kind:"stale", reason:"idle"}` **提示**」。**默认仅提示、不自动 stop**——idle handle 不计费(无 turn 无 gate)、app-server 本就按设计 survive,auto-stop 收益仅"回收一个 `maxHandles` 名额"却会静默摧毁 keep-alive 有意保留的 handle。名额泄漏由 `codex_list`(caller 主动 stop)兜底。auto-reap 降为 **opt-in 配置**(`CODEX_IDLE_REAP`),且**永不动带 `keepAlive` 标记的 handle**。
- **P0-7 阻塞/续用核心原语(delegate 与"看门狗自杀"的根治,core correctness)**:
  - `session.waitForIdle(turnId)`:绑定具体 turnId;注册时若已 idle(`activeTurnId==null`)立即 resolve(防 miss-the-edge 永挂);TURN_COMPLETED(turnId 匹配)resolve;`connectionDead` 早退 + wall-clock 上界 race(防 app-server 死后永挂)。
  - **handle `keepAlive`/`blocking` 豁免标记**:阻塞型(delegate)与 keep-alive 型 handle 携标记,看门狗 tier-2(unattended+long→interrupt)**豁免**它们——否则一个阻塞 delegate 的长 turn 在 stale+stalled 阈值后会被看门狗 interrupt 掉自己(自杀)。`keep_alive` 可经 `codex_start` 参数设。
- **P0-8 配置 + 活文档**:`IDLE_STALE_MS`/`IDLE_REAP` 配置;drift-guard 绿、$0 scenario 覆盖新参数与 list/idle-GC/waitForIdle/豁免、活文档回写(**含插件 README 工具表 + plugin.json description + 全仓 "6 tools" grep sweep**,工具 6→7)。

### Phase 1 — 委派面(插件产物 + 一个薄封装工具,核心原语在 Phase 0)

- **P1-1 `codex-driver.md`**:薄通用操作员 agent(frontmatter scope `mcp__codex__codex_*` + `codex_list`),跑完整循环、蒸馏结论。人格不烤进,worker 灵魂经 L2 由 caller 透传。
- **P1-2 结构化返回契约**:蒸馏正文 + 机器可解析 footer(`handle`、`thread_id`、`status`、`stopped|detached-idle`、token 用量)。**即使 one-shot 也回传 `handle`**(abort 恢复要)。
- **P1-3 收尾二分**:caller 派发时声明 `one-shot`(driver 强制 `codex_stop`,默认)vs `keep-alive`(quiesce=确保 turn 完成+无 open gate 后 detach-idle、不 stop、回 handle 供续派发)。
- **P1-4 审批姿态**纳入 driver 契约(L3):默认收紧;自治委派显式选 never+收紧 sandbox/permissions。
- **P1-5 `codex_delegate` 工具(薄封装于 Phase 0 原语)**:阻塞到 turn 完成(用 P0-7 的 `waitForIdle` + 豁免标记,不自杀)、只回 codex 终帖;接受 L2/L3 参数;预授权(gate 靠 approval_policy/approvals_reviewer 自动过);**撞非预授权 gate→自订阅 events 立即按安全默认 decline 并在返回标注**(不等 30min 超时);wall-clock 上界。多个 delegate 并发各占一个 `maxHandles` 名额直到完成——文档说明名额压力。
- **P1-6 abort 恢复**文档:driver abort → 主会话 `codex_list` 发现孤儿 + `codex_stop`。
- **P1-7 P5 token 指引**写进 driver prompt。
- **P1-8 `codex_resume` 工具(耐久 reattach,薄封装 `connection.resumeThread`)**:`codex_resume({thread_id, label?})` → 调现成的 `connection.resumeThread(thread_id)` 重挂持久线程 → 注册 handle(用 `label` 定 id、否则 auto-mint)→ 返回 handle,之后照常 send/poll/answer 驱动。**double-attach guard**:不 resume 一个已在 `handles`/`connection.sessions` 在册的 thread(避免两客户端驱一线程)。**driver 用法(用户认可的模式)**:主会话把 `thread_id`(codex_start 已返回)派给一个 driver subagent,driver `codex_resume` 重挂、继续驱动、回蒸馏结论——即「claude subagent ↔ resumed codex session 沟通」。**caveats**(工具描述 + 文档写明):resume 恢复**上下文**不恢复**在途 turn**(app-server 死时正跑的 turn 丢);须同一 `CODEX_HOME`;gate 重放语义(死于 gate 中途是否重挂 requires-action)exec 时 billed probe 验;threadId 主、陈旧 path 会失败故默认不发 path。**首切 thread_id-passthrough、无 broker 磁盘状态**;持久 registry(resume-by-label 免带 thread_id)列为 ergonomic follow-up(见 §5)。exec 给 ADR-034 补 amendment(ephemeral→opt-in 耐久 resume)。
- **安全 + 语义文档**:`base_instructions` 是**整体替换** codex 内置系统提示、`developer_instructions` 是**追加**(工具描述须点明 replace-vs-append,否则误设 base_instructions 会把 codex 变傻);与 codex 既有 AGENTS.md 的叠加语义也说明。`base/developer_instructions` 透传=caller 改写 codex worker 系统指令;`approval_policy=never`+`danger-full-access` = 无人审批全权 codex——driver/delegate 文档显式标注该组合风险,默认收紧。`sandbox` 参数由 `OBJ`→`STR` 枚举是 breaking(旧传 object 会被 fail-loud 拒),因从未生效、无真实依赖,良性、记一句。

## 5. 未采纳 / 推迟(record-not-adopted)

- **`codex_resume` 工具(跨 app-server 重启/跨 session 续线程)** — 连接层管道**已存在**(`connection.resumeThread(threadId,{path,cwd})` 按 threadId 重挂、重放 item/completed、带 30s 超时、失败回滚;有 `resume-contract` 测试),session 也存了 `sessionId`/`rolloutPath`;**缺的只是 MCP 工具 + 一份持久 registry**。
  - **收益**:突破「handle Map 进程内 per-session、app-server 死=fail-loud、线程全丢」的边界——长/贵的 codex 线程(累积上下文)能跨 app-server 崩溃、甚至跨 Claude 会话续命(PoC 证明跨会话不共享 Map,resume 经磁盘 rollout 是唯一桥);把 keep-alive handle 从「随进程死」升级为「真持久」。
  - **难点(为何暂缓)**:① 需一份**持久 registry**(现无:MCP 面不落 handleId↔threadId↔rolloutPath 到磁盘;要么 caller 自存 threadId、要么 broker 存)——`label`(已实现)是让 resume 后按已知 id 重挂的基础件;② resume 只恢复**上下文/会话**,不恢复**在途 turn**(app-server 死时正跑的 turn 丢);③ rollout/path 脆(threadId 主、path 陈旧会失败;须同一 CODEX_HOME);④ **双挂**语义(resume 一个仍 live 的线程=两客户端驱一线程)需 guard;⑤ gate 重放语义未验(connection 只说重放 item/completed,死于 gate 中途是否重挂 requires-action 需 billed probe);⑥ **架构定位张力**:ADR-034 明说本面是「task-scoped、无可 resume」,resume 把它推向**持久/residency 语义**(那本是 peer 面的地盘)——是否该由这张私有 task-scoped 面承担,是最深的一层决策,不只是代码。
  - **结论:✅ 2026-07-07 用户决策——立项做**(见 Phase 1 P1-8 + 下方定位说明)。用户认可「让 claude subagent 与 resumed codex session 沟通」为合理用法。定位张力已解:resume = **耐久**(reattach 一个已死线程的磁盘 rollout,单方),**≠ residency**(peer 面 N 会话共享一个 live 线程);前者不引入多方共享/身份路由,故不越界到 peer 面,是对 ADR-034「task-scoped 无可 resume」姿态的修订(ephemeral 是当时选择、非硬约束;exec 时给 ADR-034 补一条 amendment)。**首切做无 broker 磁盘状态的 thread_id-passthrough**(caller 持 codex_start 返回的 thread_id);**持久 registry(resume-by-label 免带 thread_id)是 ergonomic follow-up**。
- **容器化沙箱机制(future,用户明确要、现在不做)** — 用户当前不因 sandbox 苦恼;未来希望加**基于容器的沙箱**(把 codex/app-server 隔在容器里,独立于 codex 原生 sandbox 模式的更强隔离)。本 spec 只做 P0-1 的 native `sandbox` 枚举透传修复(顺手改对 no-op),**不建**容器机制;记为未来独立路线。
- **turn 级 `sandboxPolicy` 富对象覆盖(per-turn)** — 直驱面日后可加;本 spec 只做 thread 级 `sandbox` 枚举。
- **client-supplied handle label** — ✅ **已实现**(2026-07-07,commit `20a09cf`,从推迟提前):`codex_start` 增可选 `label` = caller 自选稳定 handle id,用于 abort 恢复(driver 死了没回传 id)+ 续用 handle 的确定性再派发,也是 `codex_resume`(未来项)按已知 id 重挂的基础件。
- **纯 prose prompt 契约(不出 .md)** — 不可发现/易写错循环,不单独采用;driver 用正式 `.md`。

## 6. 分阶段理由

Phase 0 是**能力使能项 + correctness 修复 + 阻塞/续用核心原语**,独立可交付、惠及直驱面、且是 Phase 1 的硬依赖(driver 靠它透传 worker 灵魂 + 靠 codex_list 做 abort 恢复 + 靠 idle-GC 防泄漏 + delegate 靠 P0-7 的 waitForIdle/豁免不自杀)。**correctness 重灾区(waitForIdle 竞态、看门狗自杀豁免)已下沉 Phase 0**,故 Phase 1 是真正的**薄面/契约**层(agent 定义 + delegate 薄封装 + 返回/收尾/审批契约 + 文档),复审判据是产品/交互——两段职责与判据不同,天然分。P0-1 sandbox no-op 修复只是顺手改对(用户当前不因 sandbox 苦恼),**非安全紧急项**;真正的沙箱诉求是未来的容器化机制(§5,现在不做)。
