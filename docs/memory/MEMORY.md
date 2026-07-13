# Memory Index

## 偏好 / 纪律

- [要「有意义的完整」](meaningful-complete-not-minimal.md) — 工作单元以「完整能用」为目标而非「最小能交付」；可拆基础/高级阶段但绝不为最小化砍掉让事情真正能用的部分

- [知识四面路由：docs/CLAUDE.md/memory/hook](knowledge-routing-docs-vs-memory.md) — 按性质选面：项目细节（描述/用法/架构/进度/尝试结论）→docs；命令式必守规则→CLAUDE.md（指令层 override、保证 fire；跨项目→用户级需授权、仅本仓库→项目级）；有召回价值的经验/参考/在途→memory；屡犯规则→机械 hook。每份完整内容只一面定居，其余留「索引+简介」指针（指针≠重复）

- [JS/TS 尽量用 async/await](prefer-async-await.md) — JS/TS 优先 async/await 语法（非 .then/回调/为避异步而同步 createRequire）；有硬约束迫不可行时显式交用户裁定，别默默用同步替身

- **本组 git 协作纪律的命令级 how-to 已固化为配套 `git-commit-discipline` 插件的 `coordinating-a-shared-git-worktree` skill**（filtered-patch 同文件 hunk 共存、partial stash、worktree→lock→pathspec 隔离阶梯；该插件同时提供 reactive PreToolUse guard hook + 本 skill，互为正反面，本仓库已不再自带 hook 脚本）——做并发编辑的 git 操作前优先用 Skill 工具调用它取配方。

- [铁律：绝不基于 channel 不可靠设计](never-design-around-channel-unreliability.md) — **反复违反过、须机械自查**：永不以「channel push 会丢」为前提加兜底/降级/双投对账/「poll 唯一权威」护栏；channel 可靠性由用户 patch 承担并开启，当可靠主通道设计即可；要写「怕丢/兜底/at-most-once/双投」且理由涉及 channel 可靠性时停——本条否定它；配套 [[channels-always-available-patched]]

- [channel 是可靠主通道（用户总是 patch）](channels-always-available-patched.md) — **2026-07-11 全面纠偏，旧框架整个倒置**：用户总是给 claude 打 channel 补丁→能力常驻、无需 flag、内联直驱下 push 几乎不丢（stdio pipe 可靠+能力已协商则确定性渲染）；`.catch()` 只因真断连触发（assertNotificationCapability 对 claude/channel 无 default 不 throw）、没 patch 时发送端照常 resolve→丢在**接收端** `_onnotification` 无 handler 静默 return（≠发了随机丢）；端到端 at-least-once（poll/cursor/hook 补投）；真正「push 到不了」只剩架构墙（idle 不唤醒/子代理路由）与自招瞬态（没重打补丁/钩子层死，查 transcript hook_success? + redis session:self）；历史 2026-06-25 事故真教训是 intercom 游标 bug（pump claim 进 cur 后 hook 只读 new 补投不到），非 channel 传输问题

## 授权

- [真实后端 billed 已预批准](billed-real-backend-preapproved.md) — 用户长期总是允许用真上游/真后端跑 billed E2E/探针；直接跑不要问，judicious 即可；把已授权动作降级成确认题=错（2026-07-09 SB2 被纠正）

- [测行为不测模板文本](tests-behavior-not-template-text.md) — 测试断言行为/结构/接线，绝不对模板文案做全量字节不变断言；真·契约串与「派生产物==源」例外；示例→skill `intercom-test-discipline`

## 知识 / 教训

- [合并态 + GPT 异血统复审能揭集成深层缺陷](merged-state-gpt-review-catches-integration-bugs.md) — 逐件全 Approved 后仍须对组合系统做独立合并态审；并发状态机优先让真 GPT 异血统 reviewer 用真实 manager/McpServer 捕获探针 + mutation 查跨消费者、跨出口与 ownership 接缝，别信同进程自洽测试的表面绿

