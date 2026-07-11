---
name: prefer-async-await
description: 用户希望 JS/TS 项目尽可能用 async/await 语法
metadata: 
  node_type: memory
  type: feedback
  originSessionId: c347b910-593a-45a7-a563-bf641b42c08a
---

用户希望 JS/TS 项目**尽可能使用 async/await 语法**（而非 `.then()` 链、回调、或为规避异步而用同步替身如 `createRequire` 同步加载 ESM）。

**Why:** async/await 可读性更好、错误处理更直观（try/catch）、是现代 JS/TS 的主流惯用法。

**How to apply:** 写异步代码默认 async/await；新加的懒加载优先 `await import()` 而非同步 `createRequire`。**例外**：当存在硬约束使 async 不可行时（如本仓库 intercom 的 `deliverBatch` 被 `deliver.mjs` 同步调用、而 `deliver.mjs` 是同伴在改的禁区，迫使渲染器保持同步 → 无法 `await import` Eta），须把冲突显式摆给用户裁定，而非默默用同步替身。本会话即据此把「messages.mjs Eta 同步 createRequire 懒加载」方案交用户决定，用户选择跳过该优化。
