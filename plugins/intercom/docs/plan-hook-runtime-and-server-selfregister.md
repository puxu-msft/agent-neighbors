# Spec + Plan — 统一 runtime 探测包装 + MCP server 自注册兜底

状态:**定稿并已实施合入**(2 轮 plan 对抗复审 + verify 阶段代码复审全 AGREED、无 BLOCKER)。commit `23b6554`/`6eb330d`/`0205302`;全量 661 pass。作者:coral-hawk。日期:2026-07-10。

> **后续（两次演进）**:① `bd56170`——override env 从 `INTERCOM_RUNTIME` 迁为**跨插件共享约定 `CC_PLUGIN_RUNTIME`**,包装做成 plugin-agnostic 并逐字节拷贝到姊妹插件 codex-subagent(同款 bug),drift 测试守拷贝不漂移。② `da1bb51`——包装从 `run.sh`(POSIX sh)升级为 **`run-js.sh`(bash + `shopt -s execfail`)**:present-but-unrunnable 的 runtime 会穿透 bun→node、加无入口守卫,更健壮;仓库根 `scripts/canonical-run-js.sh` 为唯一真源,`tests/run-js-sync.test.mjs` 比对 canonical。**本文下方代码片段是原始单插件 sh 实现留档**(env 名已随之更新为 CC_PLUGIN_RUNTIME、诊断标签 `[intercom]` 为当时值);现行 canonical 见 `scripts/canonical-run-js.sh` 与 cc-plugin-hook-runtime skill。

## 背景 / 根因(为什么做)

一次真机排查(会话 `bd87426b`)发现:该会话在 intercom 里完全隐身、收不到 channel-ready。逐层排除 patch/channel 后,root cause 是**插件钩子层集体瘫痪**:

- `hooks.json` 的四个钩子 command 自 `fc8d9a0`(2026-06-17)起改用 `${user_config.RUNTIME}` 选运行时。
- **CC 展开 hooks command 里的 `${user_config.RUNTIME}` 时不使用 userConfig 的 `default:"bun"`**,若用户未在 `/plugin manage` 显式设置该选项,command 直接报 `Plugin option "RUNTIME" isn't set` 失败(transcript 铁证:`hook_non_blocking_error … "RUNTIME" isn't set`)。
- 插件 7/9 重装重置了 userConfig → RUNTIME 空缺 → 会话启动时四钩子(含 SessionStart 的 `ensure-deps.mjs` + `on-session-start.mjs`)全部失败 → 没有 `ensureSessionRegistered`(隐身)、没有 `requestSelfProbe`(收不到 channel-ready)、没有 hook 投递。

对比:**`.mcp.json` 的 `command: "${user_config.RUNTIME}"` 却能正常起 bun** —— 证明 CC 对 mcp.json 展开时**用了** default "bun",与 hooks 侧不一致。故 MCP server 不受影响,只有 hooks 侧受害。

**核心教训**:把「钩子能不能跑」这件事押在「用户是否显式设了一个有 default 的选项」上,是脆弱耦合。且注册**唯二**触发点(SessionStart 钩子 + 首次「需别名工具」调用的 `resolveAlias` 自愈)都可能不发生 → 被动会话永久隐身。

## 目标(做什么)

两项独立加固,消除上述脆弱点:

1. **统一 runtime 探测包装**:新增一个 `scripts/run.sh` 包装,**hooks 与 mcp server 都经它选运行时**(缺省探测 bun→node),不再依赖 CC 是否展开 user_config default。两侧走同一套逻辑=行为一致,并顺带修 node-only 机器上 mcp server 启动失败(现状 `${user_config.RUNTIME}`=bun 在无 bun 机器上会崩)。
2. **MCP server 自注册兜底**:`runStdio` 连接后主动确保会话注册 + arm 一次 selfprobe,使「注册 / channel-ready」不再依赖 SessionStart 钩子必落地。这是第二道防线——即便钩子层全挂,寿命≈会话、必启动、已注入 sid 的 MCP server 也能让会话不隐身。

