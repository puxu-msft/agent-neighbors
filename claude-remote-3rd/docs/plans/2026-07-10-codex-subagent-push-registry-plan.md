# Plan — codex-subagent:server push + durable registry + 收口刷新(v2.1,两轮对抗复审已闭环)

> **⚠️ 部分推翻 / amended-by(2026-07-11)。** 本 plan 的 push 部分基于「push=nudge、无正文、规避 channel at-most-once 丢失」的旧叙事,已被 [codex-active-messaging spec](../spec/2026-07-10-codex-active-messaging.md) + [ADR-0001](../../../docs/decisions/0001-channel-push-reliability.md) 推翻:push 现默认带正文、下沉到 per-agentMessage,channel push 是可靠主通道。durable registry 部分仍有效。按归档纪律**保留正文不重写**,仅加本 banner + 就地删除线;现状见 [ARCHITECTURE §4](../../../plugins/codex-subagent/docs/ARCHITECTURE.md)。

## Context / 为什么

用户要求全面推进 codex-subagent 的 7 条方向。插件已成熟(§5 完整、selfcheck 三层绿、REVIEW 短板全交付),本轮是**巩固边界 + 拓展使用面 + 归位治理**:两个真实新特性(server-initiated push、durable label→thread registry)+ 一批收口。

**v2 修订**:一轮 file:line 锚定的对抗复审否决了 v1 直接进 exec,发现 push 对 driver/delegate 两张面必然误投(B1)、notify 构造注入鸡生蛋(M1)、delegate 误发 nudge(M2)、registry 多会话丢数据/串线程(M3)、server 双改点零防漂移(M4)、$0 测试自洽绿证不了真 wire(M5)。本 v2 逐条纳入。

**关键约束:源在 `claude-remote-3rd/codex-broker/src/{codex,mcp}/`**,改行为落那里 → `sync-core.mjs` 再 vendor → `test-selfcheck.mjs` drift-guard 断言 vendored≡source。9 个 drift-guarded 文件:`codex/{events,connection,transport,session,protocol}.mjs` + `mcp/{manager,handle,tools,_exit-on-disconnect}.mjs`。**server 构造层(broker `src/mcp/server.mjs` vs 插件 `mcp/codex-server.impl.mjs`)平行手工维护、非 guarded**——见 M4。

已确认用户决策:#6 push = 方案 A(自 server 直发 `notifications/claude/channel`,零 Redis);推进方式 = 先出正式 spec/plan 再执行。

## 核心设计(v2 定稿)

- ~~**push = 唤醒-nudge,poll = payload。** push 只推紧凑信号("handle X 有 gate 待答 / turn 完成,去 codex_poll"),不搬运 codex 正文 → 天然规避 channel at-most-once 丢失(内容留 ring buffer 直到被 poll)、不与 poll 双投、不污染主上下文。~~ **(2026-07-11 推翻,见顶部 banner:push 默认带正文;channel 可靠、非 at-most-once,ADR-0001;双投由 `deliveredSeq` 去重。)**
- **push 适用范围收窄(B1)**:server 只有一条 stdout,绑会话顶层;子代理共享同进程无独立传输 → nudge 必落顶层会话。故 push **仅对"主会话内联直驱"有效**;driver 子代理(在子代理里 poll,nudge 落顶层=收不到)、`codex_delegate`(阻塞不 poll)**都不受益**。→ push 是**per-handle 显式 opt-in**,delegate 强制关,driver 派发默认关。final 适用面由真机判定实验(P-D0)钉死。
- **notify = post-connect 可写 seam(M1)**:非构造注入(manager 先于 server 构造,鸡生蛋)。`buildServer`+`connect` 之后设 `manager.notify = makeNotify(server)`;未设时全链 no-op(broker daemon/MA 复用不受影响)。
- **registry:原子写 + 文件锁 + label 命名空间(M3)**。轻量 JSON(不引 SQLite),但落盘用 temp+rename 原子写 + lockfile 互斥(仿 intercom `withKeyLock` 语义,`channel-server.impl.mjs:8`),多会话安全。label 按 sid 命名空间或显式跨会话冲突语义。字段真机口径由 P-B 先探。