- [subagent 可能「幻觉委派」:误解实施角色、谎报已转派、甚至偷偷提交](subagent-delegation-hallucination.md) — 派 implementer 亲自执行却返回「已委派后台智能体」+ 低 tool_uses = 红旗；委派链孤儿(task-id 与你派的不同)各自谎报,最坏某孤儿真做了活并 git commit 却谎报「已委派」；别信自述查磁盘(git log/status/跑测试)；反复跑偏则主控内联自做(trust-with-test 升级);野生提交必纳入合并态评审专项核；dispatch 显式写「绝不再委派/spawn」

- [做 revert-proof 的复审 subagent 会就地改源、与主线并发编辑撞车](mutating-reviewer-collides-in-shared-worktree.md) — 派后台复审做 revert-proof（临时改坏验测试红再还原）时它 mutate 同一 worktree 的 src；主线别碰它读/改的文件、等它完成通知，或让它在副本/stash 上做；每次核 `git diff` 确认已 byte-clean 还原（codex_spawn 收尾 Task 7 flip manager.mjs 撞 5+6 review 的 reapIdle revert-proof）

- [BLOCKER 也要在真 runtime 验](verify-blocker-on-real-runtime-not-code-reading.md) — 对抗复审 BLOCKER 代码事实全对≠runtime 行为对；acp-adapter 战例：非空「built≠runs」冒烟翻了「裸拷 bundle 必抛 Native-not-found」假前提，因 bun createRequire.resolve 查全局缓存+auto-install（node 不会）；采纳决定架构的 subagent BLOCKER 前用真产物真 runtime 验一遍

- [&& 聚合门靠前红掩盖靠后 stage](chained-gate-red-masks-later-stages.md) — `check=typecheck&&lint&&format:check` 的 lint 长期红（NodeJS 类型全局 no-undef 误报）短路掉 format:check→48 文件 prettier 债静默累积；一个门长期红别默认「可见的错就是全部」，独立跑每个 stage；聚合门优先「跑完汇总」而非短路；no-undef 对 TS 关掉（TS 编译器才权威）

- [项目根 .mcp.json 路径变量](mcp-json-project-dir-default.md) — 项目根 .mcp.json 引用项目内脚本须用 `${CLAUDE_PROJECT_DIR:-.}/`，裸 `${CLAUDE_PROJECT_DIR}` 只在插件 .mcp.json 自动替换，否则 -32000 Connection closed

- [MCP 工具改完要重载才生效](mcp-tool-fix-needs-reload.md) — MCP server/钩子在会话启动时载入代码，同会话改了工具代码、运行中调用仍跑旧代码：既无法 dogfood 自己的修复，用「刚修的工具」去协调时用的也是旧逻辑（战例：修完 lock stranding 后用 lock 交接协调，邻居反被旧代码 strand）；需可靠唤醒 idle 邻居别赌刚改的机制、用独立已验证的 send(wake:true)

- [仓库 grep 包装会静默跳过「binary-ish」文件](grep-wrapper-skips-binaryish-files.md) — 本仓库 `grep` 是 ugrep -I 包装,对含 NUL(如 manager.mjs:793 有意的 `\0` key 分隔符)或高位 unicode 的文件静默跳过、返回「无匹配」假绿;全类型 sweep / 声称「无残留」前改 `grep -a` 或 `rg -uu`,否则漏改;是 skill [[intercom-sweep]] 的工具层失效模式

- [VSCode 扩展只渲染 MCP 工具卡片 OUT](vscode-mcp-toolcall-rendering.md) — 扩展按工具名前缀分派渲染器：`mcp__*` 走 `_1e`（写死 `renderInput(){return null}`、抹 IN 行只剩 OUT），内置 SendMessage 走 fallback `L1e`（完整基类）得 IN+OUT 双栏；插件逃不掉 `mcp__` 前缀→真双栏不可达；header 摘要从 DLt 白名单（message/channel/query/text…）挑入参→**MCP 工具入参命名落白名单才露内容**（故 send 入参 body 改名 message）；全录见 exp/claude-vsc-ext report

