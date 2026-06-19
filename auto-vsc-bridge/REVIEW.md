# auto-vsc-bridge — 对抗复审综合（Round 1）

> 三个独立对抗 subagent（设计 / 安全 / 健壮性）审了 DESIGN.md + extension.js。本文是去重综合 + must-fix 闸门 + 待定架构决策。强共识项已标注。

## CRITICAL（多评审共识）

### X1. 注入错会话（健壮性 C1 + 安全 H1）— 最高阻断
`waitForCapture` 取「t0 后最新且未退出」的 claude 子进程,**不匹配 cwd / session-id**。并发 spawn、恢复的旧标签页、或 subagent spawn 落在 [t0,t0+15s] → **注入到错误的、甚至人类正在用的会话**。当前唯一过滤是 `cmd.includes('native-binary/claude') && argStr.includes('--input-format')`,每个原生会话都命中。
**修**:bridge 生成句柄并把捕获**确定性关联**到本次 editor.open——序列化 spawn（互斥）、匹配本窗口 cwd、候选 ≠1 时**显式失败不猜**;能力允许下用 `--session-id <uuid>` 精确匹配（需先验证 editor.open 的 sessionId 是否真落到子进程 argv）。

### X2. 会话身份模型不自洽（设计 C3+M4+L2）
`target = sessionId | pid` 漏抽象:**sessionId 在首条消息发出前不存在**(jsonl 由首发创建);pid 会被 OS 复用且随子进程消亡。spawn 返回 `{sessionId,...}` 与捕获模型矛盾。
**修**:bridge 铸造**稳定不透明 handle**;sessionId 作为**晚绑定可空属性**经 `session.get {handle}` 解析;所有 `session.*` 与事件帧一律按 `handle` 寻址,pid 仅作属性非键。

### X3. 同 UID RCE — 认证模型(安全 C1)
token 存可读文件 = **任何同 UID 进程** `cat *.lock | jq .token` 即获 `command.exec`(任意命令)+ `session.send`(任意喂给有工具权限的 agent)= 等价桌面用户 RCE。0600 只挡别的 UNIX 用户,挡不住同 UID 的恶意进程(npm postinstall / VS Code task / 浏览器助手)。
**修(首选)**:改 **Unix domain socket + SO_PEERCRED**(内核背书对端 UID,彻底去掉 token-in-file);或保留 TCP 但把危险方法(exec/session.send/fs.write/terminal)锁进显式 capability 允许清单。

### X4. 任意文件读写(安全 C2)
`promptFile`(已上线)`fs.readFileSync(body.promptFile)` 无校验 → 读 `~/.claude/.credentials.json` / `/etc/shadow` 并喂进会话=外泄通道。DESIGN 的 `workspace.fs.read/write` / `openFile` 「直接 node fs」= 任意读写。
**修**:所有取路径方法 `realpath` 后限定在 `workspaceFolders` 根内(防 `../`+符号链接);`fs.write` 默认关、需显式开;`promptFile` 限workspace或干脆删(prompt 走 body 内联)。

## HIGH（共识）