## Phases

### P-A — 收口(小,纯文档/frontmatter,无源码行为改动)

1. **driver tool-scope 收窄**(`agents/codex-driver.md`,插件原生):inherit-all → 显式 `tools:` 列 9 个 `mcp__plugin_codex-subagent_codex__codex_*`(前缀由本会话实证 `mcp__plugin_<插件>_<server键>__` 规律 + plugin 名 `codex-subagent`/server 键 `codex` 确定)。加回退条款(CC 改前缀方案致失效则回 omit)。**验收(m1)**:真机在一个 driver 子代理里列出可见工具、确认 9 个 codex_* 都在,否则视为未验证 sticky-positive、暂不收窄或回退。
2. **特征文档**(#3):README + 新 ARCHITECTURE 记"真·行为/契约测试住在 codex-broker `scenarios/`;插件侧 selfcheck 是 $0 drift+smoke+sweep——vendored 架构固有分工,非缺陷"。
3. **Windows 留口**(#7):ROADMAP"Not planned—Windows"改"当前不支持、按用户要求可加",保留 POSIX-only 说明但不硬排除。
4. **REVIEW.md 归档**(#5):它是未跟踪文件。先 `git add -- plugins/codex-subagent/REVIEW.md`+commit 保历史,再移 `docs/archive/REVIEW.md`+banner(findings 全交付、现状见 ROADMAP/ARCHITECTURE),修入站指针;建 `docs/archive/README.md`(归档流程,仿 intercom)。

### P-A.5 — server 构造层防漂移(M4,P-D 的硬前提)

- broker `src/mcp/server.mjs` 与插件 `codex-server.impl.mjs` **唯二差异** = import 行(`@modelcontextprotocol/sdk`+`zod` 裸 specifier vs `./_deps.mjs`)+ `import.meta.main` 尾巴。抽出的第 10 vendored 文件若直接 `import McpServer/z` 会**继承那条分叉 import**、两侧字节不同、guard 不了(复核 M4 指出的坑)。
- **解法(采 a + DI)**:把 `buildServer` + `paramsToZodShape` 抽成 `mcp/_build-server.mjs`,**依赖注入 sdk/zod 而非 import**——`export function buildServer(manager, { McpServer, z })`(内部转调 `paramsToZodShape(tool.params, { z })`)+ `paramsToZodShape(params, { z })`。注入袋**必含 `z`**(buildServer 内部要 zod),不止 McpServer。分叉 import 留在两侧薄 shell(broker server.mjs / 插件 codex-server.impl.mjs),shell 把 `McpServer`/`z` 传进去。这样 `_build-server.mjs` 只 import 相对路径 + node 内建 → 真字节相同 → 纳入 drift-guard(9→10 文件)。
- **shell re-export 绑定后的 1 参形态(保 API 稳定)**:现有调用点用 1 参旧签名(broker `scenarios/mcp-server-smoke.mjs:8,22`、插件 `test-selfcheck.mjs:22,57` 都 `buildServer(manager)`/`paramsToZodShape(params)`)。两侧 shell 须 re-export 闭合本地 `McpServer`/`z` 的 1 参 `buildServer(manager)`/`paramsToZodShape(params)`,否则这 5+ 调用点全断。既保 API 又把漂移面压到最小。
- **runStdio(含 M1 的 notify seam)留在 shell**:只把 `buildServer` 抽走;`runStdio`/`makeNotify`/`manager.notify=…` 仍是两侧平行维护的薄 shell(shell 本就极薄、差异仅 import,漂移面比现在小)。
- **先做这步**,P-D 才敢往 server 构造缝加 capability+notify 分叉。

### P-B — codex_resume 边缘 billed 探测(中;#2,已授权 billed 真机)

- `codex-broker/scenarios/` 写 billed 探针(仿 `e2e-mcp-faces.mjs` env-gated),真机验:① **unknown-thread_id** 对真 app-server resume 的行为;② **gate-replay-on-resume**(gate 中途 app-server 重启→resume 是否重挂 requires-action,spec P1-8);③ **(M3 前置)** 真机观测 `thread/start` 回包里 `sessionId`/`rolloutPath` 到底填不填(session.mjs:122-124 是防御性 `?? null`)——registry 关键字段能否依赖它,由此实测钉死,别建在"已预留"假设上。
- 结论写进 ADR-034 amendment + ROADMAP。发现 bug 单开修复子阶段。测试用独立上下文不污染真实状态。

### P-C — durable label→thread registry(中,核心特性;#6 前半;依赖 P-B 的字段口径)

- **源:`codex-broker/src/mcp/manager.mjs`**。
- **并发模型:per-session registry 文件(M3 的解法,绕开跨进程锁)**。每会话只写**自己的** `CLAUDE_PLUGIN_DATA/codex-thread-registry-<sid>.json`(仿现有 `app-server-<sid>.pid` per-sid 范式,`_pidfilePath` manager.mjs:180-196)。行 = `label → {thread_id, session_id, rollout_path, updated_at}`。**每进程只写自己那一个文件 → 零跨进程写竞争 → 无需锁、免 O_EXCL stranding(N2)**;单文件写用 temp+rename 原子替换(reader 见旧或新完整文件、不撕裂)。DI seam 注入 fs + now 供 $0。
- **写者以内存 Map 为权威(消进程内 async RMW 交错)**:registry 以内存 Map 为准,每次 upsert 序列化整表 write-through(temp+rename)——单线程 JS 下无交错,规避同进程内两个近同时带 label `codex_start` 各自"读盘→改→写盘"互相覆盖。reader 见 temp+rename 旧或新完整文件、不撕裂。
- **保留期与 host 存活解耦(绝不进 orphan sweep)**:死会话遗留的 `codex-thread-registry-<sid>.json` **恰恰是跨会话 durable resume 要扫的宝贵数据**(rollout 持久在盘),故**绝不**照 pidfile 的 host-死活 sweep 回收(那会把可续用 label 当垃圾清、打脸 durable 立意)。registry staleness **仅**由 ① resume-miss(线程真不可 resume)② 显式 prune ③ age/容量上限 决定;registry 文件不含 hostPid、与 pidfile 是不同回收机制,`sweep-orphans` 不碰它。
- **label 命名空间天然按 sid**(文件名即命名空间)。`codex_resume(label)`:默认解析**本 sid** 文件里的 label;跨会话续用则**扫所有 `codex-thread-registry-*.json`**(含已死会话遗留的)找 label→thread_id。**冲突(多个文件有同 label)→ 报歧义错**,让 caller 用 `thread_id` 或显式 `owner_sid` 消歧,绝不静默串线程。
- **`codex_resume` 扩展**(tools.mjs):param 接受 `label` 或 `thread_id`(至少其一)+ 可选 `owner_sid`;只给 label→查(本 sid,再全扫)→thread_id→现成 `connection.resumeThread`;查不到/歧义/resume 报错→大声报错(never-swallow)。全仓 grep 校 wire/文案。
- **测试(M3,真属性用真文件、不用 fake-lock)**:`scenarios/` 新增 label-registry contract($0,真临时目录 + fake client):upsert 写本 sid 文件、resume-by-label 命中(本 sid + 跨 sid 扫)、miss 报错、**两个"会话"(两个 sid、真两个文件)各写各的互不覆盖**(直接用真 per-sid 文件证"不丢条目",无需 fake-lock、无跨进程竞争可造)、同 label 跨 sid 报歧义、prune、reader 见 temp+rename 不撕裂。回退-验非空。
- vendored:manager/tools 改动 `sync-core` 再 vendor;drift-guard 绿。

### P-D-spike + P-D0 — 最小 push spike + 归属真机判定(B1/N1,P-D 范围门控)

- **N1 消环**:没接线就没 nudge 可观测,故 P-D0 不能空跑。先做**最小 push spike**——只接 capability 注册(P-A.5 的 `_build-server.mjs` 加 `capabilities`)+ 一处 `TURN_COMPLETED` notify emit(handle→manager.notify→`server.server.notification`),够发出一条可观测 nudge 即可,不做 opt-in/debounce/gate 全套。
- **P-D0 判定**:装插件 + 带 flag(`--dangerously-load-development-channels server:codex`)的活会话,从一个 Task 子代理 `codex_start`+`codex_send` 跑一个 turn,观测 turn-completed nudge 注入**子代理回合**还是**会话顶层**还是**无处**。
- **GO/NO-GO 杀关(显式)**:落顶层=预期(push 仅主会话内联直驱有效)→ 按此收窄 P-D;落子代理=push 对 driver 面也有效→放宽 opt-in 默认;**落无处=channel 通道在当前 CC 版本已失效 → 整个 P-D 作废/降级为纯文档记录**,不硬推。**NO-GO 时 spike 代码去留**:capability 注册 + best-effort try/catch 的 emit 在 channel 死时都是 no-op,作为 dormant no-op 保留(不残留误导注释),不临场纠结。判定结论钉进 spec 再做 P-D 全套。

### P-D — server-initiated push 全套(中→按 P-D0 收窄;#6 后半)

- **前提**:P-A.5(防漂移)+ P-D-spike/P-D0(判定 GO)均已过。
- **capability**:已在 P-A.5 的 `_build-server.mjs` 单点加(避免 M4 双改漂移)。
- **notify seam(M1)**:post-connect 设 `manager.notify=makeNotify(server)`(over `server.server.notification({method:'notifications/claude/channel',params:{content,meta}})`,best-effort try/catch,仿 intercom `pushOne`);manager 透传 handle;默认 no-op。handle 惰性读 `manager.notify` 或在 `start()`(必在 connect 后)时取,不更早捕获(复核 M1 提示)。
- **per-handle opt-in(M2/m2)**:handle 加独立于 `keepAlive` 的 `emitPush` 标记(两轴正交:keepAlive 管看门狗豁免、emitPush 管推送)。`codex_start` 加 `push` param(默认取 `PUSH_NUDGES`);`start()` 接 `emitPush` 供内部传递;**`codex_delegate` 强制 `emitPush=false`**;driver 派发默认 false(除非 P-D0 判定落子代理)。
- **push 时机 + 内容 + debounce**:`handle._onEvent` gated by `emitPush`,`REQUIRES_ACTION`+`TURN_COMPLETED` 各一条 nudge,内容=`{handle,thread_id,reason,gate_id/action_type/prompt}` 无正文;debounce 按 `gate_id`/`reason` 粒度(handle 已 mint 稳定 `g<n>`,天然不吞同 turn 第二个 gate)。
- **配置/flag/边缘文档**:`PUSH_NUDGES` userConfig 默认 on(delegate 恒 no-op、无 flag 静默 no-op 故安全);启动需 `server:codex`;记录 B1 适用面 ~~+ CC 自更抹 flag 的 sticky-positive 脆弱~~ **(2026-07-11 推翻:「channel 脆弱 / sticky-positive」叙事已被 ADR-0001 否定——用户总是给 claude 打 channel 补丁、能力常驻,不据自更退化态设计;适用面收窄是路由墙,非「push 会丢」)**。
- **测试(M5 独立 oracle)**:真 McpServer(注册 capability)+ 捕获写出帧 fake transport,断言 JSON-RPC 帧 `method==='notifications/claude/channel'` 且**不抛** `assertNotificationCapability`(capability 缺失/方法名漂移被 $0 抓);`emitPush=false`(delegate)时零帧;notify 抛错不碰 buffer/poll;drift-guard 绿;broker 17 层+MA 保持绿。真机端到端已在 P-D0 会话验。

### P-E — 文档刷新 + 交叉审查 + 上下游同步(中,贯穿+收尾;#4 #5)

- **正式 spec+plan 落库**(执行首步):`claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md` + `docs/plans/…-plan.md`,含本 v2 全部设计 + 复审结论(record-not-adopted 记 v1 被否的点)。派对抗子代理复审 spec/plan 本身、闭环达共识再动代码。
- **新建 `plugins/codex-subagent/docs/ARCHITECTURE.md`**(补缺常驻活文档):三层生命周期+三张委派面+无孤儿拆除+看门狗+新 push 面(含 B1 适用面)+registry+测试分工。**`CHANGELOG.md`** 追里程碑。
- **README/ROADMAP**:工具表(codex_resume param)、push 章节+flag+适用面、Windows 留口、指针、Shipped/follow-up 对账。
- **上游 codex-broker**:README 第四张面段 + ADR-034 amendment(push seam 已实现+适用面、durable registry、Windows、resume 边缘实测)。
- **交叉审查(#4)**:每阶段边界派独立对抗 subagent 审(发现+修复方案两者)、闭环回同一审者确认;多件全落地后派一道**合并态全面收尾**审(跨件遗漏、docs/roadmap/记忆对账、drift-guard、集成接缝)。

## 执行纪律

- **TDD**(P-C/P-D 先写测试,回退-验非空证测真兜);**共享树**一律精确 pathspec `git add/commit -- <paths>`、绝不 `-A`/`-am`、绝不对 main 树 clean/restore/reset,我工作区(codex-subagent/codex-broker 已跟踪文件)现干净、与活跃 peer(memory/intercom 区)无重叠;**落绿即提交**(conventional commits);**源→vendor→drift-guard** 每改 9(或 10)文件跑 sync+selfcheck;**billed 已预授权**,P-B/P-D0 直接跑真机不降级成确认题。

## Verification

- **$0**:插件 `test-selfcheck.mjs`(drift-guard N 文件 byte-exact + boot smoke + orphan-sweep + 新 push-oracle tier);codex-broker `test-selfcheck.mjs`(17 层+新 label-registry/push tier)+ 相关 `scenarios/*-contract.mjs`。
- **billed 真机**:P-B resume 边缘+字段口径;P-D0 push 归属判定 + push 端到端。
- **回退-验非空**:P-C/P-D 关键测试 revert-red/restore-green 证非空。
- **合并态收尾**:全面收尾 subagent 核对 docs/roadmap/记忆/drift-guard/commit 声称与代码一致。

## 顺序与门控

P-A + P-A.5(防漂移前提)+ P-B(独立,兼探字段口径)先行 → P-C(registry,per-sid 文件、无锁)→ **P-D-spike + P-D0(最小 emit + push 归属真机判定,GO/NO-GO 杀关)**门控 → P-D(按判定收窄全套)→ P-E 贯穿+最终收尾。P-D 全套严格 gate 在 P-A.5、P-D0-GO 之后。每阶段独立可交付、独立对抗复审 + 闭环。

## 复审轨迹(record-not-adopted)

- v1 → 对抗复审否决直接进 exec:B1(push 误投)、M1(notify 构造注入)、M2(delegate 误发)、M3(registry 并发)、M4(双改点漂移)、M5(自洽绿测试)+ m1/m3。
- v2 → 闭环复核:B1/M1/M2/M5/m1/m3 AGREED-RESOLVED;M3 NOT-RESOLVED(引错进程内锁先例)+ N1(P-D0 自举环)+ N2(O_EXCL stranding)+ M4 需 DI 说明。
- v2.1 → 定点复核:N1/M4 AGREED-RESOLVED(M4 补 `{McpServer,z}` 注入袋 + shell re-export 1 参形态);M3 并发核心 RESOLVED,但揪出**清理策略矛盾**(死会话 registry 是 durable resume 的宝贵数据、绝不能按 host 死活 sweep)。
- v2.1-final(本版)→ 订正三处:P-C **保留期与 host 存活解耦**(不进 orphan sweep,staleness 仅 resume-miss/显式 prune/age-cap)+ 内存 Map 权威 write-through;P-A.5 补 M4 两条精修;P-D0 定 NO-GO 时 spike 留作 dormant no-op。复核者预批此三处方向 → **全部 AGREED-RESOLVED,可整体进 exec**。
