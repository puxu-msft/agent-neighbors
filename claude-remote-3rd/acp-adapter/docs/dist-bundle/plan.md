# Plan: acp-adapter 可拷贝 dist bundle + 驱动的 claude 逃生阀 + node .mjs shim

> 状态：已批准（2026-07-08），**已实施**。经两轮 ecc:architect 对抗复审 + 逐条 ground-truth/PoC 核实达成共识。原始规划文件 `~/.claude/plans/squishy-splashing-whisper.md`。

> **[as-built 修正 2026-07-08]** 实施阶段的非空冒烟测试**推翻了下方 Context 的 BLOCKER-1 前提**。BLOCKER-1 基于 **node** 语义（`require.resolve` 只走 node_modules、无 PATH 回退）得出「裸拷 bundle 第一次真对话必抛 Native-CLI-not-found」。但产物是 `--target=bun`、由 **bun** 运行，而 **bun 的 `createRequire.resolve` 还会查 bun 全局安装缓存 `~/.bun/install/cache` 并按需 auto-install**——实测把 bundle 拷到 `/tmp`（无本地 node_modules）仍成功解析并跑起 claude。所以在装了 bun、`bun install` 过本 SDK（或有网络）的机器上，**copy-and-run 直接可用、无需 env**。`CLAUDE_CODE_EXECUTABLE` 逃生阀因此是**显式 override / 离线钉扎**（对纯 node 仍必需——node 无此回退，实测 FAIL），而非「唯一能找到 claude 的路」。冒烟测试据此改为 cache-independent 的断言（override 生效 + 优先级 + node passthrough）。教训：BLOCKER 是 node 代码事实，但没在**真 bun runtime** 上验证——「built ≠ runs」的冒烟兜住了这个假前提。下方 Context 保留原始推理作历史，以本 banner 为准。

## Context（为什么做，及对抗复审如何改写了它）

acp-adapter（npm 名 `claude-acp`）当前跨机运行只有一条路：从 npm 装、Bun 直跑 `src/*.ts`，要拉 **625 MB** `node_modules`。用户要「在其他机器上用 Bun 快捷运行」= 拷一个小 bundle 过去就跑。

**对抗复审 + 逐条 ground-truth 核实，推翻了初版计划的运行时模型：**

- **这个 app 不是自足的——它在背后驱动一个独立的 229 MB 原生 `claude` 二进制。** SDK 找 claude **只有** `require.resolve(import.meta.url)` 去解析自带平台包 `@anthropic-ai/claude-agent-sdk-<平台>/claude`（`sdk.mjs`：`let kg=u.pathToClaudeCodeExecutable; if(!kg){…or.resolve…; if(!eo) throw "Native CLI binary for ${platform}-${arch} not found. …or set options.pathToClaudeCodeExecutable."}`）。**SDK 零消费 `CLAUDE_CODE_EXECUTABLE`（grep 0）、无 PATH/which 回退（精确 grep 空）。**
- 默认驱动 [src/driver/local-sdk.ts](../../src/driver/local-sdk.ts) 的 `base: Options`（L109-122）**从不设** `pathToClaudeCodeExecutable`。
- D6 懒 spawn（[src/session.ts:414](../../src/session.ts)、[local-sdk.ts:138](../../src/driver/local-sdk.ts)）：`initialize` 握手**不触发** CLI 解析——「握手冒烟」是空测，第一次真对话才炸。本目录恰好装了平台包，源码目录内跑「看着正常」，**掩盖**拷走即断。

**结论**：裸拷 3 MB bundle 到没有 SDK node_modules 的机器，第一次真对话必抛 Native-CLI-not-found。「一个自足文件走天下」在此架构下不成立。

**已定方向（用户拍板）**：目标机**有** claude 二进制；给默认驱动补 **`CLAUDE_CODE_EXECUTABLE` → `pathToClaudeCodeExecutable`** 逃生阀（`if(!kg)` 已验证：设了即用、跳过 require.resolve）。「拷贝即跑」= 拷小 bundle + 目标机有 claude + 设 env 指过去。逃生阀本身是驱动真实缺口。

## 改动清单

### 1. 驱动逃生阀（**真正的 enabler**）— [src/driver/local-sdk.ts](../../src/driver/local-sdk.ts)
在 `base: Options`（L109-122）加条件字段：
```ts
const claudeExe = process.env.CLAUDE_CODE_EXECUTABLE;
...(claudeExe ? { pathToClaudeCodeExecutable: claudeExe } : {}),
```
- 未设 → SDK 维持原 require.resolve（零回归）；设了 → 直接用该路径。
- 与 shim 交互：hybrid tap（`CLAUDE_ACP_SHIM=on`）走 D7 `spawnClaudeCodeProcess` seam；逃生阀作用于 shim-off 默认路径（copy-and-run 走的路径）。shim 子进程 env sanitize 删 `CLAUDE_CODE_EXECUTABLE`（§9.4 防递归）是另一进程，不冲突。注释写明。

