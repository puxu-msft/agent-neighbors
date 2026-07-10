# Deferred Backlog — intercom

推迟的次要特性 / 非关键改进 / 已知残余。每条含背景 + 触发条件 + 建议做法,便于将来直接实施。

---

## 1. ✅ 已解决(commit `59e928c`)— per-sid redis 注册哨兵消除跨进程双认领

**曾经的问题**:`registerSession` 被多进程并发跑同一 sid(MCP server 自注册 `ensureRegisteredAndProbe` vs SessionStart 钩子)时,同进程 single-flight 挡不到跨进程 → 两进程各走 else 分支 `pickAndClaimAlias` 一个**不同**随机别名 → 会话留 **2 个合法次名**(reaffirm 不清、永久占别名池 + 双 presence join)。危害轻微(两名都路由本会话、消息不丢)但不自愈。

**根治**:`registerSession` 开头加 redis per-sid 哨兵 `SET register:<sid> NX EX 10` 串行化——抢到者挑名注册,没抢到者短等 winner 的 `writeSelf`(~2s 预算)后 `readSelf` 复用其别名;哨兵 EX 兜底崩溃、winner finally del。与同进程 single-flight 正交叠加。见 [identity.mjs `registerSession`](../lib/identity.mjs) + ARCHITECTURE §6。**跨进程双认领非空测试**已捆绑落地(`tests/register-sentinel.test.mjs`:并发注册→1 别名;revert 哨兵→2,revert-red/fix-green 成立)。

---

## 2. Windows 原生 CC 下 `bash` 包装可用性

**背景**:本次把 hooks.json 四钩子 + .mcp.json mcp server 的 command 统一改为 `bash "…/scripts/run-js.sh" …`。当前上下文 WSL/Linux,`bash` 恒可用。

**风险**:原生 Windows CC(非 WSL)下若 `bash` 不在 PATH,四钩子 + mcp server 会**全废**(回到本次修复前的同款症状)。

**触发条件**:未来需支持原生 Windows CC 时。

**建议做法**:加 `.cmd` 分派(Windows 侧 command 用 `.cmd` 包装同样的 runtime 探测),或改用一个 node/bun 皆可解释的跨平台包装入口。届时同步更新 [ARCHITECTURE §14](ARCHITECTURE.md) 与 README 运行时说明。
