# Memory Index

## 用户偏好 / 工作方式

- [中文语言规范](chinese-language-convention.md) — 面向用户的回复一律中文（绝不日语）；自建/改的记忆正文与 description 也用中文，slug 保 kebab-ASCII，不擅改邻居的英文记忆；中文散文标点用全角、`+``=` 与代码保半角
- [拒绝无意义硬折行](no-meaningless-line-wrapping.md) — 用户极度厌恶为列宽硬折行；散文/注释/文档/记忆一段一行，靠软换行
- [要「有意义的完整」](meaningful-complete-not-minimal.md) — 工作单元以「完整能用」为目标而非「最小能交付」；可拆基础/高级阶段但绝不为最小化砍掉让事情真正能用的部分
- [只认长远正确不认 ROI](long-term-correctness-over-roi.md) — 永远不拿成本/工作量/ROI 劝阻长远正确方向；可读性/一致性是独立目标轴；内部 ROI 更难自查；subagent 默认 ROI 裁定须主动推翻
- [方向明确就别停下来问](dont-stop-when-direction-clear.md) — 方向明确后别停下来问「做哪个 A/B/C」；只有破坏性操作/真 either-or/上下文不足才停，否则直接做下一项
- [无冲突就别无效等待](act-when-no-conflict.md) — 核实零重叠/无并发损坏风险=没有冲突=立即行动；别把邻居礼貌性「等我信号」当硬锁；git 有 index.lock 并发 fail-safe；反转先前「我 hold」承诺也没关系
- [实现在主线+随时核验](main-thread-impl-subagent-verify.md) — 实现自己在主线做（紧控制）+随时拉 subagent 核验（密集独立层）；不必把实现外包；大阶段主线继续，上下文预算自己管
- [验脚本语法用 node --check 别 await import](syntax-check-not-await-import.md) — await import() 会执行模块顶层副作用（起 server/spawn/写文件）；纯语法校验用 node --check；跑任何脚本前先确认其副作用=共享树里等于动共享资源、跑前必协调；闯祸了精确剔污染+留备份+主动坦白请邻居独立核
- [JS/TS 尽量用 async/await](prefer-async-await.md) — JS/TS 优先 async/await 语法（非 .then/回调/为避异步而同步 createRequire）；有硬约束迫不可行时显式交用户裁定，别默默用同步替身

## 核验 / review 纪律

- [完成/报告/实施前都要独立对抗复审](review-on-completion.md) — 完成/报告/实施前派独立对抗 subagent 复审达成共识；无条件（连翻译/改记忆这种琐碎也不跳）；发现与修复方案都要过，别在未复审方案上 ExitPlanMode
- [修全部比较点](fix-all-comparison-sites.md) — 归一化键/id 粒度类 bug 常在多处比较点复发，grep 全仓逐处修，别只修显眼那处
- [改名/删符号 grep 全仓全类型](rename-grep-all-surfaces.md) — 重命名/删一个有名字的符号（尤其 MCP 工具名）波及非代码面（allowed-tools 白名单=能力门/persona/文档表/测试名串/注释/json）；逻辑导向对抗复审系统性漏掉（本会话 read→query 咬了 4 次）；收尾强制对该符号 grep **`.` 仓库根**（非枚举子目录，否则漏根级 README/CHANGELOG）、全类型、逐 hit triage（改名目标 vs 同形 read(id)/readJson/unread vs 历史档案保留）
- [通过/空/干净不自证](pass-null-clean-not-self-validating.md) — 下「失败/通过/无残留」结论前先确认检查真执行到目标（工具真跑没/oracle 验真属性没/扫全域没），否则绿灯是假象
- [self-consistent 需独立 oracle](self-consistent-needs-independent-oracle.md) — 自己两端共享的假设不能当判据（自测自洽也照绿）；wire/格式判据用独立 oracle（协议语义/参考实现/真对端）；reviewer 修复建议照搬前也要自验
- [测行为不测模板文本](tests-behavior-not-template-text.md) — 测试断言行为/结构/接线（回执含解析出的发方+收件方+`id=`、报错判路径/类别用稳定子串、行格式只钉骨架 `[#…→…]`/`↩#`、分支可辨），绝不对面向用户/agent 的模板文案做「全量字节不变」常驻测试；文本须能自由改，byte 保持只靠重构期 throwaway diff；真·契约串与「派生产物==源」一致性断言例外

## 记忆 / 文档元纪律