### 2. 构建脚本 — [package.json](../../package.json)
**新增专用 shim 打包 entry** `src/shim/standalone-entry.ts` —— 首行 `#!/usr/bin/env node`，body = 现 [bin/claude-acp-shim](../../bin/claude-acp-shim) 的 `import { runStandalone } from "./main.ts"; runStandalone(process.argv.slice(2), process.env).then(...)`。**独立 build entry、不被别处 import**（避免导入含 shebang 模块→语法错）。现有 extensionless `bin/claude-acp-shim`（bun shebang，foreign-Unix）保留不动。

- `"build": "rm -rf dist && bun build src/index.ts --target=bun --outfile dist/claude-acp.js && bun build src/shim/standalone-entry.ts --target=node --outfile dist/claude-acp-shim.mjs && chmod +x dist/claude-acp-shim.mjs"`
  - 主 agent `--target=bun`（含 `src/server/*` 的 `Bun.*`）。PoC：3.0 MB。
  - shim `--target=node`（zero-Bun 依赖，已验证）。**entry 必须是 `.ts`**——PoC 证实无扩展名 entry 被当 asset 原样拷贝。
  - **shebang（PoC 修正）**：bun build **不剥离**源 shebang，`--banner` 叠在 `#!`+`// @bun` **之下**→双 shebang→node SyntaxError。故**不用 `--banner`**：entry 自带 `#!/usr/bin/env node`，bun 原样保留。`chmod +x` 因 SDK 对 `.mjs` 的 `pathToClaudeCodeExecutable` **不 prepend runtime**（`sdk.mjs` `execPath` 计数 0）、直接 `spawn`——shebang+可执行位 load-bearing。
- `"build:check": "bun run build && test \"$(head -1 dist/claude-acp-shim.mjs)\" = '#!/usr/bin/env node' && node --check dist/claude-acp-shim.mjs"`
- `"prepublishOnly": "bun run build"`；`files` 加 `"dist/"`。
- **发布 lifecycle**：`bun publish` 可能不跑 `prepublishOnly` → 文档规定发布走 `npm publish` 或发布前手动 `bun run build`。
- **bin 语义不变**：`bin.claude-acp` 仍指 `src/index.ts`；dist 是 additive 拷贝通道。

### 3. 冒烟测试（**非空测**）— 新增 `test/dist-smoke.test.ts`（`beforeAll` 跑 `bun run build`）
> **[as-built 修正]** 顶部 banner 的前提翻转（bun 经全局缓存/auto-install 解析 claude）令原「负例：不设 env 抛 Native-not-found」**不成立、未采用**。下方划线项为原计划，实际交付的是 cache-independent 的 override 断言。
- **逃生阀 override（判别式 oracle，确定性、cache-independent、无账单）**：`fs.mkdtempSync(path.join(os.tmpdir(), "acp-dist-"))`（repo 树外）拷入 `dist/claude-acp.js`，驱动到第一次 spawn CLI：
  - **正例**：`CLAUDE_CODE_EXECUTABLE` 指打标记即退的小脚本（shebang+x）→ 断言标记文件出现（证 SDK 真 spawn 了**我们指定**的可执行、逃生阀被采纳）。
  - **优先级（原“负例”改造）**：`CLAUDE_CODE_EXECUTABLE` 指**不存在**的路径 → 断言失败信息**包含该 bogus 路径**（证逃生阀**优先于** require.resolve，没有静默回落到缓存里的 claude）。
  - ~~负例：不设 env → 断言抛 `/Native CLI binary for .+ not found/`~~（**未采用**：bun 缓存/auto-install 会解析成功，该断言在开发/CI 机上恒假绿或恒红，非 cache-independent）。
