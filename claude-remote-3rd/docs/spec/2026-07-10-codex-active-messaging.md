# Spec — codex-subagent:codex→Claude 主动发声(inline 带正文 push + 原生原语复用)

- 状态:**Draft v4(2026-07-11)** — brainstorming 定稿 + 多轮对抗复审(含 v4 合并态复审,3 MAJOR 已采纳:push×poll 双投游标修正、§5 回写补 model-facing 代码+叙事、default 改 `tagged` per-handle 可配)+ 最优性反思。**v4 重大简化:砍掉 message-tool relay MCP server**,改用 codex **原生原语**(agentMessage mid-turn push + request_user_input + sentinel 过滤),因二者已几乎填满问题空间、relay 属过度工程(反思 + 真码核验坐实,见 §3)。v3 的可靠性翻转(§2.0)保留。待用户终审。
- 关联:**[仓库级 ADR-0001 channel-push-reliability](../../../docs/decisions/0001-channel-push-reliability.md)(本 spec 可靠性模型的权威源——channel push 是可靠主通道,绝不基于其不可靠设计)**、[ADR-034 codex-mcp-face](../decisions/2026-07-04-codex-mcp-face.md)(**含 2026-07-10 amendment,本 spec 推翻其「push not the codex body」条款,见 §3**)、[§5 driver-face spec](2026-07-07-codex-driver-face.md)、[push+registry spec](2026-07-10-codex-subagent-push-registry.md)(**本 spec 修订其 §2.1/§3,见 §3**)、[插件 ROADMAP](../../../plugins/codex-subagent/ROADMAP.md)。
- 源在 `claude-remote-3rd/codex-broker/src`;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝。改行为落上游、`sync-core.mjs` 再生成。
- 调研依据:本轮 11 份 subagent 调研/复审(逆向 CC channel schema+渲染、codex-channel 现状、codex-core 原生 IO、intercom 总线、SUBAGENT.md、delegate-vs-subagent、message-tool 技术验证、ma-native ADR 对账、channel 可靠性彻查、合并态对抗复审、最优性反思、原生原语核验)。

## 1. Context / 为什么

第四张面(codex-subagent)当前 codex→Claude 只有**两条被动 PULL 路径**:`codex_poll` 拉 ring buffer,或 `codex_delegate` 阻塞拉完再返回。上一轮 push 只发 nudge(「去 poll」信号)、不搬正文。结果 main 会话内联直驱 codex 时要么盲目 poll、要么收 nudge 再多走一道 poll——**codex 无法「主动、实时地对 Claude 说话」**。

用户意图:让 main 会话与一个常驻 codex 做**低延迟双向交互**——codex 途中说的话能**实时把正文**送达 main 上下文,且 codex 能**主动发声**(而非只在 turn 边界被动被观察)。

**核心洞察(v4,反思 + 核验坐实)**:codex app-server **原生**已提供「主动发声」所需的事件与原语,插件大多已接线,**无需新造反向 MCP 通道**:
- **(a) 途中吐正文**:codex 一个 turn 内**多次**发 `item/completed(agentMessage)`,在 `turn/completed` 之前逐条到达(`stream_events_utils.rs:359` + turn loop 续跑);插件 `events.mjs:57` 已归一为 `EVENT.MESSAGE`、`handle.mjs` 已 buffer。缺的只是**把 push 触发点从「仅 TURN_COMPLETED」下沉到「每条 EVENT.MESSAGE 完成即 push」**(一处小改)。
- **(b) 问 + 答**:codex 原生 `item/tool/requestUserInput`(模型主动问、结构化 questions/options + 超时)已完整 wired(`protocol.mjs:32` → USER_INPUT gate → `codex_answer`),**但被 mode 门控——仅 Plan 模式可用**(`config_types.rs:648`)。
- **(c) 有向 fire-and-forget 通知**:原生无一等公民,用 **prompt sentinel**(`base_instructions` 约定 codex 输出 `⟦to-claude⟧ …`、push filter 只推带标记的 agentMessage)填,零新传输。

