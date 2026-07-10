# Memory Index

## 用户偏好 / 工作方式

- [要「有意义的完整」](meaningful-complete-not-minimal.md) — 工作单元以「完整能用」为目标而非「最小能交付」；可拆基础/高级阶段但绝不为最小化砍掉让事情真正能用的部分
- [只认长远正确不认 ROI](long-term-correctness-over-roi.md) — 永远不拿成本/工作量/ROI 劝阻长远正确方向；可读性/一致性是独立目标轴；内部 ROI 更难自查；subagent 默认 ROI 裁定须主动推翻
- [方向明确就别停下来问](dont-stop-when-direction-clear.md) — 方向明确后别停下来问「做哪个 A/B/C」；只有破坏性操作/真 either-or/上下文不足才停，否则直接做下一项
- [无冲突就别无效等待](act-when-no-conflict.md) — 核实零重叠/无并发损坏风险=没有冲突=立即行动；别把邻居礼貌性「等我信号」当硬锁；git 有 index.lock 并发 fail-safe；反转先前「我 hold」承诺也没关系
- [真实后端 billed 已预批准](billed-real-backend-preapproved.md) — 用户长期总是允许用真上游/真后端跑 billed E2E/探针；直接跑不要问，judicious 即可；把已授权动作降级成确认题=错（2026-07-09 SB2 被纠正）
- [实现在主线+随时核验](main-thread-impl-subagent-verify.md) — 实现自己在主线做（紧控制）+随时拉 subagent 核验（密集独立层）；不必把实现外包；大阶段主线继续，上下文预算自己管
- [验脚本语法用 node --check 别 await import](syntax-check-not-await-import.md) — await import() 会执行模块顶层副作用（起 server/spawn/写文件）；纯语法校验用 node --check；跑任何脚本前先确认其副作用=共享树里等于动共享资源、跑前必协调；闯祸了精确剔污染+留备份+主动坦白请邻居独立核
- [JS/TS 尽量用 async/await](prefer-async-await.md) — JS/TS 优先 async/await 语法（非 .then/回调/为避异步而同步 createRequire）；有硬约束迫不可行时显式交用户裁定，别默默用同步替身
- [TaskOutput block 超时会返回原始 transcript 淹没上下文](taskoutput-block-returns-raw-transcript-on-timeout.md) — 续起的后台/SendMessage subagent 别用短超时 TaskOutput(block)：超时返回截断的原始 JSONL transcript（几千 token 内部消息）淹没主控上下文；用足够长超时让它完成（返回干净 summary）或干脆等 <task-notification> 完成通知；同步 Agent(run_in_background:false) 不受此影响、首选

## 核验 / review 纪律

- [完成/报告/实施前都要独立对抗复审](review-on-completion.md) — 完成/报告/实施前派独立对抗 subagent 复审达成共识；无条件（连翻译/改记忆这种琐碎也不跳）；发现与修复方案都要过，别在未复审方案上 ExitPlanMode
- [修全部比较点](fix-all-comparison-sites.md) — 归一化键/id 粒度类 bug 常在多处比较点复发，grep 全仓逐处修，别只修显眼那处；全仓配方→skill `intercom-sweep`
- [改名/删符号 grep 全仓全类型](rename-grep-all-surfaces.md) — 改名/删有名字符号波及非代码面（allowed-tools 白名单/persona/文档表/测试名串/manifest），逻辑复审系统性漏，声明完成前全仓全类型 grep 逐 hit triage；完整 how-to→skill `intercom-sweep`
- [通过/空/干净不自证](pass-null-clean-not-self-validating.md) — 下「失败/通过/无残留」结论前先确认检查真执行到目标（工具真跑没/oracle 验真属性没/扫全域没），否则绿灯是假象
- [self-consistent 需独立 oracle](self-consistent-needs-independent-oracle.md) — 自己两端共享的假设不能当判据（自测自洽也照绿）；wire/格式判据用独立 oracle；reviewer 修复建议照搬前自验；完整版→skill `intercom-test-discipline`
- [测行为不测模板文本](tests-behavior-not-template-text.md) — 测试断言行为/结构/接线，绝不对模板文案做全量字节不变断言；真·契约串与「派生产物==源」例外；示例→skill `intercom-test-discipline`
- [无 redis 验 redis-only 分支：DI-seam 注入 fake pump](test-redis-only-path-without-redis-di-seam.md) — 给工厂加 `opts.makePump` DI seam + 设 `redisEnabled:true` 让 redisOn() 真为 true→fake pump 成唯一交付通道、判别式验 fix；只证接线，RESP3 真 wire 仍需 redis-up CI（ADR-038 standing follow-up）
- [回退修复验测试非空](revert-fix-to-prove-test-non-vacuous.md) — 验回归/修复测试真兜 bug：把修复回退再跑，仍绿=空测（false confidence）；平台相关时序测试尤其常空；要 revert-red/restore-green 证据，优先确定性白盒 oracle；注释别夸大不复现的失败模式
- [BLOCKER 也要在真 runtime 验](verify-blocker-on-real-runtime-not-code-reading.md) — 对抗复审 BLOCKER 代码事实全对≠runtime 行为对；acp-adapter 战例：非空「built≠runs」冒烟翻了「裸拷 bundle 必抛 Native-not-found」假前提，因 bun createRequire.resolve 查全局缓存+auto-install（node 不会）；采纳决定架构的 subagent BLOCKER 前用真产物真 runtime 验一遍