> 命名:脚本同时服务 hooks 与 mcp server,故用通用名 `run.sh`(不叫 `run-hook.sh`——mcp server 不是 hook,那会误导)。

## 验收标准

- AC1:`RUNTIME` 未设 + 全新会话 → SessionStart 钩子成功执行(transcript 无 `RUNTIME isn't set`;redis 出现该会话 `session:self` + 新鲜 `beat`)。
- AC2:仅 bun 或仅 node 的机器上,四钩子**与 mcp server** 都能起(探测命中可用的那个;node-only 机器不再需手动设 RUNTIME)。
- AC3:即便**完全禁用/删除** SessionStart 钩子,MCP server 启动后该会话仍在 redis 注册(有 `session:self` + 别名),且 `list` 中对同伴可见。
- AC4:MCP server 自注册后,arm 的 selfprobe 使会话能收到一次 channel-ready(patched CC 下)。
- AC5:不破坏现有正常路径——钩子正常时 server 自注册幂等复用钩子已注册的别名,不产生第二个别名/孤儿。
- AC6:用户仍可显式覆盖 runtime(经 override env),覆盖优先于探测。

## 方案

### 改动 1:`scripts/run.sh`(POSIX sh 包装)+ hooks.json + .mcp.json

新增 `scripts/run.sh`,职责:选 runtime 后 `exec "$RT" "$@"`。**心智模型:probe(bun→node)是 default 的唯一真源;两个 env 只是「经 `command -v` 校验后」的可选覆盖**(呼应 config.mjs「不信任 env 默认导出」范式——env 未设时是**空串**、非 default,绝不可裸 `exec "$空串"`)。选择逻辑(NI1 守卫:env 候选只在**非空且 `command -v` 可解析**时才采纳):

```sh
#!/bin/sh
# 选 JS runtime 并 exec 传入的入口脚本。exec 保 fd0/1/2(MCP stdio 不断)、PID 不变、透传退出码/env。
for cand in "$CC_PLUGIN_RUNTIME" "$CLAUDE_PLUGIN_OPTION_RUNTIME"; do
  [ -n "$cand" ] && command -v "$cand" >/dev/null 2>&1 && exec "$cand" "$@"
done
command -v bun  >/dev/null 2>&1 && exec bun  "$@"
command -v node >/dev/null 2>&1 && exec node "$@"
echo "[intercom] no JS runtime (bun/node) found; hook/server skipped" >&2
exit 0   # 找不到 runtime 是环境问题,重试无益,绝不阻塞会话
```
一条 `[ -n ] && command -v` 规则同时挡住:空串、CC 透传的未展开字面量 `${user_config.RUNTIME}`、拼错/不存在的 runtime(如误设 `deno`)——任一非法都静默落回 probe,绝不 `exec ""`/`exec '${…}'` 崩。

优先级:① `$CC_PLUGIN_RUNTIME`(**唯一可靠的统一覆盖**:settings.json `env` 里设一次,hooks 与 mcp 进程都继承,不依赖 CC 是否/如何注入 user_config)→ ② `$CLAUDE_PLUGIN_OPTION_RUNTIME`(CC 注入 user_config 的约定名 `CLAUDE_PLUGIN_OPTION_<KEY>` 无中缀;**仅当用户显式设了 RUNTIME、CC 才导出非空值**→命中;mcp 侧还需 .mcp.json env 段显式映射见下)→ ③ probe bun → ④ probe node → ⑤ 无 → `exit 0`。

**hooks.json** 四个 command(SessionStart 两条 + UserPromptSubmit + PostToolUse + Stop)改为:
```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/<script>.mjs"
```