**本轮范围**:只做 codex→Claude **inline** 主动发声(per-session MCP 面,零 Redis,不越 ADR-034 拓扑边界)。Claude→codex 方向用现有 `codex_send`(turn/steer)。通道 ②(codex 作独立 intercom peer)、③(codex-driver 子代理增强)推迟(见 §3)。

**关键既定边界**(路由事实,非可靠性问题):push 只对**主会话内联直驱**有效——一进程一 stdout 绑会话顶层,Task 子代理无独立传输,故 push 落顶层、子代理收不到(ADR-034 amendment / ROADMAP,B1+P-D0 live-confirmed)。这是**路由墙**(子代理到不了),不是「push 会丢」。

## 2. 目标 / 验收标准

### 2.0 可靠性模型(地基,权威见 ADR-0001)

**channel push 是可靠的主通道。** 用户总是给 claude 打 channel 补丁,`notifications/claude/channel` 能力常驻(与 dev flag 无关);MCP notification 走 stdio pipe(可靠、背压不丢),能力已协商则内联直驱下 CC **确定性**渲染进会话上下文。因此:

- **push 直接把 codex 正文送达 main 上下文**,是内联交互的**主交付路径**,不是「不可靠加速副本」。
- **ring buffer + `codex_poll` 的定位是:非内联消费者的存储 + 架构墙兜底**,**不是**「因为 push 会丢的权威兜底」。服务:(a) 非内联驱动(`codex_poll` 直驱、`codex_delegate` 阻塞拉、`codex-driver` 子代理长轮询);(b) 断连重连 / 历史补取;(c) 子代理路由墙。
- **铁律**:**绝不**基于「channel push 可能丢」加兜底、降级、双投去重、「poll 才是唯一权威」之类护栏(ADR-0001,[[never-design-around-channel-unreliability]])。channel 可靠性由用户 patch 承担。

### 2.1 push 带正文 + 触发点下沉到 per-agentMessage(mid-turn)

- **push 默认携带 codex 正文**(`EVENT.MESSAGE` 完整 assistant 文本)。**可经插件配置 `PUSH_BODY`(默认 `true`)切回 nudge-only**(`false` = 只推信号)。
- **触发点下沉(核心,达成「途中实时发声」)**:push 触发从「仅 `TURN_COMPLETED` / gate」下沉到 **每条 `EVENT.MESSAGE`(agentMessage item)完成即 push**(`handle.mjs` `_onEvent` 一处改)。这样 codex 边干活边说的每句话都实时进 main,而非攒到 turn 末。粒度是「每句/每条完成态」(非 `MESSAGE_DELTA` 逐 token);compaction 走 `contextCompaction` 不误触;天然保序。**触发条件严格限 `item.type==="agentMessage"` 的 `EVENT.MESSAGE`**(`events.mjs:57`),故 review / compact turn 产出的非-agentMessage item 不会误触发正文 push(AC-push-2 附带断言:喂一个含非-agentMessage item 的序列,该 item 不触发 body-push)。
- **codex 正文照常入 ring buffer**(既有行为):供**非 push 消费者**(poll 直驱 / delegate / driver 子代理 / 断连重连)取到。**push 送达即推进该 inline handle 的投递水位(修正 MAJOR-1 双投)**:一条 MESSAGE 经 push **完整**送达内联消费者后,推进 handle 的 `deliveredSeq` 越过它,使随后为**答 gate / 取 lifecycle** 而 `codex_poll` 时**不再把已 push 的正文重投**给同一个内联消费者(内联 handle 只有一个消费者=主会话,它既收 push 又须 poll,故 push 与 poll 必须共享同一投递水位,否则双投污染上下文)。**例外:被 `PUSH_BODY_MAX` 截断的 push 故意不推进水位**——留给后续 poll 补全整条(截断时的重投是意图,非缺陷)。push=false 的 handle(delegate 等)水位只由 poll 推进,不变。
- **meta 值必须 string 化(wire 正确性,非可靠性护栏)**:`notifications/claude/channel` 的 meta 字段发送前 `String(...)`。CC 通知 params schema 形状 = `{content:string, meta:record(string,string).optional}`(真 bundle 实证,以 shape + `setNotificationHandler` 注册点定位,不 pin build-specific minified 标识符/版本号);发数字 → CC zod parse 失败 → 整条通知格式非法。
- **push body 大小上限(上下文预算,非可靠性)**:`content` 截断到 `PUSH_BODY_MAX`(插件选项,默认如 2KB)+ 尾注「…(truncated, codex_poll for full)」;截断的 MESSAGE 不推进 `deliveredSeq`(上一条),故 poll 能补全量。
- **AC-push-1(独立 oracle)**:内联直驱、`emitPush=true`、`PUSH_BODY=true`,codex 在 turn **中途**产出一条 agentMessage 时即发一帧 `notifications/claude/channel`(不等 turn 完成),`content` 含(截断后)正文。断言用**独立 oracle**:发出帧喂 CC 真实通知 zod schema(从 ref bundle 提取、以注册点定位)校验通过(证 wire 格式合规,尤其 meta 全 string)。
- **AC-push-2**:一个含 N 条 agentMessage 的 turn 触发 N 次 push(证下沉生效),而非 1 次;`PUSH_BODY=false` 时退化为 nudge(无正文,回归保护)。
- **AC-push-3(双投修正,确定性白盒)**:一条**未截断**的 MESSAGE 经 push 送达内联 handle 后,随后 `codex_poll` **不再重投**该条给同一 handle(断言 push 推进了 `deliveredSeq`);而被 `PUSH_BODY_MAX` **截断**的 MESSAGE,poll 仍能取到其全量(断言截断者不推进水位)。push=false 的 handle 行为不变(poll 交付全部)。

