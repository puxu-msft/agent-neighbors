---
name: channels-always-available-patched
description: 「CC 已打补丁、channel 推送恒落地」是会被 CC 自动更新悄悄打掉的脆弱前提——依赖前先核验（ps 查 flag + redis 查 cur/new + 看 peer 真醒没），别盲信；但「隐身+收不到 channel-ready」另有一个更常见的独立根因=钩子层死了（RUNTIME 未设），别默认怀疑 channel（2026-07-10 纠偏）
metadata:
  node_type: memory
  type: project
  originSessionId: 25975b52-ac9c-444b-9be1-66838e5c6442
---

用户曾给 Claude Code 打补丁让 `claude/channel` 通道恒可用（`notifications/claude/channel` 推送恒落进上下文，与 `--dangerously-load-development-channels` flag / per-plugin allowlist 无关）。**但这是绑定具体二进制版本的脆弱前提：VS Code 扩展会自动更新 claude 原生二进制，把补丁悄悄抹掉。**

**2026-06-25 实证打脸：** crimson-bear `send` 给 azure-puma，回执「已投递·online」但**对方没醒**。排查链（全部 live 证据）：① 运行中的 CC 二进制已自更到 2.1.177/179/181，`ps -eww | grep -F dangerously-load-development-channels` **零命中**（含 azure-puma `--resume c347b910…` 与 crimson-bear `--resume ea2af0d1…` 自己）；② 故 pump 的 `pushOne`（写 stdout 即 resolve、不证 CC 渲染，channel-server.impl.mjs:23-26）被**客户端静默丢弃**（line 13 明载此门控）；③ beat 仍 fresh 因 `startBeatLoop`(intercom-server.impl.mjs:478) 只 gate 在 `channelHealthy`=MCP `ping`——证传输层应答、**不证 agent 循环会动**（heartbeat.mjs:2 自承「进程级存活≠Claude 循环在推进」，line 38 自承 ping 不覆盖「能动手」轴）；④ **放大器**：pump 先 claim（`new`→`cur`）后 emit，emit 静默失败也不回滚 → 该 wake:true 私信卡死 `cur`，而 `scanPending`(deliver.mjs:48-52) 私信只从 `new` 抓、`cur` 仅用于 new∩cur residue 对账 → pump 与 hook **双双再也投不到它**，只剩 `query` 能捞。

**Why:** 旧前提「chancursor 推进 == 内容确实到达上下文」在补丁失效后**反转成有害**——它让 wake:true 私信被 pump 吃进 cur 且不可补投（hook 补课只读 new）。「online」只诚实反映 bytes-written + ping 新鲜，对「客户端是否渲染 channel」「队列是否还可补投」两件真正要紧的事保持沉默。

**How to apply:** 别再把「channel 恒落地」当无条件前提。**依赖 channel 实时 wake 前先核验**：`ps -eww | grep -F dangerously-load-development-channels`（flag 在不在）+ redis 看目标 peer 的 `msg:inbox:<sid>:cur:h` 有没有 claimed 却没被消费的 wake:true 私信 + 直接观察 peer 有没有真的醒。要可靠唤醒 idle 邻居别赌 channel，用独立已验证的 hook 路径（peer 下次 tool/prompt/stop 活动时由 `collectPending` 从 `new` 投；故 wake:false 消息安全、wake:true 私信才有 cur-吞没风险）。补丁需重新打到当前二进制版本才恢复 channel wake。关联 [[mcp-tool-fix-needs-reload]]、[[channel-over-http-and-ownership-modes]]、[[channel-self-probe-pending-acceptance]]。

**2026-07-09 追加实证（channel 自检探针 feature 的真机尝试，`claude 2.1.205`）：**
- **flag 隐藏但仍生效**：`--dangerously-load-development-channels` 已从 `claude --help` **消失**，但 `claude --dangerously-load-development-channels … --version` 仍 **exit 0**（非 "unknown option"）→ flag **仍被接受、只是不再文档化**。channel 补丁机制仍在，但 CC 自更持续侵蚀其可发现性——更坐实「别把它当稳定前提」。
- **`-p` headless + `--plugin-dir` 不跑插件的 SessionStart 钩子体**：`claude --plugin-dir <intercom> --dangerously-load-development-channels server:chat -p …` 想 headless 观测自检，**探针从未触发**——redis 全库无该次运行的 `session:self:*`/`selfprobe:*`、transcript 无 persona 注入。即 **headless print 模式（或 `--plugin-dir` 轻载）不执行 `on-session-start.mjs` 钩子体**。**含义**：观测 `<channel>` render 的真机 E2E **无法用 `claude -p` 脚本化驱动**，须交互式会话 + `/plugin install` 正式安装（非 `--plugin-dir`）。当前*启用*的 intercom 还是旧缓存副本 `intercom@intercom-marketplace`（commit c74fb862、无新特性），活码在 `xps-marketplace`（directory 源）需 `/plugin update` 拉。全录见 [`plugins/intercom/docs/ACCEPTANCE.md` §8](../../plugins/intercom/docs/ACCEPTANCE.md)。

**2026-07-10 重要纠偏（同样症状、完全不同根因——别再被本记忆误导去怀疑 patch/channel）：** 一次会话「在 intercom 里完全隐身 + 收不到 channel-ready」，本记忆的框架会让人立刻怀疑「patch 又被自更打掉了」。**实证证明这次不是**：① `/proc/<cc-pid>/exe` 抽出判级 = **patched（2.1.205，9 edit block 齐全）**、`claude` 软链指向的磁盘二进制也 patched；② 手动 arm 一个 `selfprobe:<sid>` 标记后，server 的 2s 轮询 `pushSelfProbe` 发的 channel-ready **秒落进上下文**——channel 端到端**完全正常**；③ 注册后 beat 每 15s 刷新（`channelHealthy` 反向 ping 应答）。真凶是**钩子层全废**：`hooks.json` 四钩子用 `${user_config.RUNTIME}`，CC 展开 hooks command 时**不回落 default**，插件重装后 RUNTIME 未设 → 会话启动 `hook_non_blocking_error: "RUNTIME" isn't set` → `on-session-start.mjs` 从没跑 → 没 `ensureSessionRegistered`（隐身）、没 `requestSelfProbe`（无 channel-ready）。**教训**：「隐身 + 收不到 channel-ready」至少有**两个独立根因**——(a) 本记忆的 channel patch 被自更抹掉；(b) 钩子层死了（RUNTIME 未设等）。**别默认 (a)**：先看 transcript 会话启动那几行是 `hook_success` 还是 `hook_non_blocking_error`、redis 有没有本会话 `session:self`——(b) 在 transcript/redis 上一目了然，比重打 patch 便宜得多。修复见 [[cc-plugin-runtime-deps]]（run-js.sh 探测包装解耦 CC 变量展开）+ CHANGELOG「统一 runtime 探测包装（07-10）」;server 启动自注册兜底已让被动会话即便钩子挂了也不隐身。另注:本次亦实证 flag 无关——CC **未带** `--dangerously-load-development-channels`（`ps` 零命中活会话）时 channel 仍端到端可用,坐实用户补丁「与 flag 无关」的旧结论。
