---
title: 构建/安装改造 — 去提交派生物（标准 Node + 自动 npm install + 自动 bundle，git-ignored）
date: 2026-06-17
author: golden-otter
status: **FALSIFIED**（对抗复审 + 实机核验击穿核心前提 §3；不可按本文落地，见下方横幅）
---

> ## ⛔ 证伪横幅（2026-06-17，golden-otter）
>
> **本文是构建/安装返工的 v1，已被 [v2 设计](./2026-06-17-build-install-rework-v2-design.md) 取代——v2（路 C′：删 bundle + 依赖装进 `${CLAUDE_PLUGIN_DATA}`）才是真正实施落地（提交 `decb51f`）并经后续演进（默认 bun、锚定 PLUGIN_DATA、删 NODE_PATH）成为现行设计的那一版。本 v1 仅留作错误推理留痕，勿据以实施。** 当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §3/§14 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
>
> 本文 §3 的 linchpin「裸入口可解析仓库 node_modules / `../../../common/lib`」**只在本地开发仓库成立，对本项目实际使用的 marketplace 加载路径不成立**。实机核验 `~/.claude/plugins/cache/neighbors-marketplace/neighbors/<hash>/`：
> - cache **只拷了 `plugins/neighbors/` 内容**，**无 `node_modules`、无 `common/`**；
> - cache **含 bundle**（`.mcp.json` 指向它）**与镜像 `scripts/lib/`**（钩子靠它）。
>
> 故 **bundle + 镜像不是「被当源提交的可删冗余」，而是让插件在 cache 拷贝模型下自包含的承重机制**——git-ignore 掉它们 = cache 里无物可跑 = marketplace 安装直接崩。§1 的根因诊断半错，Model B 在 marketplace 下比现状更脆。
>
> 正确路径(待重写)：若要「标准 Node + 自动 npm install」且保持 marketplace，需用 CC 官方 `${CLAUDE_PLUGIN_DATA}` + `NODE_PATH` + SessionStart 装依赖范式，并把 `package.json`/`common/lib` **下沉进 `plugins/neighbors/`**(消除穿出 plugin root 的引用)；之后 bundle 与镜像方可双删。**该范式须先实机核验 CC 确实注入 `CLAUDE_PLUGIN_DATA` 且对 server/钩子尊重 `NODE_PATH`，不得再按文档自洽假设。**
>
> 下文 §1–§12 保留作为「错误推理留痕」，勿据以实施。

# 构建/安装改造设计

## 1. 问题（现状缺陷）

仓库当前把 **44 个纯派生物提交进 git**：

- 2 个 `plugins/neighbors/mcp/*.bundle.mjs`（esbuild 内联 SDK/zod/ulid/lib）
- 42 个 `plugins/neighbors/scripts/lib/*`（`common/lib` 的镜像副本，供裸钩子 `import './lib/'`）

`.gitignore` 只挡 `node_modules/`，没有 lifecycle 脚本（仅手动 `npm run build`）。

后果链（本项目实际在咬）：派生物入库 → 改源必须 rebuild 并一并提交派生物 → 多会话共享一个工作树时，谁 rebuild 谁就让 `bundle-freshness` 测试「短暂红」→ 催生 read→query 落地时那段「过渡红、最后统一 build 收口、别人别合并」的跨会话协调舞步。**根因是「派生物被当源提交」，不是「有 bundle」。**

附带潜伏 bug：镜像里的 `scripts/lib/ulid.mjs` 仍 `import from 'ulid'`，而钩子写消息路径（`send-core.mjs`）会摸到它 → 装到无 `node_modules` 的机器上该钩子崩。即「裸跑零依赖钩子」并非真零依赖，与 redis-external 同款未声明的 BYO-node_modules 脆弱性。

## 2. 目标

标准 Node 项目形态：**git 只跟踪源 + 锁文件 + 配置**；`node_modules`、bundle、镜像全部 **git-ignored 的自动生成产物**。配置正确（一次安装）即可被 Claude Code 正确加载。漂移面与跨会话 build 协调痛苦归零。

前提变更（用户已明确）：**不再要求「零安装拷贝即跑」**；允许 `npm install`。

## 3. 唯一需用户确认的设计岔口：要不要保留 bundle

~~linchpin 已实测：裸入口 `plugins/neighbors/mcp/*.mjs` 能从插件目录向上解析到仓库 `node_modules` 的 ulid/zod/SDK/eta（`createRequire().resolve` 全 ✅）。故两条都可行：~~（现：此 linchpin 只在本地仓库成立、marketplace cache 不成立，已被证伪；且裸 ESM `import` 两 runtime 都不走 `NODE_PATH`，须 `createRequire().resolve` shim——见 v2 实施记录）