**.mcp.json** 的 chat server 改为:
```json
"command": "sh",
"args": ["${CLAUDE_PLUGIN_ROOT}/scripts/run.sh", "${CLAUDE_PLUGIN_ROOT}/mcp/intercom-server.mjs"],
"env": { …现有… , "CLAUDE_PLUGIN_OPTION_RUNTIME": "${user_config.RUNTIME}" }
```
`exec` 替换进程时**保留 stdin/stdout/stderr fd**(MCP stdio transport 不断)、**PID 不变**(CC 仍当直接子进程管理、关闭时 kill 到 bun 本体、不留孤儿、不破坏 `exitOnDisconnect` 的 stdin-close 自退)、保留 env(env 段透传给 exec 后的 runtime)、透传退出码与 argv(argv[1] 仍是入口 .mjs 绝对路径,`import.meta.url`/PLUGIN_ROOT 推导零变化)。**务必 `exec`,绝不 `&`/子 shell**。给 .mcp.json env 补 `CLAUDE_PLUGIN_OPTION_RUNTIME: ${user_config.RUNTIME}`:**mcp env 位置展开未设的 `${user_config.X}` 不报错但取空串**(现有 8 个 `${user_config.X}` 映射 + config.mjs 全程 `?? ''` 防御为证)——故 RUNTIME **未设时该 env 是空串**,run.sh 的 NI1 守卫令 #2 跳过、由 **#3 probe 交付 bun**(=plugin.json default,结果一致);**仅当用户显式设 RUNTIME**,CC 才展开成非空值填入 → #2 命中,让 mcp 尊重用户选择。

两侧都不再把 `${user_config.RUNTIME}` 用作 command(它在 hooks 侧没设会崩)。`user_config.RUNTIME` 选项定义**保留**(向后兼容 + 经上面 env 传给 run.sh)。`exec` 透传目标退出码(ensure-deps 的 `exit 1` 语义不变);包装层自身只在「找不到 runtime」时 `exit 0`。

### 改动 2:`mcp/intercom-server.impl.mjs` 的 `runStdio` 自注册 + selfprobe 兜底

`server.connect(transport)` 之后、`startBeatLoop` 之前,加:
```js
// server 自注册兜底:即便 SessionStart 钩子层挂了(如 RUNTIME 未设),寿命≈会话、必启动、已注入 sid 的
// MCP server 也确保本会话注册(写 self + 挑别名 + joinProjectRoom + 播种 beat),使会话不隐身。
// 用 resolveAlias(非裸 ensureSessionRegistered):先短轮询等在途 SessionStart 2s→仍无才自愈,
// 给钩子优先机会、复用其别名(幂等,single-flight 去重同进程并发),避免双认领。fire-and-forget 不阻塞工具面。
resolveAlias(sessionId(), aliasResolveBudget())
  .then(async () => {                        // 注册后 arm selfprobe:channel-ready 自检不再依赖钩子
    const sid = sessionId()
    if ((await readSelfProbe(sid)) == null)  // S1 去重:钩子已 arm 就复用其 ts,不重写→不双 push
      await requestSelfProbe(sid)
  })
  .catch(() => {})
```

`requestSelfProbe`/`readSelfProbe` 从 `lib/selfprobe.mjs` import。注册成功后**仅当标记不存在**才写(钩子若已写则复用,避免两次不同 ts 触发 makeSelfProbeChecker 两次 push→用户收两条 channel-ready);armChannelPump 的 arm-read/2s 轮询自然 push channel-ready。

## 待验证点(实施中确认)

