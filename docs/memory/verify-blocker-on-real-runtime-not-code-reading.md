---
name: verify-blocker-on-real-runtime-not-code-reading
description: 对抗复审的 BLOCKER 即便代码事实全对，也可能对 runtime 行为判断错——用真产物在真 runtime 上验，别只读代码；附 bun createRequire.resolve 查全局缓存+auto-install 这条 gotcha
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 87b5fb91-f05e-40ef-a4f4-9e2f68a2af50
---

给 acp-adapter 做 copy-and-run bundle 时，两轮 ecc:architect 对抗复审 + 我逐条 ground-truth 核实，得出一个 BLOCKER：claude-agent SDK 只经 `require.resolve(import.meta.url)` 找自带平台包、**零消费** `CLAUDE_CODE_EXECUTABLE`、无 PATH 回退（`sdk.mjs` 的 `if(!kg){…or.resolve…;if(!eo)throw "Native CLI binary…not found"}`，我都亲自 grep 核过）→ 结论「裸拷 3MB bundle 到无 node_modules 的机器，第一次真对话必抛 Native-CLI-not-found」。**代码事实全对，结论却整体错。**

翻案的是非空「built≠runs」冒烟：产物是 `bun build --target=bun`、由 **bun** 执行，而 **bun 的 `createRequire(import.meta.url).resolve()` 除了上溯 node_modules，还会查 bun 全局安装缓存 `~/.bun/install/cache` 并按需 auto-install**——所以把 bundle 拷到 `/tmp`（零 node_modules）仍解析到 claude、copy-and-run 直接可用，逃生阀降级成 override（离线/钉扎/纯 node 才必需——**node 确实没有此回落，从 /tmp 跑 `Cannot find module`**）。

**教训（普适）：**
- **代码事实 ≠ runtime 行为。** BLOCKER 是 node 语义的代码阅读，漏了 runtime(bun) 特有的解析回落。哪怕复审严、我也 ground-truth 核过代码，只要没在**真 runtime 跑真产物**，一个决定「特性是否成立/架构」的结论可能整体反。采纳这类 subagent BLOCKER 前，用真产物+真 runtime 验一遍（见 skill `verifying-authoritative-claims`（含「通过/空/干净不自证」）、skill `.claude/skills/intercom-test-discipline`（独立 oracle）、skill `spec-plan-exec-workflow`（完成前对抗复审））。
- **非空「built≠runs」冒烟值得写。** 「clean build 就等于能跑」是假前提；跑 dist/* 真产物的冒烟兜住了它。它不是仪式，是唯一发现这个翻案的手段（[[revert-fix-to-prove-test-non-vacuous]] 同源）。
- **富上下文越流越好也体现在这里**：别过早锁死「结论」，让真数据（真跑一次）说话。

**reference gotcha（判断 bun-run bundle 是否自足/可迁移时记得）：** bun `createRequire.resolve` 查 bun 全局缓存 + auto-install（node 只走 node_modules 上溯、失败即抛）——含 optional/native 平台包的 bundle 在装过 bun、`bun install` 过该依赖（或有网络）的机器上往往「自己就能解析」。既有 [[cc-plugin-runtime-deps]] 记了「bun createRequire.resolve 不认 NODE_PATH」，与本条互补（同一 resolver 的两个非直觉面）。