### 2.2 push_filter 谓词(取代「两模式」)

原 v3 的 every-turn / gate+message「两模式」本质只是「哪些 agentMessage 被 push」一个过滤维度,降格为 `codex_start` 的 `push_filter` 谓词(与既有 `PUSH_BODY`/per-handle `push` 连续,非独立模式)。**per-handle 可配置:发起方每次 `codex_start` 按当次意图显式选**(配置作用域 = per-action/per-handle,[[config-scope-request-vs-session-vs-plugin]]);不指定时用默认 `tagged`(安静兜底)。

| `push_filter` | push 哪些 | 场景 |
|---|---|---|
| `all` | 每条 agentMessage 正文(§2.1 下沉)+ gate | 让 Claude 旁观 codex 全程、随时插话(最吵,发起方主动选) |
| `tagged`(默认) | 只推带 sentinel `⟦to-claude⟧` 标记的 agentMessage + gate | codex 自主干活、只在**有意对监督者说**时打扰(有向 fire-and-forget,见 §2.3(c));无 sentinel 约定时等价 `gated-only` |
| `gated-only` | 只 gate 触发 push | 最安静;正文全走 poll |

- gate 始终推 nudge(**gate push 恒不带 body**——gate 无 assistant 正文),不受 `push_filter` 影响。
- **默认 `tagged`(而非 `all`)的理由(MAJOR-3)**:`all` + `PUSH_BODY=true` 会让 codex 每句 mid-turn 正文都刷进主上下文(context 预算 + 现有 push 用户升级后行为静默突变)。默认取安静的 `tagged`,把「旁观全程」的吵闹留给发起方**显式**选 `all`。**升级迁移**:现有开 `PUSH_NUDGES` 的 handle 缺省走 `tagged`≈原 gate/turn nudge 行为,不静默突变为狂刷。
- **AC-filter-1**:`all` 时每条 agentMessage 触发 push;`tagged` 时只有带 `⟦to-claude⟧` 的触发;`gated-only`(及 `tagged` 无 sentinel 约定时)agentMessage 不触发、仅 gate 触发。用确定性白盒(喂合成 EVENT.MESSAGE 序列断言 push 次数/内容),非仅真机。
- **AC-filter-2(`all` 高条数,MAJOR-3)**:`all` 模式下一个含大量 agentMessage 的 turn,push 条数 = agentMessage 条数(spec **不**加隐式条数上限/合并——`all` 的吵是发起方主动选的特性;若发起方要限流,选 `tagged`/`gated-only`)。断言 N 条 → N 次 push,不静默吞。