- **V1**:`registerSession` 跨进程并发——server 自注册那一发与 SessionStart 钩子那一发若并发,会怎样?
  **真实行为(复审 round1 核实,改正原判断)**:两进程都在 fresh session 无 self 时并发跑 `registerSession`,各走 else 分支 `pickAndClaimAlias` 一个**不同**随机别名(claimIfAbsent=HSETNX,不同名各自成功、不互斥),各 `setName` 进同一 names HASH,`writeSelf` 整记录 SET 后写赢。结果:该会话 names HASH 合法持有 **2 个别名**、self 指向其一,另一个 `sidForAlias` 仍解析到本 sid——**它不是无主孤儿,是本会话的合法次名**。下次 resume 的 `reaffirm` 两名皆己有、version 匹配 → **两名都保留、不清理**(原 plan「reaffirm 自愈」结论**错**:不会自愈,永久占别名池一格、可能触发两次 presence join)。
  **危害判定**:轻微(两名都路由到本会话,功能正确、消息不丢),故「可接受」**结论**成立、**理由**已改正。
  **窗口评估(改正宽慰措辞)**:change 2 把 server 侧从「懒触发(首次工具调用,远晚于钩子→钩子稳赢)」改成「connect 时主动」,与钩子并发概率**确实上升**(不再沿用「现状本就有」的宽慰)。但用 `resolveAlias`(先短轮询等钩子 2s→仍无才自愈)缓解:① **本次修复的目标失败场景**(RUNTIME 未设、钩子全挂)**没有钩子并发**,server 独自注册,零竞态;② 正常场景钩子几乎总在 2s 内注册,server readSelf 命中复用、不挑新名。真竞态仅「钩子异常慢(>2s)且 server 恰同时」,极罕见。
  **根治(转 follow-up,不塞进本次)**:`withKeyLock` 是**进程内**互斥(mutex.mjs:2 module 级 Map),挡不住跨进程。真正消除需 redis 层 per-sid 注册哨兵(`SET register:<sid> NX EX` 抢到才挑名、没抢到短等后 readSelf 复用)。此竞态**与 change 2 正交**(现状 SessionStart 钩子 + 首次工具自愈本就可能并发双认领,change 2 只升高概率、未引入新性质),故拆为独立 backlog 条目,不阻塞本次主诉修复。见 `docs/deferred-backlog.md`(收尾登记)。
- **V2**:selfprobe 重复 push → 收两次 channel-ready?**已按 S1 消除**:server 仅在 `readSelfProbe(sid)==null` 时才写标记(钩子已 arm 则复用,不重写)。残余极窄 TOCTOU(钩子与 server 同时读到 null 各写一次)→ 最多两条 channel-ready,幂等正向自检、无害,可接受。
- **V5**(B1 命名实证结论):claude-code-guide 查官方文档确认 userConfig 注入进程 env 用 `CLAUDE_PLUGIN_OPTION_<KEY>`(**无插件中缀**);但**未设置(仅 default)的选项不导出**——实测佐证:mcp server 791310 env 里无 `CLAUDE_PLUGIN_OPTION_RUNTIME`(因 RUNTIME 未设)。故:① run.sh 优先级 2 用正确名 `CLAUDE_PLUGIN_OPTION_RUNTIME`;② 用户**显式设** RUNTIME 时 CC 才导出该 env→命中,不退化;未设则 env 缺失→probe 选 bun(=default),一致;③ 对「CC 未导出」完全免疫的可靠覆盖是 `CC_PLUGIN_RUNTIME`(settings env)。**B1 退化担忧化解**:显式-node 用户经 CC 注入的 `CLAUDE_PLUGIN_OPTION_RUNTIME=node` 命中、或用 `CC_PLUGIN_RUNTIME` 覆盖,不回退到 bun。
  实测差异(mcp 侧 `${user_config.RUNTIME}` 回落 default、hooks command 侧报 `isn't set` 不回落)属 CC 未文档化行为/疑似 bug——本方案改探测包装后**不再依赖该行为**,天然规避。

## 测试计划(TDD,先写测试)