## 记忆 / 文档元纪律

- [知识四面路由：docs/CLAUDE.md/memory/hook](knowledge-routing-docs-vs-memory.md) — 按性质选面:项目细节(描述/用法/架构/进度/尝试结论)→docs；命令式必守规则→CLAUDE.md(指令层 override、保证 fire；跨项目→用户级需授权、仅本仓库→项目级)；有召回价值的经验/参考/在途→memory；屡犯规则→机械 hook。每份完整内容只一面定居，其余留「索引+简介」指针(指针≠重复)
- [完成时更新文档](completion-updates-docs.md) — 任务完成时不只删过时 pending 记忆，还要把完成的机制更新进常驻活文档（ARCHITECTURE/README/索引），不留孤立 spec
- [写记忆：厚 body/薄索引/普适教训](memory-writing-rich-body-terse-index.md) — body 厚有故事弧/索引一行钩子/教训与 description 具体而普适去代号；规则类顶部放决策头，反复违反→机械强制别堆战例；简写须有共识，无共识自造简写（尤其中英生造混搭）是错误的、不如直接用有共识的英文；一条记忆被反复修补成拼接物时整体重写而非续打补丁、不丢有价值内容
- [边界主动提炼+维护既有库](distill-lessons-at-boundaries.md) — 边界（phase/会话/交接）主动提炼可复用经验并核验沉淀渠道；凡通用价值都可作记忆；既有库陈旧→修/近义→互链/冗余→删，读正文比对别凭钩子拍

## 多会话 / git / neighbors 协调

> **本组 git 协作纪律的命令级 how-to 已固化为配套 `git-commit-discipline` 插件的 `avoiding-shared-worktree-conflicts` skill**（filtered-patch 同文件 hunk 共存、partial stash、worktree→lock→pathspec 隔离阶梯；该插件同时提供 reactive PreToolUse guard hook + 本 skill，互为正反面，本仓库已不再自带 hook 脚本）——做并发编辑的 git 操作前优先用 Skill 工具调用它取配方；下列记忆只管「为什么 + 铁律」。