### 2.3 原生原语:问答(request_user_input)+ 有向通知(sentinel)

**(b) 问 + 答 = 复用原生 `request_user_input`(核心必做,mode-unlock 待接线)**:
- 现状:`item/tool/requestUserInput`(codex 模型主动问、结构化 questions/options + `auto_resolution_ms` 超时)已完整接线(`protocol.mjs:32` → `events.mjs` USER_INPUT gate → `handle.mjs` projectSchema → `codex_answer` resolveGate)。这就是「codex 主动问 Claude、Claude 结构化答」的规范原语,**无需新造**。
- **门控约束**:仅 Plan 模式对模型可用(`config_types.rs:648` `allows_request_user_input()`=`matches!(Plan)`;`DefaultModeRequestUserInput` feature 默认关);普通 execute 模式运行时拒(`request_user_input.rs:59` 两道门:root-thread + mode-in-available_modes)。且仅 root thread 可用。
- **必做:解锁「既能干活(execute)又能主动问」——零牺牲路径已坐实**。问答是用户明确核心场景(2026-07-11)。解锁 = **开 `DefaultModeRequestUserInput` feature 让 Default(execute)模式直接支持 request_user_input**,**零牺牲 execute 能力**(codex 自测坐实 `request_user_input.rs:453` `..._round_trip_in_default_mode_with_feature`)。关键前提:Plan 模式的「只读」是**提示词软约束**(`plan.md` 劝阻),apply_patch/exec 工具在 Default/Plan 都注册无 mode 硬门(`spec_plan.rs:654,761`)——故 Default+feature 保留全部干活能力。
- **接线(无需改插件代码)**:`codex_start` 已暴露的 `config` 参透传点分键即可,覆盖链路已验证(`config`→`config_manager.rs:233` cli_overrides→`[features]` flatten→`set_enabled`):
  ```json
  { "config": { "features.default_mode_request_user_input": true } }
  ```
  插件默认从不发 `collaboration_mode` → codex 用 `ModeKind::Default` 缺省;`tools.experimental_request_user_input.enabled` 缺省已 true 可不设。root-thread 门不挡(插件驱动的是外部根线程,`is_non_root_agent()`=false;codex 内部 SubAgent 才被挡)。
- **不采纳**:per-turn 切 Plan 问答(Plan turn 软牺牲执行 + sticky 切回记账 + 行为切换,劣于 feature 路径);fork 改 `allows_request_user_input` 源码(需重编 codex)。
- **AC-msg-b0(P3 $0 白盒)**:`codex_start({config:{"features.default_mode_request_user_input":true}})` 后,`buildThreadOptions` 产出的 `thread/start` 参数里 config 含该点分键(证插件透传落地,与 billed 真机解耦)。
- **AC-msg-b(P3 真机 billed gate)**:codex_start 带该 config 后,真机 billed 探针——codex 在**同一会话既能改文件/跑命令、又能主动触发 request_user_input** 且 `codex_answer` 结构化回得通(问答与干活并存)。这条坐实唯一的 unproven(root-thread 门端到端)。