| | **Model A：自动 bundle（用户所述，本文主线）** | **Model B：无 bundle，裸跑 + node_modules** |
|---|---|---|
| 运行时载体 | git-ignored bundle（自动构建） | 裸 `.mjs` 直接 import 源与 node_modules |
| 改源后生效 | **需重建 bundle**（本地、不入库，故无提交协调） | **即时生效**，无构建步 |
| 启动开销 | 钩子少量更快（单文件 spawn） | 钩子每次解析 ~10 lib 文件（多几十 ms） |
| 漂移面 | 提交层零；本地仍有「改源忘重建」（mtime guard 可兜） | **彻底零**（无派生物可陈旧） |
| 复杂度 | prepare + 引导钩子 + 重建触发 | 仅 prepare 装依赖；无构建逻辑 |

**设计建议（golden-otter）**：纯论「做对做好」，**Model B 更优**——既然 auto-install 已提供运行时 node_modules，bundle 唯一净收益是钩子启动微提速，却换回「改源必重建」这一整类本可消灭的陈旧态。Model B 让「编辑源即生效」，是最简且无派生物的正确形态。

**但本文按用户明示的 Model A 写主线**；§4–§8 为 Model A 方案，Model B 差异在 §9 标注。请在复审后二选一定稿。

## 4. 目标仓库状态（Model A）

**Git 跟踪（源）**：
- `common/lib/**`（单一真相，**删除镜像 `scripts/lib/`**）
- `plugins/neighbors/mcp/*.mjs`、`plugins/neighbors/scripts/*.mjs`（裸源；钩子源仍可 `import './lib'`，由构建解析——见 §6 钩子打包决定）
- `package.json`（运行时依赖入 `dependencies`）+ `package-lock.json`
- `.mcp.json` / `hooks/hooks.json` / `.claude-plugin/plugin.json` / `commands/`
- `build/build.mjs`、`docs/`、`tests/`

**生成、git-ignored**：`node_modules/`、所有 bundle 产物、镜像（若保留）。
建议产物统一进 `dist/`（或就地 `*.bundle.mjs` 但 ignore），语义清晰=「dist 即派生」。

## 5. 依赖归位

`package.json`：将运行时依赖从 `devDependencies` 提到 `dependencies`——`@modelcontextprotocol/sdk`、`zod`、`ulid`、`eta`（eta 现 vendored，可保持 vendored 或转正，二选一即可）；`redis` 留 `optionalDependencies`。`esbuild` 留 `devDependencies`（仅构建期）。`node:sqlite` 内建、无需声明。

## 6. 钩子打包决定（Model A 内的子选择）

- **6a 删镜像、钩子也打 bundle**（推荐）：5 个钩子各产一个 git-ignored bundle，内联其 lib 闭包；`hooks.json` 指向 bundle。**镜像概念整体消失**，所有运行时入口统一为「源 → bundle」。钩子源保留 `import './lib'`（构建时解析）。
- **6b 保留镜像但 git-ignore + 自动 assemble**：改动最小，但保留两份运行时 lib（镜像供钩子 + 内联进 server bundle）的机械。

推荐 6a：模型统一、无镜像、钩子启动更快。

## 7. 自动安装 + 自动构建触发

CC 不替插件跑 `npm install`，故「自动」需两层载体：

**7a `package.json` lifecycle**：
```json
"scripts": {
  "build": "node build/build.mjs",
  "prepare": "node build/build.mjs"   // npm install 后自动构建
}
```
`npm install` → 装依赖 → 自动 build。标准 Node 语义，CI 与人工 setup 一条命令即齐。

**7b SessionStart 引导钩子**（竞态安全，使「自动 npm install」对 CC 透明）：
新增 `scripts/ensure-build.mjs`，挂 SessionStart 首位：
- `key = hash(package-lock.json 内容 + build/build.mjs 内容)`；
- 查哨兵 `${NEIGHBORS_DIR}/.bootstrap@<key>`（`.claude/neighbors/` 已 git-ignored）；
- 哨兵在 → O(1) no-op（稳态每会话仅一次 stat）；
- 哨兵缺 → 用项目现成 `createJsonExclusive`（O_EXCL）抢独占锁；持锁者跑 `npm ci && npm run build`、写哨兵、释放；并发会话阻塞后见哨兵即跳过；
- 失败（网络/npm 非零退出）→ **不写哨兵、醒目报错并 `exit` 非零**，绝不留半成品态。

代价：首次 / lockfile 变更后那一次 `npm ci` 慢（~10–30s 阻塞 SessionStart），哨兵保证只一次。

**保守替代**（若不接受 hook 内跑 npm）：`ensure-build.mjs` 只检测缺失/陈旧并打印「请运行 `npm install`」后非零退出，不自动跑。可预测、无慢钩子，但不及「全自动」。