- [测试改 Redis 用测试前缀+清理](redis-test-namespace-isolation.md) — 手动验证/探测写 Redis 前设独立测试 namespace(`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…`)、事后清,勿污染真实命名空间(本会话曾往真 ns 写 fake-sid/verify-room 致 123 孤儿);契约测试套件自带隔离、不在此列;键前缀现 `intercom:{ns}:`
- [git 提交纪律(细粒度暂存+每阶段提交)](git-fine-grained-staging.md) — 一律 pathspec `git add/commit -- <paths>`、绝不 `git add -A`；清理用 `git stash push -u -- <你的文件>`(勿目录 pathspec/勿裸 `-u`，否则卷走同伴 WIP)；每个绿色阶段就提交、不堆 catch-all；多会话共享一个工作树/index；命令级配方与 2026-06-16 事故复盘见 `avoiding-shared-worktree-conflicts` skill
- [协调要带 expects_reply](neighbors-coordination-expects-reply.md) — 需要邻居确认才闭环时，发送带 `expects_reply: true`；裸消息会被吸收、不回
- [多会话 neighbors 协调闭环](multi-session-neighbors-coordination-loop.md) — 共享树多 agent：开工设状态/碰共享文件前预告区域确认不重叠/落绿即提交/同文件 filtered-patch（加固配方见 `avoiding-shared-worktree-conflicts` skill）/共享资源（输出目录/锁/外部）串行化/派生共享产物别人有未提交源时只提自己的源、不 rebuild 连产物一起提/交接确认归属（本仓库现已无 bundle，此条作通用原则保留）
- [收尾盘点按归属 triage](closeout-triage-by-ownership.md) — 收尾相（协调闭环的姊妹）：不信 channel 的 git 状态断言、用真 git（show author + list 活动锁区块）核；邻居把任务派给你≠归你，按 list 活动锁区块+commit author 判归属，不归你就 redirect 不 clobber；只提交暂存集纯净的自己文件
- [配置作用域：请求 vs 会话 vs 插件](config-scope-request-vs-session-vs-plugin.md) — 按谁决定给配置分层：per-action→请求参数，per-session→会话属性，统一策略→插件选项（通用原则；本项目审计已迁 lock/reply spec §5）
- [项目根 .mcp.json 路径变量](mcp-json-project-dir-default.md) — 项目根 .mcp.json 引用项目内脚本须用 `${CLAUDE_PROJECT_DIR:-.}/`，裸 `${CLAUDE_PROJECT_DIR}` 只在插件 .mcp.json 自动替换，否则 -32000 Connection closed
- [CC 插件运行时依赖加载](cc-plugin-runtime-deps.md) — 裸 ESM import 不走 NODE_PATH(须 createRequire.resolve+import(fileURL) shim)；bun 连 createRequire.resolve 也不认 NODE_PATH→双 runtime 改锚定 PLUGIN_DATA(探测+回落)；CLAUDE_PLUGIN_DATA 到达钩子且按插件共享；MCP 与 SessionStart 并发启动(竞态真,bootstrap 改主动确保者 ensureDepsReady 缺哨兵自己装、不赌钩子赢竞态)；**hooks command 里 ${user_config.X} 不回落 default→未设选项时钩子全废+会话隐身(本仓库真机根因)、未设选项不导出进程 env→runtime 选择改用 run-js.sh 探测包装(env 经非空+command -v 校验作可选覆盖、probe 是 default 唯一真源)而非 CC 变量展开**；bun test 兼容 node:test；钩子零第三方靠 vendor+懒加载
- [Bun 内置 Redis 客户端削启动](bun-native-redis-client.md) — 短命高频进程(钩子)启动真凶是加载 redis 客户端包(~78-160ms)非 connect(~18ms);Bun 内置 Bun.RedisClient 加载 0ms→每进程 ~96ms→~1ms、PostToolUse ~150-200ms→~40ms;唯一拦路 Bun pub/sub 无 pSubscribe(需者用 @redis/client、仅 server 侧 pump)；RESP3-vs-RESP2 形状以 node-redis 为 oracle 逐一归一(EXISTS 是数字别过度归一);无现成 shim、薄 shim 自写成零内部依赖 vendored 子目录待抽包
- [MCP 工具改完要重载才生效](mcp-tool-fix-needs-reload.md) — MCP server/钩子在会话启动时载入代码,同会话改了工具代码、运行中调用仍跑旧代码:既无法 dogfood 自己的修复,用「刚修的工具」去协调时用的也是旧逻辑(战例:修完 lock stranding 后用 lock 交接协调,邻居反被旧代码 strand);需可靠唤醒 idle 邻居别赌刚改的机制、用独立已验证的 send(wake:true)
- [铁律:绝不基于 channel 不可靠设计](never-design-around-channel-unreliability.md) — **反复违反过、须机械自查**:永不以「channel push 会丢」为前提加兜底/降级/双投对账/「poll 唯一权威」护栏;channel 可靠性由用户 patch 承担并开启,当可靠主通道设计即可;要写「怕丢/兜底/at-most-once/双投」且理由涉及 channel 可靠性时停——本条否定它；配套 [[channels-always-available-patched]]
- [channel 是可靠主通道（用户总是 patch）](channels-always-available-patched.md) — **2026-07-11 全面纠偏,旧框架整个倒置**:用户总是给 claude 打 channel 补丁→能力常驻、无需 flag、内联直驱下 push 几乎不丢(stdio pipe 可靠+能力已协商则确定性渲染)；`.catch()` 只因真断连触发(assertNotificationCapability 对 claude/channel 无 default 不 throw)、没 patch 时发送端照常 resolve→丢在**接收端** `_onnotification` 无 handler 静默 return(≠发了随机丢)；端到端 at-least-once(poll/cursor/hook 补投)；真正「push 到不了」只剩架构墙(idle 不唤醒/子代理路由)与自招瞬态(没重打补丁/钩子层死,查 transcript hook_success? + redis session:self)；历史 2026-06-25 事故真教训是 intercom 游标 bug(pump claim 进 cur 后 hook 只读 new 补投不到),非 channel 传输问题

## 项目知识 / 状态