**(c) 有向 fire-and-forget 通知 = prompt sentinel**:
- 机制:`codex_start` 的 `base_instructions`(现成一等参,`tools.mjs:35`/`manager.mjs:790`)约定「想明确对监督 Claude 说话时,该句以 `⟦to-claude⟧` 起头」;`push_filter=tagged` 时 push filter 只推带该标记的 `EVENT.MESSAGE`(`events.mjs:142` `extractText` 取文本判定)。
- **性质诚实标注**:借用 agentMessage 这条**无向 wire**,定向性靠**软约定**合成——可靠性取决于 codex 遵守 base_instructions(依模型),不是硬结构化工具调用。这是砍掉 relay 硬工具后**唯一**降级点(反思 + 用户已接受此权衡)。fire-and-forget、不阻塞 codex turn(agentMessage 不暂停 turn)。
- **AC-msg-c**:`push_filter=tagged` + base_instructions 含 sentinel 约定,codex 输出 `⟦to-claude⟧ X` → 只有该条被 push;无标记的 agentMessage 不 push(确定性白盒:合成两条 EVENT.MESSAGE 断言)。
- **sentinel 匹配须健壮(审计建议)**:用 **trim 后 exact-prefix** 判定,别用可能被 codex 引用该标记时误触发的松散子串/正则。
- **standing 待验**:真机核一次 agentMessage raw item 是否**真无**任何结构化 metadata/recipient 字段(从协议看是无——agentMessage 是无类型助手文本)。**若未来 codex 给 agentMessage 加了结构化 recipient 字段,应优先于文本 sentinel**(结构化硬字段 > 提示词软约定)。

> **库借力 follow-up(battle-tested-over-hand-rolled 审计 2026-07-11,均条件触发、本轮不做,登记防丢)**:
> - **`write-file-atomic`**(npm,补 fsync durability):durable registry(§2.1 引的 push-registry §2.2)现用手搓 `temp+rename` 无 fsync。因 registry 是 best-effort cache(内存 Map 权威、resume-miss 已 handled),durability 价值低——**仅当**未来文件升为权威或真机见 torn-file 再引入(届时纳入 vendored 拷贝 + drift-guard)。
> - **`AbortSignal.timeout()`**(原生零依赖,收敛 promise-timeout 竞速):全仓约 4 处手搓 promise+超时竞速(handle/connection/transport);当前 5 行 idiom 够用,若继续增多再收敛一次。
> - 审计总判断:v4 已充分践行 battle-tested-over-hand-rolled(砍 relay+crypto-token、复用 codex 原生原语、②复用 intercom 库);其余手搓(ring buffer/游标/watchdog 状态机/sentinel)是语义特化或平凡逻辑,无库能更优。**Redis 属推迟的②(codex 作 intercom peer,复用 codex-broker Redis daemon),非 v4 范围**(ADR-034 零-Redis 拓扑刻意排除;registry 用 Redis 是反简化——指针与 rollout 文件须同 CODEX_HOME 域)。

### 2.4 四旋钮组合

| 旋钮 | 层级 | 语义 |
|---|---|---|
| `PUSH_NUDGES`(既有) | 插件全局 | 是否启用 push(总开关) |
| per-handle `push`(既有) | handle | 覆盖全局,该 handle 是否 push(`codex_delegate` 恒 false) |
| `PUSH_BODY`(新) | 插件 | push 时是否带 body(仅约束含 body 的 push) |
| `push_filter`(新) | handle | 哪些 agentMessage 触发 push:`all` / `tagged` / `gated-only` |

组合语义:`push=false`(如 delegate)关该 handle 全部 push,内容仍走 buffer/poll。`gated-only` = agentMessage 不 push、仅 gate。`tagged` 依赖 base_instructions 有 sentinel 约定(否则等价 gated-only)。`PUSH_BODY=false` 时任何 body-push 退化 nudge。无 dead combo。

### 2.5 生命周期与预授权

- **常驻 handle**:内联交互用 `keep_alive:true` handle,豁免 watchdog idle-reap(`codex_send` 已是「向常驻 handle 异步注入」原语)。
- **gate 兜底不豁免 keep_alive**(现有 `handle.mjs`):常驻 handle 无人照看撞 gate,watchdog 15min 后 reject+interrupt。→ 交互场景预授权(`approval_policy:never`+紧 sandbox)避免 gate,或保证 main 及时 answer。注:若做问答增强(§2.3b),request_user_input 也是一种 gate,须有人及时 `codex_answer`。
- **AC-life-1**:keep_alive 常驻 handle 可长期等待 codex 主动发声而不被 idle-reap。