- [知识四面路由：docs/CLAUDE.md/memory/hook](knowledge-routing-docs-vs-memory.md) — 按性质选面:项目细节(描述/用法/架构/进度/尝试结论)→docs；命令式必守规则→CLAUDE.md(指令层 override、保证 fire；跨项目→用户级需授权、仅本仓库→项目级)；有召回价值的经验/参考/在途→memory；屡犯规则→机械 hook。每份完整内容只一面定居，其余留「索引+简介」指针(指针≠重复)
- [完成时更新文档](completion-updates-docs.md) — 任务完成时不只删过时 pending 记忆，还要把完成的机制更新进常驻活文档（ARCHITECTURE/README/索引），不留孤立 spec
- [写记忆：厚 body/薄索引/普适教训](memory-writing-rich-body-terse-index.md) — body 厚有故事弧/索引一行钩子/教训与 description 具体而普适去代号；规则类顶部放决策头，反复违反→机械强制别堆战例；简写须有共识，无共识自造简写（尤其中英生造混搭）是错误的、不如直接用有共识的英文；一条记忆被反复修补成拼接物时整体重写而非续打补丁、不丢有价值内容
- [边界主动提炼+维护既有库](distill-lessons-at-boundaries.md) — 边界（phase/会话/交接）主动提炼可复用经验并核验沉淀渠道；凡通用价值都可作记忆；既有库陈旧→修/近义→互链/冗余→删，读正文比对别凭钩子拍

## 多会话 / git / neighbors 协调

> **本组 git 协作纪律的命令级 how-to 已固化为配套 `git-commit-discipline` 插件的 `avoiding-shared-worktree-conflicts` skill**（filtered-patch 同文件 hunk 共存、partial stash、worktree→lock→pathspec 隔离阶梯；与本仓库 `scripts/hooks/git-discipline-guard.mjs` 同源）——做并发编辑的 git 操作前优先用 Skill 工具调用它取配方；下列记忆只管「为什么 + 铁律」。

- [测试改 Redis 用测试前缀+清理](redis-test-namespace-isolation.md) — 手动验证/探测写 Redis 前设独立测试 namespace(`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…`)、事后清,勿污染真实命名空间(本会话曾往真 ns 写 fake-sid/verify-room 致 123 孤儿);契约测试套件自带隔离、不在此列;键前缀现 `intercom:{ns}:`
- [细粒度 git 暂存](git-fine-grained-staging.md) — 一律 pathspec `git add/commit -- <paths>`，绝不 `git add -A`；清理用 `git stash push -u -- <你的文件>`(勿目录 pathspec/勿裸 `-u`，否则卷走同伴 WIP)；多会话共享一个工作树/index；命令级配方见 `avoiding-shared-worktree-conflicts` skill
- [每阶段就提交](git-commit-per-stage.md) — 每完成一个阶段任务就 git commit；conventional commits；不堆 catch-all；隔离粒度仍按 fine-grained-staging
- [协调要带 expects_reply](neighbors-coordination-expects-reply.md) — 需要邻居确认才闭环时，发送带 `expects_reply: true`；裸消息会被吸收、不回
- [多会话 neighbors 协调闭环](multi-session-neighbors-coordination-loop.md) — 共享树多 agent：开工设状态/碰共享文件前预告区域确认不重叠/落绿即提交/同文件 filtered-patch（加固配方见 `avoiding-shared-worktree-conflicts` skill）/共享资源（输出目录/锁/外部）串行化/派生共享产物别人有未提交源时只提自己的源、不 rebuild 连产物一起提/交接确认归属（本仓库现已无 bundle，此条作通用原则保留）
- [收尾盘点按归属 triage](closeout-triage-by-ownership.md) — 收尾相（协调闭环的姊妹）：不信 channel 的 git 状态断言、用真 git（show author + list 活动锁区块）核；邻居把任务派给你≠归你，按 list 活动锁区块+commit author 判归属，不归你就 redirect 不 clobber；只提交暂存集纯净的自己文件
- [channel 推送恒可用（已打补丁）](channels-always-available-patched.md) — 用户给 CC 打了补丁，claude/channel 推送恒落地；本环境别再纠结 allowlist/flag 门控
- [配置作用域：请求 vs 会话 vs 插件](config-scope-request-vs-session-vs-plugin.md) — 按谁决定给配置分层：per-action→请求参数，per-session→会话属性，统一策略→插件选项（通用原则；本项目审计已迁 lock/reply spec §5）
- [项目根 .mcp.json 路径变量](mcp-json-project-dir-default.md) — 项目根 .mcp.json 引用项目内脚本须用 `${CLAUDE_PROJECT_DIR:-.}/`，裸 `${CLAUDE_PROJECT_DIR}` 只在插件 .mcp.json 自动替换，否则 -32000 Connection closed
- [CC 插件运行时依赖加载](cc-plugin-runtime-deps.md) — 裸 ESM import 不走 NODE_PATH(须 createRequire.resolve+import(fileURL) shim)；bun 连 createRequire.resolve 也不认 NODE_PATH→双 runtime 改锚定 PLUGIN_DATA(探测+回落)；CLAUDE_PLUGIN_DATA 到达钩子且按插件共享；MCP 与 SessionStart 并发启动(竞态真,bootstrap 改主动确保者 ensureDepsReady 缺哨兵自己装、不赌钩子赢竞态)；${user_config.RUNTIME} 可用于 command 字段选运行时；bun test 兼容 node:test；钩子零第三方靠 vendor+懒加载
- [Bun 内置 Redis 客户端削启动](bun-native-redis-client.md) — 短命高频进程(钩子)启动真凶是加载 redis 客户端包(~78-160ms)非 connect(~18ms);Bun 内置 Bun.RedisClient 加载 0ms→每进程 ~96ms→~1ms、PostToolUse ~150-200ms→~40ms;唯一拦路 Bun pub/sub 无 pSubscribe(需者用 @redis/client、仅 server 侧 pump)；RESP3-vs-RESP2 形状以 node-redis 为 oracle 逐一归一(EXISTS 是数字别过度归一);无现成 shim、薄 shim 自写成零内部依赖 vendored 子目录待抽包
- [MCP 工具改完要重载才生效](mcp-tool-fix-needs-reload.md) — MCP server/钩子在会话启动时载入代码,同会话改了工具代码、运行中调用仍跑旧代码:既无法 dogfood 自己的修复,用「刚修的工具」去协调时用的也是旧逻辑(战例:修完 lock stranding 后用 lock 交接协调,邻居反被旧代码 strand);需可靠唤醒 idle 邻居别赌刚改的机制、用独立已验证的 send(wake:true)
- [channel「恒落地」是脆弱前提（已被自更打脸）](channels-always-available-patched.md) — CC 自动更新会抹掉补丁；2026-06-25 实证 2.1.181 无 flag→channel wake 失效、wake:true 私信被 pump claim 进 cur 后双轨都补投不到；依赖前先核验 ps+redis+看 peer 真醒没

