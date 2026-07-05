---
title: 构建/安装改造 v2 — 标准 Node 项目 + CLAUDE_PLUGIN_DATA 依赖范式（marketplace 自包含）
date: 2026-06-17
author: golden-otter
status: **已实施**（coral-fox，提交 decb51f；C′ 路径；落地时修正 §4a 并扩展若干实证，见下方实施记录）
supersedes: 2026-06-17-build-install-rework-design.md（该 v1 已 FALSIFIED，留作错误推理留痕）
---

> ## ✅ 实施记录（2026-06-17，coral-fox）
>
> 用户拍板**路 C′**。实施提交 `decb51f`，44 派生物（2 bundle + 42 镜像）不再被 git 跟踪，567/567 测试绿，`npm ci`/`npm audit --audit-level=high` 干净。落地时对本设计的**修正与扩展**：
>
> 1. **§4a 被证伪并替换为 shim（命门）**：原文「裸 server `import SDK` 由 NODE_PATH 解析」**不工作**——独立实测（Node 24.16，真 SDK + 后建目录）确认**裸 ESM `import` 不走 NODE_PATH**（`ERR_MODULE_NOT_FOUND`），`NODE_PATH`/`module.globalPaths` 仅对 CJS `require` 生效。实际方案:server 入口三段拆分——`neighbors-server.mjs`/`channel-server.mjs`=node: 零依赖 bootstrap（轮询哨兵→动态 import impl）；`mcp/_deps.mjs`=`createRequire().resolve`（走 NODE_PATH，且对进程启动后才出现的 `${CLAUDE_PLUGIN_DATA}/node_modules` 也命中）+ `import(pathToFileURL(...))` 解析 SDK/zod；`*.impl.mjs`=真实现。`.mcp.json` 仍需 NODE_PATH（供 createRequire.resolve 搜 PLUGIN_DATA）。
> 2. **§5 风险1 时序竞态——实测结论**：用 CC 自有 MCP 日志 × SessionStart 钩子 FS 写时刻做自然实验（N=13 干净匹配会话），Δ(serverStart−hookWrite) **双向跨零 [−80,+287]ms**，且数例 server 早于钩子写 cursor → **MCP server 与 SessionStart 钩子并发启动、非串行门控,竞态真实**。化解:bootstrap 在 CC 的 30000ms 连接预算内（默认 28s）轮询哨兵,就绪后才动态 import。（注:自然实验的「巨负 Δ=resume」剔除,精确理由是 cursor 亦被 deliver.mjs 在投递时重写,清洁子集靠「同秒+单连接」双过滤自证,而非 cursor 仅 firstStart 写。）冷装端到端由真机重装确认。**【后续修正,提交 dab8993】此被动轮询方案有真实失败面**:lockfile 变更后哨兵 key 变、钩子没在 28s 内写出新哨兵 → server `exit(1)`、会话内零前进、死锁到要人手动跑 ensure-deps（storage 重构改 redis 依赖后实际触发）。已改为**主动确保者**:bootstrap 缺哨兵时**自己装**（`mcp/_ensure-deps-core.mjs` 共享核心 + 钩子复用同锁、降级为预热），竞态不再是正确性依赖。详见 `docs/ARCHITECTURE.md` 与 `docs/memory/cc-plugin-runtime-deps.md`。
> 3. **布局偏差（自包含）**:因「裸 ESM import 不走 NODE_PATH」同理适用于**测试**(根 tests 的 `import SDK` 解析不到插件内 node_modules),整个 Node 项目(含 `tests/`)下沉进 `plugins/neighbors/`,测试 import 改 `../lib`/`../mcp`(非原文设想的「tests 留根、import `../plugins/neighbors/lib`」)。CI 改 `working-directory: plugins/neighbors`。`find-session.{mjs,sh}` 诊断 CLI 亦随之入插件。
> 4. **ensure-deps 自包含锁**:§4b 的 pid+TTL 锁就地 node: 实现(未复用 lib/locks.mjs),因 ensure-deps 是「让依赖可用」的命门引导路径,与 lib 解耦避免未来 lib 第三方蔓延把它拖崩;install-mutex 语义本就异于 advisory 资源锁。
> 5. **build/ 删除**:留作与 scarlet-heron(build/ 域)对齐后的收尾(改造后 build.mjs 已死、无 test/CI 引用)。
>
> **后续(2026-06-17,提交 `fc8d9a0`)——默认 runtime 切 bun + resolution 改锚定 PLUGIN_DATA**:在 C′ 落地之上,把默认运行时从 node 切到 **bun**(兼容 node):`plugin.json` 加 userConfig `RUNTIME`(默认 `"bun"`、可设 `"node"`),`.mcp.json` 与 `hooks.json` 的 `command` 改用 `${user_config.RUNTIME}`——零配置即 bun,设 `RUNTIME=node` 即整体切回。**resolution 从 `NODE_PATH` 改为锚定 `${CLAUDE_PLUGIN_DATA}`**:实测 **bun 的 `createRequire().resolve` 不认 `NODE_PATH`**(node 认、bun 不认),故 `_deps.mjs` 改把 `createRequire` 锚在 `${CLAUDE_PLUGIN_DATA}` 走标准 `node_modules` 树查找解析 SDK/zod(node + bun 双通,带探测+回落),`.mcp.json` **删除 `NODE_PATH`**。依赖安装仍用 npm(`ensure-deps` 的 `npm ci --omit=dev` 不变,运行时只决定 JS 怎么执行)。测试双 runtime:`npm test`=`bun test tests/`(默认)、`npm run test:node`=`node --test`(兼容);`bun test` 完整兼容现有 `node:test` 套件(567 全 pass、零重写),钩子/worker 脚本 spawn 改 `process.execPath`(各自自测)。CI 加矩阵 `test-node`(22/24)+ `test-bun`。
>
> 下文 §1–§9 为原始设计(C′ 方向正确,细节以本实施记录为准)。