## 8. 测试迁移

- **删** `bundle-freshness` 的 (a)(b)（「提交 bundle==源」「镜像==源」字节相等）——派生物不再提交，断言失去对象。
- **保留并重指** (c) 可执行冒烟：经 MCP 协议调 `send`，确认打包产物真能跑（捕获 CJS/ESM 运行时崩）。Model A 下对「构建出的 bundle」跑；Model B 下对裸入口跑。
- **新增构建确定性/存在性测试**：`npm run build` 可复现（同输入同字节：tmp 内构建两次比对），且产物存在、入口可 import。取代「忘重建」的旧代理断言。
- `plugin-assets.test.mjs`：已从**裸** `neighbors-server.mjs` import `handlers`，基本不受影响；确认其引用路径在新结构下仍成立。
- `build/build.mjs` 导出（`ENTRIES`/`LIB_SRC`/`LIB_DEST`/`listLibFiles`）被测试引用：随镜像删除需同步重构这些导出与 `assembleLib`。

## 9. Model B 差异（若改选 B）

- 删 `build/build.mjs`、`esbuild` devDep、**全部 bundle 概念**、镜像；`prepare` 仅 `npm ci`（或留空，setup 文档写 `npm install`）。
- `.mcp.json` 指向裸 `mcp/*.mjs`；`hooks.json` 已指裸 `scripts/*.mjs`，仅把钩子源的 `import './lib/'` 改为 `import '../../../common/lib/'`（约 45 处，机械替换）。
- `ensure-build.mjs` 退化为「确保 node_modules 在」（哨兵键仅 lockfile-hash）。
- 测试：删确定性/freshness 全部；冒烟对裸入口跑。
- 收益：改源即生效、零派生物、最简；代价：放弃钩子启动微提速、运行时强依赖 node_modules 存在。

## 10. 迁移步骤（有序，Model A）

1. `package.json`：deps 归位 + 加 `prepare`。
2. `.gitignore`：加 bundle 产物 + 镜像目录（+ 保持 node_modules）。
3. `git rm --cached` 移除 44 个跟踪派生物（**不删工作树文件**，仅去跟踪）。
4. 【6a】改 `build/build.mjs`：产钩子 bundle、删 `assembleLib`/镜像逻辑、调整导出。
5. 改 `hooks.json` / `.mcp.json` 指向 git-ignored 产物（dist）。
6. 新增 `scripts/ensure-build.mjs` + 挂 SessionStart 首位（竞态设计见 §7b）。
7. 重写测试（§8）。
8. CI：`npm ci && npm run build && npm test`。
9. 全绿 + 可执行冒烟过 → 按 fine-grained staging 分阶段提交。

## 11. 协调（落地前）

footprint 触及 `package.json`/`.gitignore`/`build/`/`.mcp.json`/`hooks.json`/每钩子/freshness 测试 + 删 44 跟踪文件。此刻共享热区在途：crimson-hawk(read→query)、azure-lynx(删 reply)、olive-owl(锁增强)已收口或近收口；indigo-bear 已预告 messages.mjs **全文件重写**排队。`build/` 漂移根治是 scarlet-heron 的域。

落地排序：**等在途 messages/server 改动落 main、文件进稳定期**后再做；开工前广播预告 + 锁住要碰文件 + 与 scarlet-heron 对齐 build/ 归属。本改造与 messages 重构正交（不碰 messages 内容），但都改 `build/`/测试，需串行。

## 12. 留给对抗复审证伪的点

1. **§7b 引导钩子并发/失败半成品态**：N 会话同启 → O_EXCL 锁 + 哨兵是否真串行化 `npm ci`？持锁者中途崩（锁文件残留）怎么恢复？失败路径是否绝不写哨兵？
2. **哨兵 keying**：`git pull` 改了 `package-lock.json` 或 `build.mjs` 后，key 变 → 是否必触发重建？只 keylockfile 会漏掉纯源改动（Model A 的「改源忘重建」本地陈旧）——要不要把源集合 hash 纳入 key？
3. **CC 加载路径**：`${CLAUDE_PLUGIN_ROOT}` 指向 git-ignored dist 产物 + 运行时解析 node_modules，在用户实配（本地仓库插件 / marketplace）下是否真成立？勿用「我自洽假设」当判据，需独立 oracle（实跑 / CC 文档）。
4. **Model A vs B 取舍**：复审是否认同 B 更优、A 的 bundle 收益是否撑得起「改源必重建」的复杂度？
5. **共享工作树 + git-ignored bundle**：多会话同树，一方重建 bundle 改了另一方运行中 server 用的产物——较现状（提交 bundle）是改善还是仅平移？
