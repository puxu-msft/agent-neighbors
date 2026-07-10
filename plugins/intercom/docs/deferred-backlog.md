# Deferred Backlog — intercom

推迟的次要特性 / 非关键改进 / 已知残余。每条含背景 + 触发条件 + 建议做法,便于将来直接实施。

---

## 1. 冷启动主路径已根治(commit `59e928c`+`ca0cd34`)— per-sid 注册哨兵;崩溃/超时窗口有残余

**曾经的问题**:`registerSession` 被多进程并发跑同一 sid(MCP server 自注册 `ensureRegisteredAndProbe` vs SessionStart 钩子)时,同进程 single-flight 挡不到跨进程 → 两进程各走 else 分支 `pickAndClaimAlias` 一个**不同**随机别名 → 会话留 **2 个合法次名**(reaffirm 不清、永久占别名池 + 双 presence join)。危害轻微(两名都路由本会话、消息不丢)但不自愈。

**已做**:`registerSession` 开头加 redis per-sid 哨兵 `SET register:<sid> <token> NX EX 10` 串行化——抢到者挑名注册,没抢到者短等 winner 的 `writeSelf`(~2s 预算,快照 pre 只认 winner 新写的 ≠pre 别名)后复用;释放用 **fencing-token compare-and-delete**(只删自己那把,防慢 winner 误删下一代哨兵、B-1);winner finally CAD、EX 兜底崩溃。与同进程 single-flight 正交叠加。见 [identity.mjs `registerSession`](../lib/identity.mjs) + ARCHITECTURE §6。非空测试 `tests/register-sentinel.test.mjs`(并发→1 名;revert 哨兵→2)。

**残余(仍未根治,窄于无哨兵基线、非回退)**:① **winner 在 `writeSelf` 前崩溃**(I-2)→ loser 等满预算无 winner 新写 → 落到自己裸 impl,此窗口(死 winner 的 EX 未过期前)到达的**多个并发者各裸 impl** → 首注册残余双认领(thundering herd)。② release 主名 + 跨进程并发的极窄组合(I-1 已由 pre-快照大幅收敛,但崩溃边角仍可能返回临时不一致的 newPrimary,winner 最终纠正)。**根治候选**:loser 改「等哨兵键消失(winner 已 CAD=终态)再读 self」而非仅等新别名,并对崩溃-EX 与 winner-完成两种「哨兵消失」加区分标记;或引入注册代次序号。**一箭双雕**:该候选还顺带消掉 resume-keptOld 并发下 loser 空转满 2s 预算的纯延迟(winner keptOld 完成即 CAD 释放→loser 立即读到终态 self,不必等满预算)。当前残余触发需「winner 恰在 writeSelf 前崩溃」的窄窗口,危害仍是良性双认领,推迟。

---

## 2. Windows 原生 CC 下 `bash` 包装可用性

**背景**:本次把 hooks.json 四钩子 + .mcp.json mcp server 的 command 统一改为 `bash "…/scripts/run-js.sh" …`。当前上下文 WSL/Linux,`bash` 恒可用。

**风险**:原生 Windows CC(非 WSL)下若 `bash` 不在 PATH,四钩子 + mcp server 会**全废**(回到本次修复前的同款症状)。

**触发条件**:未来需支持原生 Windows CC 时。

**建议做法**:加 `.cmd` 分派(Windows 侧 command 用 `.cmd` 包装同样的 runtime 探测),或改用一个 node/bun 皆可解释的跨平台包装入口。届时同步更新 [ARCHITECTURE §14](ARCHITECTURE.md) 与 README 运行时说明。