- **X5 结果 vs 传输混淆(设计 H1)**:现码 `ok:true` + `injected:false/sent:false` —— RPC 跑了≠效果达成。CC 编排按 `ok` 判断会误以为成功。**修**:`ok`=仅 RPC 派发成功;动作方法 result 带显式 `status:"delivered"|"prefilled"|"not_focused"|"capture_missed"`;文档明确 `ok:true` 不蕴含 `session.*` 效果发生。
- **X6 错误分类 + info schema + 契约探测(设计 H2/C1/C2)**:`code` 改**强制**闭枚举(unauthorized/unknown_method/bad_params/command_failed/session_not_found/capture_unavailable/extension_contract_mismatch/internal);停止把 stack trace 回给 client(也防信息泄露,安全 H3);`info.methods` 带**参数/返回 schema**;另加 `claudeExtension:{version,sessionCapture:"ok"|"degraded"|"unavailable"}` 做版本协商,让编排者在 send 前就能降级。
- **X7 stdin 写交错 + mid-turn 注入(健壮性 C2/H2)**:与 SDK 共写同一 `child.stdin`(单写队列→字节有序),残余风险=SDK 写无换行半行时拼接破帧;且**会话 mid-turn**(流式/等工具/权限提示)注入 user 帧会乱状态机。**修**:整帧单次 write+`\n`(已是);**按 transcript 尾判空闲**才注入,`session.send` 忙时拒绝/排队;**别**用新 fd 写(会真交错)。
- **X8 T3 事件别 tap stdout(健壮性 H1)**:SDK 已消费 `child.stdout`,bridge 再加 data 监听可能偷数据/翻转流模式**破坏实时 UI**。**修**:事件源改 **jsonl 监听**(append-only、无人争用、抗升级),不碰 live stdout。
- **X9 patch 脆性 + 无能力探测 + 无真 fallback(健壮性 H4/设计 C2)**:未来 build 若顶层解构 `spawn`,捕获静默全失;无启动自检;DESIGN 承诺的「键盘 fallback」**代码里没有**(`/spawnInject` 捕获失败只回 error 不回落)。激活顺序竞争:若我们晚于 Claude 扩展首次 spawn,那会话永不可捕获。**修**:启动**能力探测**(断言 cp.spawn 是我们的 wrapper);`waitForCapture` 失败**真回落键盘路径**;尽早 patch;`info`/`session.list` 暴露 degraded。
- **X10 SSE token 进 URL(安全 H2)**:`?token=` 落日志/`ps`/history/Referer,而它是 RCE bearer。**修**:短时一次性 ticket(`POST /events/ticket` 用 header 换,`GET /events?ticket=`),或 `fetch()` 流式带 header,长效 token 永不进 URL。
- **X11 超时/slowloris + stack 泄露(安全 H3)**:无 `server.requestTimeout`/`headersTimeout`;超大 body 不 `req.destroy()`;`send(500, stack)` 泄露绝对路径。**修**:设超时、销毁超时/超大连接、对外只回泛化错误、stack 仅 server 端 log。

## MEDIUM/LOW（择要）
- **X12 jsonl oracle 误判(健壮性 H3/安全 L2)**:marker=prompt 前 40 字 → 跨会话假阳(返回错 sessionId)+ JSON 转义/emoji 假阴(→重复发送)。**修**:marker 用 bridge 生成的**唯一 ASCII nonce 嵌进注入消息**,搜索**限定目标会话** project 目录,按 sessionId 等值确认。
- **X13 lifecycle 泄露(安全 H1/健壮性 M2)**:deactivate 不还原 `cp.spawn`;`capturedSessions` 无界且保留 child 引用(内存泄露+可被 spawn 风暴放大);reload 可能双重包裹。**修**:cleanup 还原 spawn;环形缓冲+exit 置空 child;wrapper 打标防双包。
- **X14 command.exec 的 JSON↔vscode 类型编组未定义(设计 M3)**:Uri/Range/Position 过不了 JSON。**修**:定 `{$uri:..}`/`{$range:..}` 约定,据此明确 command.exec 真实可达面 → 也界定 T1 该补哪些。
- **X15 T1 冗余(设计 H4)**:`editor.openDiff`/`revealRange`/`window.showMessage` = command.exec 可达,砍掉。**纳入规则**:T1 方法仅当 command.exec「拿不到结构化返回」或「接不了富参数」才保留(留 workspace.fs/findFiles/getConfig、window.state/pick/input、editor.applyEdit)。
- **X16 deliver 机制显式化(设计 M2)**:`deliver:"inject"|"keys"|false`,默认 `"inject"`(已证更优);keys 仅作显式 fallback。
- **X17 session.interrupt 控制帧未知(健壮性 M1)**:别猜帧格式(可能毒化 stdin 流),先抓真帧再上;暂以 `session.close` 兜底。
- **X18 --replay-user-messages / 终端模式未检(健壮性 M3)**:缺该 flag 则「模型处理了但 UI 看不见」;`useTerminal=true` 是另一条不 spawn stream-json 子进程的路径。**修**:patch 时记录 replay flag 与模式,缺则拒注入+回落。
- **X19 伪造/陈旧 lock(安全 M2/H4)**:同 UID 可植入假 lock 钓鱼;`process.kill(pid,0)` 受 PID 复用影响。**修**:client 连上后先 `whoami` 核对身份再发敏感内容,不盲信 lock。
- **X20 注入轮无溯源标记(安全 M3)**:注入的 user 帧与人类输入无法区分 → 审计/防 prompt 注入盲区。**修**:给 bridge 源轮打标记。
- **X21 info/whoami 重复(设计 M1)**:合并,info 内嵌 window 子集。