## 3. 修订既有决策(overturn-with-rationale)+ 推迟项

本 spec **推翻两处已决决策**(定稿前显式声明):
1. **push+registry spec §3 第 42 行「push 搬运 codex 正文 —— 否」** + **§2.1「push=nudge、无 codex 正文」**。
2. **ADR-034 2026-07-10 amendment 的「emits wake-nudges, **not the codex body** — poll still carries the payload」条款**。

**推翻理由(基于 ADR-0001 的正确可靠性模型)**:当时顾虑「双投 / 污染 / channel at-most-once 丢失」。而:channel at-most-once 丢失**前提已否定**(ADR-0001,channel 可靠);双投——push 是内联主交付、内联消费者不再对同内容重复 poll,无常态双投;污染——内联下正文进 main 上下文正是意图,`PUSH_BODY=false` 尊重反例、`PUSH_BODY_MAX` 截断防炸。

**record-not-adopted(含本轮砍掉的 relay,推迟而非删,保完整设计上下文)**:

- **message-tool relay MCP server(v2/v3 的 §2.3,本轮砍掉)** — **被「复用 codex 原生 agentMessage(mid-turn push)+ request_user_input + sentinel」取代**,因后者零新增传输/路由/孤儿进程。relay 曾设计的完整上下文(http 首选进程内 server、per-thread url-path routeKey 身份路由、source/target、orphan-sweep、刷屏 cap)保留存档于本条 + git 历史(spec 提交 05f1ba7/2a3240a),供**未来重估**:**仅当**真机证明 sentinel 软约定不可靠、且「硬工具级、定向、fire-and-forget、不阻塞 turn」的通知被证为高频刚需时,relay 才是有据补强(poc-first,不为「可能需要」预造重机器)。relay 唯一独占价值 = 硬 affordance(模型郑重调工具 vs 记得加前缀);但「要回答」的硬 affordance 已由原生 request_user_input 提供,纯通知的硬 affordance 需求弱。
- **push 正文「总是带」(不可配置)** — 否;保留 `PUSH_BODY`。
- **v3 的 seq 双投对账 / relay routeKey 身份路由** — 随 relay 一起撤回(动机不再存在)。
- **request_user_input 的 mode-unlock** — **必做**(问答是用户明确核心场景,2026-07-11);唯一开放的是「哪条零牺牲解锁路径」(§2.3b 的 a/b/c,待代价调研定),不是「做不做」。
- **通道 ②(codex 作独立 intercom peer)** — 推迟。大半已由 codex-broker 现存 intercom-peer 面实现(`src/bus/intercom.mjs` 合成 sid/别名/beat<45s/inbox);未来复用该 daemon、不往零-Redis MCP 面塞(ADR-034 拓扑边界)。**未来做时其 http 面身份路由应随 [[ma-api 用户备忘]] 的「透传真实可追踪 id」方向**(非照抄 ma S4/S5 自铸 token)。
- **通道 ③(codex-driver 子代理增强)** — 推迟。子代理收 codex 只能长轮询(路由墙:外部进程写不进 subagent `pendingMessages`,逆向确证);driver↔main 经内置 `SendMessage` 双向;Task 默认后台使多 codex 并发可行。**反思提示**:③ 里「driver 用原生 request_user_input 作双向」半条零新增传输、比造新原语更该优先,未来做 ③ 时纳入。

## 4. 约束与既定边界