# 构建/安装改造 v2

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定下「路 C′：删 esbuild bundle，依赖经 npm 装进 `${CLAUDE_PLUGIN_DATA}/node_modules`、`.mcp.json` 用 `NODE_PATH` 解析」，取代已 FALSIFIED 的 [v1](./2026-06-17-build-install-rework-design.md)。
> **现状：已实现、其后核心解析机制再被取代——C′ 方向（无 bundle + 运行时依赖）落地为现行设计，但本文 §4a 的 `NODE_PATH` 方案已不再用：落地即改 `createRequire().resolve` shim，随后（提交 `fc8d9a0`）默认运行时切 bun、解析改为锚定 `${CLAUDE_PLUGIN_DATA}` 走标准 `node_modules` 树查找并删除 `NODE_PATH`（bun 的 `createRequire().resolve` 不认 `NODE_PATH`）；被动轮询哨兵的 bootstrap 亦改为主动确保者（`dab8993`）。这些演进已写入下方实施记录。** 当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §3/§14 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 本文路径/命名 `common/lib`、`plugins/neighbors/`、`NEIGHBORS_*` 均已迁移（现 `plugins/intercom/lib/`、概念「同伴」）。

## 0. 这份文档怎么来的（教训）

v1 方案假设「git-ignore bundle + 运行时解析仓库 node_modules」，被对抗复审 + 实机核验击穿：本项目走 **marketplace cache 拷贝模型**，cache 只含 `plugins/neighbors/`、无 node_modules、无 `common/`。故现状的 **bundle + 镜像是承重件**（让插件在 cache 里自包含），非可删冗余。v2 围绕**实证过的** CC 插件依赖范式重写。

## 1. POC 实证事实（全部独立 oracle，非自洽假设）