- **run.sh(shell 测试,`tests/run-sh.test.mjs` 或 sh 脚本)**:① probe 顺序 bun→node(PATH stub);② `CC_PLUGIN_RUNTIME` override 生效、优先于 probe;③ `CLAUDE_PLUGIN_OPTION_RUNTIME` 命中;④ 退出码透传(stub 一个 `exit 7` 的 .mjs,验 exec 保码 7);⑤ 无任何 runtime 时 `exit 0`(不阻塞会话);⑥ **stdin 透传**(喂 JSON,验目标 .mjs 读到 session_id——护 on-session-start 读 stdin 不被包装吞);⑦(NI1)`CLAUDE_PLUGIN_OPTION_RUNTIME`/`CC_PLUGIN_RUNTIME` **设为空串** → 落回 probe、**绝不 `exec ""`**;⑧(NI1)设为 `command -v` 找不到的值(如 `deno`)→ 落回 probe、不崩。
- **server 自注册(AC3,干净临时 namespace)**:不经钩子、直接驱动 runStdio 的自注册分支,断言 `session:self` 出现 + 别名可解析 + `list`/listWithStatus 中可见——**独立 oracle**(直接读 store,非 self-consistent)。
- **V1 竞态(把 I3 真实行为钉死)**:并发两次 `ensureSessionRegistered` 同 sid(两个 store 客户端模拟跨进程),断言最终 self 一致、names 别名数量符合「可能 2 个」的实测结论(既证「不崩、都路由本会话」,也把「不自愈」如实固化,防未来误以为已修)。
- **selfprobe 去重(S1)**:钩子先 `requestSelfProbe` 后,server 分支 `readSelfProbe!=null` → 不重写(断言标记 ts 未变)。
- **非空性(`revert-fix-to-prove-test-non-vacuous`)**:AC1/AC3 回归测试须能在「回退修复」时变红(回退 run.sh→hooks 报错、回退 server 自注册→无钩子时无 session:self)。
- **护栏(S3)**:`plugin-assets.test.mjs` 加断言:hooks.json 与 .mcp.json 不再出现 `${user_config.RUNTIME}` 作 command 首 token、`scripts/run.sh` 存在——钉住修复防回改。
- **V3**:Windows 原生 CC 下 command 用 `sh` 是否可用?本插件当前上下文 WSL/Linux。标记为已知限制/follow-up(Windows 可后续加 `.cmd` 包装或改 node 包装)。**同一顾虑现在也涉及 mcp.json**(原 `${user_config.RUNTIME}` 在 Windows 上是 `bun.exe`;改 `sh` 后依赖 Windows 有 sh)——两处一起评估。
- **V4**(mcp 统一新增):`sh run.sh` → `exec bun server.mjs` 是否完整保留 MCP stdio transport 的 stdin/stdout/stderr fd?`exec` 不重定向 fd、原样继承,理论上 stdio 不断;但需真机验证 mcp server 经包装后仍能被 CC 正常握手/调用/推 channel(起一个新会话看 `list` 工具可用 + beat 刷新)。

## 不采纳的备选

- **在 hooks command 里保留 `${user_config.RUNTIME}` 但加 `:-bun` 回退**:CC hooks 变量展开语法是否支持 `:-default` 未知,且 user_config 未设时整体展开就已报错、拿不到回退时机。放弃。
- **hooks command 直接写死 `bun`**:回退到 fc8d9a0 之前,丢失 node-only 机器支持。探测包装同时满足两者,更优。
- **server 自注册用裸 `ensureSessionRegistered`(不等钩子)**:增大与钩子的并发双认领窗口。用 `resolveAlias`(先等 2s)更安全。

## 影响面 / 回写活文档

- 改 `hooks.json`(机制:钩子 runtime 选择)、改 `.mcp.json`(机制:mcp server runtime 选择,统一)、新增 `scripts/run.sh`、改 `mcp/intercom-server.impl.mjs`(机制:server 启动注册)。
- **收尾回写清单(I5,凡描述「hooks/mcp 用 `${user_config.RUNTIME}`」或注册触发点的常驻文档都要对账)**:
  - `docs/ARCHITECTURE.md`(:34、:262、:266 runtime 选择;注册触发点新增 server 启动;§14 运行时表)
  - `README.md`(:18、:96 运行时说明表)
  - `CONTRIBUTING.md`(:5 双 runtime 范式)
  - `docs/redis-backend-config.md`(:81)
  - `CHANGELOG.md`(新增条目)
  - `docs/deferred-backlog.md`(登记 V1 根治 follow-up:per-sid redis 注册哨兵消除并发双认领;及 V3/S5 Windows `sh` 包装 follow-up)
