# Deferred Backlog — intercom

推迟的次要特性 / 非关键改进 / 已知残余。每条含背景 + 触发条件 + 建议做法,便于将来直接实施。

---

## 1. server 自注册与 SessionStart 钩子跨进程并发双认领(per-sid redis 注册哨兵)

**背景**:`ensureRegisteredAndProbe`(MCP server 启动自注册,见 [ARCHITECTURE §6](ARCHITECTURE.md))与 SessionStart 钩子若跨进程并发跑 `registerSession`(两进程都在 fresh session 无 self 时),各走 else 分支 `pickAndClaimAlias` 一个**不同**随机别名(`claimIfAbsent`=HSETNX,不同名各自成功),各 `setName` 进同一 names HASH,`writeSelf` 后写赢。结果:该会话 names HASH 合法持有 **2 个别名**、self 指向其一,另一个 `sidForAlias` 仍解析到本 sid——**合法次名、非无主孤儿**。下次 resume 的 `reaffirm` 两名皆己有、version 匹配 → **都保留、不清理**([identity.mjs:93-112](../lib/identity.mjs#L93))。

**危害**:轻微——两名都路由到本会话、消息不丢、功能正确;仅永久占别名池一格、可能触发两次 presence join。

**为何推迟**:此竞态**与本次 server 自注册正交**——现状 SessionStart 钩子 + 首次「需别名工具」调用的 resolveAlias 自愈**本就可能并发**双认领,server 自注册只升高概率、未引入新性质。`ensureRegisteredAndProbe` 用 `resolveAlias`(先等钩子 2s→自愈复用别名)已把窗口压到最小:目标失败场景(钩子全挂)无钩子并发、零竞态;正常场景钩子几乎总在 2s 内注册、server readSelf 命中复用。且**同进程** single-flight(`inflightRegister` Map)已正确守卫同进程并发,双认领只存在于**跨进程**。

**根治做法**:`registerSession` 开头加 redis 层 per-sid 注册哨兵——`SET register:<sid> NX EX <短>` 抢到才挑名注册,没抢到则短等后 `readSelf` 复用(`withKeyLock` 是**进程内** Map,挡不住跨进程,不能用)。

**测试(与根治捆绑,复审建议)**:随哨兵修复一起补跨进程双认领测试(导出内部 `registerSession` 或用两 store 客户端绕过 single-flight)——「无哨兵=2 名 / 有哨兵=1 名」正好构成 `revert-fix-to-prove-test-non-vacuous` 的 revert-red/fix-green 非空证据。**现在单独 pin「2 名」会被此 follow-up 反churn,故推迟到捆绑时做**。

---

## 2. Windows 原生 CC 下 `bash` 包装可用性

**背景**:本次把 hooks.json 四钩子 + .mcp.json mcp server 的 command 统一改为 `bash "…/scripts/run-js.sh" …`。当前上下文 WSL/Linux,`bash` 恒可用。

**风险**:原生 Windows CC(非 WSL)下若 `bash` 不在 PATH,四钩子 + mcp server 会**全废**(回到本次修复前的同款症状)。

**触发条件**:未来需支持原生 Windows CC 时。

**建议做法**:加 `.cmd` 分派(Windows 侧 command 用 `.cmd` 包装同样的 runtime 探测),或改用一个 node/bun 皆可解释的跨平台包装入口。届时同步更新 [ARCHITECTURE §14](ARCHITECTURE.md) 与 README 运行时说明。