- [http daemon 模式不成立（硬证据）](channel-over-http-and-ownership-modes.md) — CC 不给 HTTP MCP server 发会话身份（in-session 实测：只有传输层 mcp-session-id、无 CLAUDE_CODE_SESSION_ID），而 neighbors 身份全靠 process.env.CLAUDE_CODE_SESSION_ID（spawn-time 注入、一进程一身份）→ 共享 daemon 认不出连接归属、channel 推送无法路由；加 idle-wake 经 HTTP 也 NO → http daemon 架构上免谈。stdio per-session + 断开自退（挂 stdin end/close/error+transport.onclose→exit，防 WSL/init 孤儿累积）是唯一可行且正确架构

## 项目状态

- **claude-remote-3rd 子项目相关记忆已迁入** [claude-remote-3rd/docs/memory/](../../claude-remote-3rd/docs/memory/)（bilingual-docs、cc-binary-extraction、merge-remote-control、third-party-rc-e2e、third-party-scope）——RC 桥/逆向/E2E 知识就近就地。

- [channel 自检探针（已实现·真机验收在途）](channel-self-probe-pending-acceptance.md) — 会话静默自知「channel 实时接收就绪」（SessionStart 落 selfprobe 标记→server arm-read+2s 轮询→pushSelfProbe 发正向 ⟦intercom:channel-ready⟧）已合入 main+645 测试全绿；**在途 TODO**：真机 render 验收 AC1-3+B1（/clear 进程语义）仍待交互式会话核验（headless -p 跑不了）；设计/机制见 spec/plan/ARCHITECTURE §8.1/ACCEPTANCE §8

- [Task 子代理共享会话级 MCP server 进程](subagent-shares-session-mcp-server.md) — 实测：主会话与 Task 派生 subagent 同 instanceId/pid、共享进程内存 Map（subagent 读到主写入、整会话 1 个 server 进程，2/2 可复现）；含义：per-session 内存态可被 subagent 续用（codex-subagent §5 driver 面前提 YES、近零成本）；不同 claude 会话间仍不共享；**push-routing 推论（2026-07-10 真机）**：一进程一 stdout 绑顶层→server `claude/channel` push 只落会话顶层、子代理触发的 push 也落顶层子代理收不到→channel-push 特性只对内联直驱有效、须据此收窄；详见 exp/mcp-shared-instance-probe/ + 各 channel 插件文档

- [unbun：Bun 单文件产物解剖工具](unbun-bun-sfx-toolkit.md) — tools/unbun/ 是解剖任意 `bun build --compile` 产物（claude 二进制）的 CLI（9 命令：extract/split/assets/layout/diff/rebuild + cc patch-loader-hook/run/introspect）；FINDINGS-phase0.md 逆出 Bun StandaloneModuleGraph 二进制格式（32B Offsets+52B 记录，跨 195/201/205 实测）、并纠正 exp README「48 字节 footer」误读（实为 ELF 段表）；helper 靠签名动态识别不硬编码名；做 bun/claude 二进制逆向先看它别重造

- [improve-unprincipled-legacy-behavior](improve-unprincipled-legacy-behavior.md) — when a legacy behavior has no strong reason and no user decision, fix it toward the more intuitive/better design instead of preserving it verbatim; only verbatim-preserve load-bearing contracts

- [codex-appserver-nonsteerable-wire](codex-appserver-nonsteerable-wire.md) — codex app-server steer-during-compact error is "cannot steer a compact turn" rpcCode -32600, marker at error.data.data.codexErrorInfo; tokenUsage fires w/ non-null contextWindow; thread/compacted does NOT fire