- 更新被证伪的记忆 `channels-always-available-patched`(真凶是 RUNTIME 未设致钩子全废、channel 本身好的)、`cc-plugin-runtime-deps`(补:userConfig 未设值不导出进程 env;hooks command 侧 `${user_config}` 不回落 default,需脚本内兜底)。

## S4:失败路径 2s 延迟(如实注明)

目标失败场景(钩子全挂)下,server 自注册走 `resolveAlias` 会先空转满 2s 短轮询(等在途钩子)才自愈注册 + arm selfprobe——即该场景每次冷启吃 ≈2s 才上线/自检。无解且可接受(异常路径),但验收时勿误判为 bug。若嫌长可给 server 自注册单独调小预算(如 tries=4≈1s),权衡「给钩子机会」vs「失败场景延迟」——留作实施时微调,不影响正确性。

## S5:Windows 已知限制(tracked backlog,非无限期搁置)

原生 Windows CC 下 command 用 `sh` 若不可用,会让四钩子 + mcp server **全废**(回到今天同款症状)。当前上下文 WSL/Linux,`sh` 可用。登记 backlog:未来支持原生 Windows 时,加 `.cmd` 分派或 node 包装。见 `docs/deferred-backlog.md`。

## 复审 round1 处置记录(record-not-adopted)

对抗复审(general-purpose,2026-07-10)findings 逐条处置:
- **B1(BLOCKER,env 名错)**:采纳。改 `CLAUDE_PLUGIN_OPTION_RUNTIME`(无中缀);经 claude-code-guide 权威 + 实测确认命名与「未设不导出」,退化担忧化解(见 V5)。
- **I2(node-only 机器 server 随 mcp.json default 挂)**:采纳(已由用户「统一 mcp 也走 run.sh」指示解决——mcp 侧亦 probe bun→node,node-only 机器 server 能起,「第二道防线」成立)。
- **I3(并发双认领理由错 + 窗口变大)**:采纳。改正 V1 理由(留合法次名、reaffirm 不自愈);承认窗口上升;根治转 follow-up。
- **I4(缺 TDD)**:采纳。新增「测试计划」节。
- **I5(文档清单不全)**:采纳。扩全回写清单。
- **S1(selfprobe 双 push)**:采纳。server 仅 `readSelfProbe==null` 才写。
- **S2(wrapper 实现注意)**:采纳,实施遵守(exec/`command -v`/不碰 stdin/`"$@"` 引号/`#!/bin/sh`)。
- **S3(护栏测试)**:采纳,入测试计划。
- **S4(2s 延迟)/S5(Windows)**:采纳,分别注明/登记 backlog。

## 复审 round2 处置记录

round2 判定:round1 findings 全部 **AGREED**;V4(mcp exec stdio 完整性)经复审员独立核实**成立**(exec 保 fd0/1/2、PID 不变、退出码/env/argv 透传)。唯一 NEW-ISSUE:
- **NI1(条件性 BLOCKER)**:采纳。复审员核实 mcp env 位置展开未设的 `${user_config.X}` **不报错但取空串**(非 default bun)——原 plan「#2 命中 default」机制描述错。已改:① run.sh 两个 env 候选加「非空 + `command -v` 校验」守卫(否则落回 probe,绝不 `exec ""`/未展开字面量崩);② 改正 .mcp.json env 机制措辞(未设→空串→#3 probe 交付 bun);③ 补两条测试(空串/无效值落回 probe);④ 文档明说:**hooks 侧 user_config 是否被 CC 注入进程 env 仍未验证,唯一可靠的统一覆盖是 `CC_PLUGIN_RUNTIME`(settings env,两侧都继承)**——`/plugin manage` 设 RUNTIME 不保证作用于 hooks。

round2 总判「改掉 NI1 即可实施」,NI1 已纳入 → plan 达成共识,进入实施。verify 阶段再由复审员验**代码结果**(尤其 run.sh 守卫、mcp exec 冒烟、并发测试)。