| # | 事实 | 证据 |
|---|---|---|
| 1 | neighbors 走 marketplace cache 拷贝 | `installed_plugins.json` 注册 `neighbors@neighbors-marketplace`；`~/.claude/plugins/cache/neighbors-marketplace/neighbors/<hash>/` 装满 commit-hash 快照 |
| 2 | cache 只含 `plugins/neighbors/`，**无 node_modules、无 common/** | 实测 `ls cache/.../neighbors/<hash>/` —— 无这两者 |
| 3 | cache 是**实拷贝**非符号链接 | `0.1.0` 是实目录，非 symlink |
| 4 | 现状靠 bundle（自包含）+ 镜像（lib 入插件，25 文件在 cache）运行 | `.mcp.json` 指 `*.bundle.mjs`；`scripts/lib/ulid.mjs` 在 cache |
| 5 | `CLAUDE_PLUGIN_DATA` 真实、到达 MCP 子进程 | 项目自有设计文档用 `/proc/<pid>/environ` 实读证实；全 cache 11 处引用 |
| 6 | `.mcp.json` 的 `env` 是**合并非替换** | 同上 /proc 实测：子进程同时含继承的 `CLAUDE_PLUGIN_*` 与显式 env |
| 7 | 裸入口本地可解析仓库 node_modules（仅本地，**marketplace 不成立**） | `createRequire().resolve` 本地 ✅；cache 中无 node_modules 故不适用 |

**核心推论**：marketplace 下「运行时要有 node_modules」唯一正解 = 用事实 5/6 —— 依赖装进 `${CLAUDE_PLUGIN_DATA}/node_modules`，`.mcp.json`/`hooks` 用 `NODE_PATH` 指向它。**一旦如此，bundle 不再必要**（裸入口 + NODE_PATH 即可解析），且 common/lib 搬进插件内后**镜像也不必要**。

## 2. 用户须在新会话决定的上游岔口（A vs C′）

两条路最优解不同，**这是比「要不要 bundle」更上游的真岔口**：

### 路 A —— 改为纯本地 `--plugin-dir` 分发
- 放弃 marketplace cache；CC 就地加载仓库（node_modules/common/lib 原位可解析）。
- 则 v1 的「标准 node + git-ignored bundle/裸跑」**自然成立**：删 bundle+镜像、git-ignore node_modules、本地 `npm install`、裸跑或本地 build。
- **代价**：失去 marketplace 一键分发；每个使用者须 clone 仓库 + `npm install` + 配 `--plugin-dir`。
- 适合：只你（或少数开发者）本地用，不对外分发。

### 路 C′ —— 保持 marketplace + CLAUDE_PLUGIN_DATA 依赖范式（推荐，匹配你历次诉求）
- 保留 marketplace；用事实 5/6 在运行时把依赖装进 PLUGIN_DATA。
- 实现「标准 node + 自动 npm install」，**同时删 bundle 与镜像**，单一真相。
- **代价**：SessionStart 引导钩子跑 `npm ci`（首次 ~10–30s）+ 解决「server 启动 vs 依赖就绪」时序竞态（见 §5 风险）。
- 适合：继续对外作为 marketplace 插件分发。

**golden-otter 推荐 C′**：你反复要「标准 node + 自动 npm install + 能被 CC 正确使用」，且现状就是 marketplace 分发——C′ 同时满足，且比现状（提交 44 派生物）更干净。A 更简但改变分发方式。**下文 §3–§6 详 C′；A 的差异在 §7。**

## 3. 目标仓库布局（路 C′）

关键动作：**消除一切穿出 plugin root 的引用**（cache 拷不到的根因）。

**搬迁**（单一真相，全进插件内）：
- `common/lib/**` → `plugins/neighbors/lib/**`（lib 物理进插件 → 删镜像、删 `../../../` 穿越）。
- `package.json` + `package-lock.json` → `plugins/neighbors/`（插件自描述依赖）。
- `build/`：C′ 不再需要 esbuild bundle，可删（或保留供本地可选打包）。

**git 跟踪**：上述源 + 裸 `mcp/*.mjs` + 裸 `scripts/*.mjs` + 引导钩子 + `.mcp.json`/`hooks.json`/`plugin.json`/`commands/` + `docs/` + `tests/`。
**git-ignore（生成）**：`node_modules/`（含 `${CLAUDE_PLUGIN_DATA}` 下的）。**无 bundle、无镜像**。

**import 改写**：
- 裸 server `mcp/*.mjs`：`../../../common/lib/X` → `../lib/X`（15 处/文件）。
- 裸钩子 `scripts/*.mjs`：`./lib/X` → `../lib/X`（7–11 处/文件，5 文件）。
- 测试 `tests/*`：`../common/lib/X` → `../plugins/neighbors/lib/X`（~128 处，机械替换）。

## 4. 运行时依赖范式（路 C′ 核心）

**4a `.mcp.json`** 加 `NODE_PATH`（env 合并，事实 6 保证继承 env 仍在）：
```json
"env": {
  "NODE_PATH": "${CLAUDE_PLUGIN_DATA}/node_modules",
  "NEIGHBORS_PROJECT_DIR": "${CLAUDE_PROJECT_DIR}",
  "...": "（现有其余 env 原样）"
}
```
~~裸 server `import '@modelcontextprotocol/sdk'`/`zod` → 由 NODE_PATH 解析到 PLUGIN_DATA。~~（现：裸 ESM `import` 两 runtime 都不走 `NODE_PATH`，须 `createRequire().resolve` shim；且最终改为锚定 `${CLAUDE_PLUGIN_DATA}` 树查找、`.mcp.json` 删除 `NODE_PATH`——见上方实施记录）

**4b SessionStart 引导钩子** `scripts/ensure-deps.mjs`（**必须 node: 零依赖**，因依赖尚未装；挂 SessionStart 首位）：
- 目标 = `${CLAUDE_PLUGIN_DATA}/node_modules`；源 = 插件内 `package.json`+`package-lock.json`。
- key = hash(`package-lock.json`)；哨兵 `${CLAUDE_PLUGIN_DATA}/.deps@<key>`。
- 哨兵在 → O(1) no-op。缺 → 抢 **pid+TTL 自愈锁**（不可用裸 O_EXCL，须含 pid+心跳，防持锁者崩死锁——复审 §12.1）；持锁者 `npm ci --prefix ${CLAUDE_PLUGIN_DATA}`（或 cp package*.json 到 PLUGIN_DATA 后 `npm ci`）→ 成功才写哨兵；失败清半成品 node_modules + 非零退出，绝不写哨兵。
- 并发会话：阻塞后见哨兵即跳过。

**4c 钩子运行时依赖**：钩子只用 `../lib`（搬迁后 lib 在插件内）。lib 唯一第三方是 `ulid`。两种处理：
- **首选 vendored**：把 `ulid` 仿 eta 先例 vendor 进 `lib/vendor/ulid.mjs` → 钩子**真零第三方依赖**，不依赖 PLUGIN_DATA、不受 4b 时序竞态影响（钩子永远能跑）。
- 备选：钩子也设 NODE_PATH（hooks.json command 包 env）——但引入时序耦合，不如 vendored。
→ **强烈建议 vendored ulid**：把唯一会受 4b 竞态影响的运行时第三方消灭，钩子彻底自包含。

## 5. 风险（须在新会话实机验证/处理）

1. **server 启动 vs 依赖就绪时序竞态（C′ 头号风险）**：MCP server 可能在 SessionStart 引导钩子装完依赖前就被 CC 启动 → 首次 `import SDK` 失败。须验证 CC 是否「SessionStart 完成后才起 MCP」；若否，server 入口需 node: 预检 + 缺依赖时友好等待/重试，而非顶层 import 即崩。**这是 C′ 能否成立的最后一个未验证点，新会话第一步应实测**（改一版 + 真机重装观察启动顺序）。
2. **pid+TTL 自愈锁**：持锁者跑 npm 中途崩 → 锁须能被后续会话凭 pid-liveness/TTL 接管（项目有 `heartbeat`/`waits` 原语可复用），裸 O_EXCL 不够。
3. **`npm ci` 失败留半成品 node_modules**：失败路径须清理（`rm -rf` 目标）再退出，否则反复半失败。
4. **首次 SessionStart 阻塞 ~10–30s**：可接受度？或拆为「首启提示+后台装、装好前 server 降级」。
5. **共享单工作树**：C′ 把依赖装进 PLUGIN_DATA（每插件单例，非每工作树）——多会话共享同一 PLUGIN_DATA/node_modules，lockfile-hash 哨兵保证只装一次，无 thrash（优于 v1 的本地 bundle 重建）。

## 6. 迁移步骤（路 C′，有序，fine-grained 提交）

1. `git mv common/lib plugins/neighbors/lib`；`git mv package.json package-lock.json plugins/neighbors/`。
2. vendor `ulid` 进 `lib/vendor/`，改 `lib/ulid.mjs` 引 vendored。
3. 机械改写 import：server（`../lib`）、钩子（`../lib`）、测试（`../plugins/neighbors/lib`）。
4. 删镜像 `scripts/lib/`、删 `git rm --cached` bundle、删 `build/`（或留作可选本地打包）。
5. `.gitignore` 加 `**/node_modules`；移除 bundle/镜像跟踪。
6. 写 `scripts/ensure-deps.mjs`（§4b，pid+TTL 锁 + 哨兵 + npm ci 进 PLUGIN_DATA）+ 挂 SessionStart 首位。
7. `.mcp.json` 加 `NODE_PATH`（§4a）；`.mcp.json`/`hooks.json` 入口从 `*.bundle.mjs` 改裸 `*.mjs`。
8. 重写测试：删 bundle-freshness（a/b）+ 镜像断言；保留可执行冒烟（对裸入口跑）；新增「依赖范式」测试（mock PLUGIN_DATA + NODE_PATH 解析）。
9. **实机重装验证**：真机 `/plugin` 重装 neighbors，观察 server 是否起、钩子是否跑、时序竞态（风险 1）是否现形。
10. 全绿 + 实机过 → 分阶段提交。

## 7. 路 A 差异（若选 A：纯本地 --plugin-dir）

- 不搬 package.json/common/lib（原位即可，CC 就地加载）。
- 删 bundle+镜像+build（裸跑）或保留本地 git-ignored bundle。
- 钩子 `./lib` → `../../../common/lib`；裸跑靠仓库 node_modules（本地原位，事实 7 成立）。
- 无 PLUGIN_DATA、无引导钩子、无时序竞态——最简。
- 须改分发文档：使用者 clone + `npm install` + `claude --plugin-dir`。
- marketplace.json 可保留供本地 marketplace（指向就地，**但须确认 CC 本地 marketplace 是否仍 cache 拷贝**——若拷贝则退回 C′ 困境；新会话需实测「本地 marketplace 是否就地 vs 拷贝」）。

## 8. 与 sqlite 的关系

本改造是 sqlite 后端的**前置**：改造后依赖范式清晰，`node:sqlite`（内建、本机 Node 24 已验证）零额外安装即可用；`better-sqlite3`（原生 addon）即便在 C′ 也仍是问题（PLUGIN_DATA 里装原生 addon 须跨平台编译），故仍推 `node:sqlite`。sqlite 待本改造落地后再起。

## 9. 落地协调（执行会话须做）

footprint：搬迁 common/lib + package.json、改全部 server/钩子/测试 import、删 44 派生物、新增引导钩子。与在途 messages.mjs 重构（indigo-bear 排队全文件重写）、read→query、锁增强**强冲突**。执行会话须：等共享热区落 main 进稳定期 → 广播预告 + 锁住 `plugins/neighbors/**` 相关 → 与 scarlet-heron（build/ 域）对齐 → 落地前对 v2 方案再拉一次独立对抗复审（尤其风险 1 时序竞态的实测结论）。