- [WSL/Windows commit 耗尽致 VSCode 崩溃](wsl-windows-commit-exhaustion-crash.md) — 用户主机 XPU-2 上 VSCode/OneDrive 集体崩的根因是 Windows 虚拟内存(commit)耗尽,头号元凶 vmmemWSL(.wslconfig memory=200GB,被多 Claude 会话+22 remote-wsl exthost 顶满,占 209GB)+ 罗技 logioptionsplus 泄漏 54GB;查 Windows 事件日志 Event 2004(wevtutil 非 powershell)、WER、Crashpad;WSL 内 free -h 是崩溃后快照会骗人;修复=下调 .wslconfig memory + 治罗技泄漏

- **claude-remote-3rd 子项目相关记忆已迁入** [claude-remote-3rd/docs/memory/](../../claude-remote-3rd/docs/memory/)（bilingual-docs、cc-binary-extraction、merge-remote-control、third-party-rc-e2e、third-party-scope）——RC 桥/逆向/E2E 知识就近就地。

- [VSCode 扩展只渲染 MCP 工具卡片 OUT](vscode-mcp-toolcall-rendering.md) — 扩展按工具名前缀分派渲染器:`mcp__*` 走 `_1e`(写死 `renderInput(){return null}`、抹 IN 行只剩 OUT),内置 SendMessage 走 fallback `L1e`(完整基类)得 IN+OUT 双栏;插件逃不掉 `mcp__` 前缀→真双栏不可达;header 摘要从 DLt 白名单(message/channel/query/text…)挑入参→**MCP 工具入参命名落白名单才露内容**(故 send 入参 body 改名 message);全录见 exp/claude-vsc-ext report

- [http daemon 模式不成立(硬证据)](channel-over-http-and-ownership-modes.md) — CC 不给 HTTP MCP server 发会话身份(in-session 实测:只有传输层 mcp-session-id、无 CLAUDE_CODE_SESSION_ID),而 neighbors 身份全靠 process.env.CLAUDE_CODE_SESSION_ID(spawn-time 注入、一进程一身份)→ 共享 daemon 认不出连接归属、channel 推送无法路由;加 idle-wake 经 HTTP 也 NO → http daemon 架构上免谈。stdio per-session + 断开自退(挂 stdin end/close/error+transport.onclose→exit,防 WSL/init 孤儿累积)是唯一可行且正确架构

- [channel 自检探针（已实现·真机验收在途）](channel-self-probe-pending-acceptance.md) — 会话静默自知「channel 实时接收就绪」(SessionStart 落 selfprobe 标记→server arm-read+2s 轮询→pushSelfProbe 发正向 ⟦intercom:channel-ready⟧)已合入 main+645 测试全绿；**在途 TODO**:真机 render 验收 AC1-3+B1(/clear 进程语义)仍待交互式会话核验(headless -p 跑不了)；设计/机制见 spec/plan/ARCHITECTURE §8.1/ACCEPTANCE §8

- **已归档记忆**：landed/过时的短期项目记忆按归属归档、移出活跃召回（保留正文供溯源）——**intercom 专属的**入该插件 [plugins/intercom/docs/archive/memory/](../../plugins/intercom/docs/archive/memory/)（如 storage 抽象重构 landed，测试隔离内核已迁 intercom CONTRIBUTING §测试约定）；跨插件/仓库级的入 docs/archive/。

- [Task 子代理共享会话级 MCP server 进程](subagent-shares-session-mcp-server.md) — 实测:主会话与 Task 派生 subagent 同 instanceId/pid、共享进程内存 Map(subagent 读到主写入、整会话 1 个 server 进程,2/2 可复现)；含义:per-session 内存态可被 subagent 续用(codex-subagent §5 driver 面前提 YES、近零成本);不同 claude 会话间仍不共享；**push-routing 推论(2026-07-10 真机)**:一进程一 stdout 绑顶层→server `claude/channel` push 只落会话顶层、子代理触发的 push 也落顶层子代理收不到→channel-push 特性只对内联直驱有效、须据此收窄;详见 exp/mcp-shared-instance-probe/ + 各 channel 插件文档

- [unbun：Bun 单文件产物解剖工具](unbun-bun-sfx-toolkit.md) — tools/unbun/ 是解剖任意 `bun build --compile` 产物(claude 二进制)的 CLI(9 命令:extract/split/assets/layout/diff/rebuild + cc patch-loader-hook/run/introspect)；FINDINGS-phase0.md 逆出 Bun StandaloneModuleGraph 二进制格式(32B Offsets+52B 记录，跨 195/201/205 实测)、并纠正 exp README「48 字节 footer」误读(实为 ELF 段表)；helper 靠签名动态识别不硬编码名；做 bun/claude 二进制逆向先看它别重造