- **node shim passthrough（真 node）**：`spawn` 用显式 `node`（非 `process.execPath`，bun test 下它是 bun），并 `isRealNode` 判别式（`node -e process.versions.bun` == "NODE"）证非 bun。REAL 指 [test/support/fake-claude.mjs](../../test/support/fake-claude.mjs)、断言 stdout==passthrough。无 node 显式 skip。
- 单元 [test/local-query-factory.test.ts](../../test/local-query-factory.test.ts)：设 env → `base.pathToClaudeCodeExecutable`==该值、未设不含该键。
- **import-guard**：grep-guard 断言全 src/bin 无文件 import `standalone-entry`。
- **真 turn E2E** —— **考虑后不做（redundant）**：一度加了 `scenarios/dist-copy-run-e2e.mjs`（拷 dist 到 /tmp、真 claude 跑一轮），但它无增量覆盖——「bundle==源」由 `test/dist-smoke.test.ts` 跑真产物确定性覆盖，「真 claude 一轮」由 `ma-e2e.mjs --live`（现为 Gate B [`test/ma-e2e.test.ts`](../../test/ma-e2e.test.ts) 的 `RC_E2E_BILL=1` 尾）覆盖；claude 经 bun 缓存解析是 SDK+runtime 属性，与 bundle-vs-源无关。除非不信任打包机制（已被 dist-smoke 建立），billed 拷贝跑纯属重复。已移除。

### 4. 活文档回写
- [docs/guide/getting-started.md](../guide/getting-started.md)：加「拷贝 + Bun 快捷运行」，**诚实写明** bundle 不自足、需 claude 二进制、bun 经缓存/auto-install 解析（`CLAUDE_CODE_EXECUTABLE` 为 override）；加安全句（`CLAUDE_CODE_EXECUTABLE` 是 exec sink、operator-trusted）。
- [README.md](../../README.md)：分发章节补 dist + override + node `.mjs` shim 接线；写明 `.mjs` 需目标机 PATH 有 `node`。
- [docs/form-b-shim/design.md](../form-b-shim/design.md) §11：**不宣称整体 as-built**。记 node-可加载 host 已交付，但裸 `spawn`（[main.ts:133](../../src/shim/main.ts)）不复制 SDK prepend-runtime、JS-real-cli 仍失败；修正 §11「`.mjs`→SDK runs node|bun」为「SDK 直接 spawn、shebang+x 必需」（`execPath` 计数 0）。

## Verification
1. `bun run build:check` → 产 dist 双文件、单行 node-shebang、node --check 过。
2. `bun test test/dist-smoke.test.ts` → **正例**标记文件出现、**优先级**失败含 bogus 路径、node shim passthrough 字节相等且真跑 node、import-guard 空。（原「负例抛 Native-not-found」已按顶部 banner 作废。）
3. `bun test` 全量 → 不回归（564 pass）。`bun run typecheck` 绿；`bun run check` 的 lint 有**既有** `spawn-hook.ts` NodeJS-undef 报错（非本次引入）。
4. 手验：`mkdir /tmp/clean && cp dist/claude-acp.js /tmp/clean && cd /tmp/clean && bun claude-acp.js` + ACP client 发一条 prompt → 真出对话响应（bun 经缓存解析 claude；无缓存机器加 `CLAUDE_CODE_EXECUTABLE=$(command -v claude)`）。
5. `npm pack --dry-run`（`bun run build` 后）→ tarball 含 `dist/`（`files` 白名单胜过 `.gitignore`）。**注意** `bun publish` 可能跳过 `prepublishOnly` → 发布走 `npm publish` 或先手动 `bun run build`。

## 阶段划分（落绿即提交，pathspec 精确暂存）
- **阶段 1**：驱动逃生阀 + 单元测试 → `feat(driver): honor CLAUDE_CODE_EXECUTABLE via pathToClaudeCodeExecutable`。
- **阶段 2**：build 脚本 + package.json + standalone-entry.ts → `build:check` 手验 → `feat(build): single-file bun bundle + node .mjs shim`。
- **阶段 3**：`test/dist-smoke.test.ts` + import-guard → `test(build): non-vacuous dist smoke (turn-reaching + node-real)`。（billed 场景考虑后移除，见 §3。）
- **阶段 4**：活文档回写 → `docs(build): copy-and-run needs external claude; node shim limits`。

## 复审 provenance
两轮 ecc:architect 对抗复审（2026-07-08）：R1 抓出 BLOCKER-1（SDK require.resolve 平台包、非 PATH/env）+ BLOCKER-2（D6 懒 spawn 令握手冒烟空测）+ §3/§4/§5；R2 确认逃生阀闭 BLOCKER-1、非空冒烟闭 BLOCKER-2，并抓 NEW-ISSUE A（错误串真身有插值）/B（临时目录须在 repo 树外）+ 安全句；我 PoC 另修正「bun 不剥离 shebang、无扩展名 entry 被当 asset、SDK 对 .mjs 不 prepend runtime」。全部 AGREED-RESOLVED。