1. **适用面仅内联直驱(路由事实)**:push 落会话顶层,子代理/delegate 收不到 push(ADR-034 amendment / ROADMAP,B1+P-D0 live)。路由墙,非「push 会丢」;非内联消费者走 buffer/poll。
2. **channel 是可靠主通道(非脆弱)**:用户总是 patch(ADR-0001,[[channels-always-available-patched]])。**绝不基于「channel 会丢」设计护栏**([[never-design-around-channel-unreliability]])。真正「push 到不了」仅路由墙(idle/子代理)+ 自招瞬态(没重打补丁/钩子层死),均非本设计要防的风险。
3. **request_user_input 解锁零牺牲**:开 `DefaultModeRequestUserInput` feature(经 `codex_start` config 点分键)使 Default(execute)模式直接支持问答,保留全部 execute 能力(§2.3b,codex 自测坐实)。Plan 模式的只读是提示词软约束、非工具硬门。root-thread 门不挡插件线程。
4. **sentinel 是软约定**:`tagged` 过滤的定向性靠模型遵守 base_instructions,非硬保证(§2.3c)——砍 relay 硬工具的唯一降级,用户已接受。
5. **meta 全 string(wire 正确性)**:一切 `notifications/claude/channel` 的 meta 值发送前 String 化(§2.1)。
6. **gate 兜底不豁免 keep_alive**:见 §2.5。
7. **双驱动骨架都保留**(delegate + driver 互补,不在本轮改)。

## 5. 分阶段与收尾

- **P1 — push 带正文 + 触发下沉 per-agentMessage(mid-turn)+ PUSH_BODY + string-meta + 截断**(§2.1):最贴现有 push 雏形。独立 oracle(CC 真 zod schema)验 wire。independent,先行、核心。
- **P2 — push_filter 谓词(all/tagged/gated-only)+ sentinel 约定**(§2.2 + §2.3c):依赖 P1;sentinel 走 base_instructions,零传输。确定性白盒验过滤。
- **P3 — request_user_input feature-unlock(核心必做,问答)**(§2.3b):`codex_start` config 透传 `features.default_mode_request_user_input=true`,使 codex 在 **execute 场景(能改文件/跑命令)下仍能主动问 Claude**,**零牺牲干活能力**(codex 自测坐实,无需改插件代码)。**AC-msg-b 真机 billed gate:问答与干活并存**(同时坐实 root-thread 门端到端)。P1/P2/P3 均本轮必做,非可选。
- **收尾回写(completion-updates-docs)**:
  - push+registry spec §2.1/§3 **+ 其配套 [push-registry plan](../plans/2026-07-10-codex-subagent-push-registry-plan.md) 的同类「at-most-once/脆弱」表述**(合并态复审 M2:ADR-0001 要求 plan 随 spec 一并对齐);**+ true-up 其 spec 状态行 item ②(P-D0 已 live-confirmed 却仍标待验收=stale)**;**样式为 annotate(superseded/amended-by banner 指向本 spec)、保留正文不就地重写**(遵仓库归档纪律)。
  - **ADR-034 amendment**「not the codex body」条款 amend。
  - **model-facing 代码描述(MAJOR-2,P1 后当场变假,必修)**:`tools.mjs` 两份(上游 `codex-broker/src/mcp/tools.mjs` + vendored `plugins/codex-subagent/mcp/tools.mjs`)里 `push` 参数描述写死的 "a short 'go codex_poll' prompt, **never the codex body**",P1 携正文后对模型变假、误导驱动姿态——须随 `push_filter`/`PUSH_BODY` 一并重写。
  - **codex-subagent 活文档叙事对齐(MAJOR-2,非仅加选项)**:`docs/ARCHITECTURE.md` §push(约 lines 40-45)的「push 是 best-effort 加速层」「规避 channel at-most-once 丢失」「**push 永远是加速层、非可靠通道**」「不搬 codex 正文」+ `README.md`(约 line 33/92)的同类叙事,均是 ADR-0001 正面推翻的措辞,须按「push 是可靠主通道;buffer/poll 服务非 push 消费者与路由墙」重写,而非仅追加新选项。
  - **插件 `README.md`**(`codex_start` 的 `push_filter` + `PUSH_BODY`/`PUSH_BODY_MAX` 选项;若做 P3 则 `collaboration_mode`)。
  - **上游 `codex-broker/README.md`** + **`skills/driving-codex-subagent/SKILL.md`**(agentMessage 主动发声 + push_filter + sentinel 约定改变驱动姿态)。
  - **`CHANGELOG.md` / ROADMAP**。
  - ②③ 入 deferred roadmap 保留设计上下文。

详见配套 plan(待写)。