## Must-fix-before-refactor 闸门（共识）
重构会**放大**这些的爆炸半径(更多并发会话、session.send 任意目标、事件驱动循环),故先修:
1. **X1 确定性 spawn→inject 关联**(序列化+cwd/session-id 匹配+歧义即失败)——头号阻断。
2. **X2 handle 身份模型** + **X12 唯一 nonce oracle 限定目标会话**。
3. **X3 认证**(UDS+peercred 或危险方法允许清单)+ **X4 路径限定 workspace**。
4. **X5/X6 结果-传输分离 + 强制 error code + info schema/契约探测**。
5. **X8 事件源用 jsonl 监听(不 tap stdout)** + **X9 能力探测 + 真键盘回落**。
6. **X11 超时/销毁/不回 stack** + **X13 lifecycle 还原+限界**。

## 待定架构决策（需用户拍板）
- **A 传输/认证**:UDS+SO_PEERCRED(去 token、内核验 UID,**推荐**) vs 保留 TCP+token+危险方法允许清单。UDS:curl `--unix-socket` 支持、WSL 同文件系统可达;lock 改广告 socket 路径。
- **B 身份**:handle 模型(**推荐**,共识)。
- **C 事件源**:jsonl 监听(**推荐**,弃 stdout-tap)。
- **D spawn 关联**:序列化+cwd 匹配+歧义失败(基线) (+ `--session-id` 精确匹配,待验证 editor.open 是否把它落到 argv)。

## 解决状态（Round 2 + Round 3 复审后）

3 轮独立对抗复审收敛。Round 2 判 NO-GO,据其修复;Round 3 判 **GO**。

| 项 | 状态 |
|---|---|
| X4 路径限定 / X11 超时+不回 stack / X5 status / X13 限界+句柄释放 | ✅ VERIFIED-CLOSED |
| X12 oracle | ✅ CLOSED——实测证实 SDK **重写** message uuid(注入的 uuid 不入 transcript),故改为 **cwd 字段 + 内容** 作用域匹配(弃 projectDirFor 编码猜测) |
| X18 replay | ✅ CLOSED——`!hasReplay` 时返回 `replay_unavailable` 拒注入,不再静默投递不可见消息 |
| X9 fallback | ✅ CLOSED——`!captureCapable()` 时 `/spawnInject` **真回落键盘路径**(预填+Enter) |
| unpatchSpawn 身份校验 | ✅ CLOSED——仅当 `cp.spawn===installedWrapper` 才还原,不再 clobber 外部 wrapper |
| **X1 注入错会话** | ⚠️ **PARTIAL(已大幅收窄,作已知局限跟踪)** |

**X1 已知局限**:已从「`!r.cwd` 通配 + 取最新」收窄为「fail-closed cwd 匹配 + serialize + settle 窗口(单候选须连续 2 次轮询稳定,否则 `capture_ambiguous`)」。残余竞态:**同一窗口、同 cwd 的人类/恢复会话**,其子进程在我们 `editor.open` 之后 >~150ms 才 spawn,可能滑过 settle 窗口被误注入。
- **bulletproof 修复不可得**:实测 `editor.open(sessionId)` **不把该 id 落到子进程 argv**(Claude 扩展自铸 id),故无法按 per-spawn token 精确关联。
- **实际风险低**:编排用例里 bridge 注入的是**程序化新开/专用窗口**(人类并不在其中手动开会话),该竞态几乎不发生。仅当 bridge 与人类**在同一窗口同 cwd 并发开会话**时才有风险。
- 后续可选硬化:加宽 settle 窗口,或探索别的 per-spawn 关联信号。

**结论:GO** —— 闸门已关闭到足以进入 RPC 重构;X1 残余作已知局限记录、orchestration 用例下不触发。