## 项目知识 / 状态

- [第三方 RC E2E(L3)+ worker 本地足迹](third-party-rc-e2e-and-worker-footprint.md) — 第三方 RC 完整 E2E 已达成(我控制面 orchestrator spawn 真 claude worker→amber-owl ccr 数据面 ingress→真回合回 E2E-OK,runner e2e-joint.sh);worker 留本地 transcript(cwd 哈希下、worker 自生 UUID、非桥 session-id)但未注册 neighbors peer;l1.sh 隔离三件套(scratch cwd+临时 CLAUDE_CONFIG_DIR+测试 ns)+凭据陷阱(临时 config 无登录跑不了真回合);用户定:transcript 保留、e2e 不隔离

- [第三方职责分界:通信层 vs 模型渠道](third-party-scope-comms-vs-model-channel.md) — 第三方实现我们主管通信/框架/agent 层(relay/ingress/work-queue/sessions-events/worker/dummy auth),模型渠道用户自管、可插拔、out of scope;dummy auth 两道边界(relay 边界 no-op 凭据=非伪造;模型边界域外),两道非鉴权闸(CCR `--sdk-url` 白名单+TLS、RC 本地 eligibility gate)

- [remote-control 与 ccr 分工(已确认)](merge-remote-control-into-ccr-pending.md) — 不合并:exp/remote-control=控制面+全协议图+observatory,exp/ccr=数据面实证(wire 权威);各司其职、互链去重;边界已与 ccr 作者 amber-owl 确认绿灯;report 05 错结论已就地修正

- [claude 二进制提取标准法](cc-binary-extraction-canonical.md) — 逆向 claude 二进制:整个 app 是末尾一整段连续 CJS,用 exp/remote-control/tools/extract-bundle.mjs(连续段+esbuild 美化→可解析带行号 app.pretty.js)落共享 repo 根 refs/claude-code-<ver>/;别用 cc-internals 碎片+byte-offset 旧法;锚定字面量非短 id;注册的 env≠有人读

- [VSCode 扩展只渲染 MCP 工具卡片 OUT](vscode-mcp-toolcall-rendering.md) — 扩展按工具名前缀分派渲染器:`mcp__*` 走 `_1e`(写死 `renderInput(){return null}`、抹 IN 行只剩 OUT),内置 SendMessage 走 fallback `L1e`(完整基类)得 IN+OUT 双栏;插件逃不掉 `mcp__` 前缀→真双栏不可达;header 摘要从 DLt 白名单(message/channel/query/text…)挑入参→**MCP 工具入参命名落白名单才露内容**(故 send 入参 body 改名 message);全录见 exp/claude-vsc-ext report

- [http daemon 模式不成立(硬证据)](channel-over-http-and-ownership-modes.md) — CC 不给 HTTP MCP server 发会话身份(in-session 实测:只有传输层 mcp-session-id、无 CLAUDE_CODE_SESSION_ID),而 neighbors 身份全靠 process.env.CLAUDE_CODE_SESSION_ID(spawn-time 注入、一进程一身份)→ 共享 daemon 认不出连接归属、channel 推送无法路由;加 idle-wake 经 HTTP 也 NO → http daemon 架构上免谈。stdio per-session + 断开自退(挂 stdin end/close/error+transport.onclose→exit,防 WSL/init 孤儿累积)是唯一可行且正确架构

- [storage 重构（已完成·指针）](storage-1b-carried-followups.md) — Plan 1B+2（含 Redis 生产收尾）已完成合入 main、全部 follow-up 清空；里程碑/STATUS/SHA 见 roadmap 文档(本条只是指针)；记忆留两条未文档化测试暗坑:① aliveState 测试须设干净临时 CLAUDE_CONFIG_DIR+NEIGHBORS_PROJECT_DIR ② 用 `bun test`(在 plugins/neighbors 下)非 `node --test`(并发踩 env 假失败)
