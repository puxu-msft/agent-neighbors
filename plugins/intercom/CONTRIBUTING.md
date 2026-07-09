# 贡献指南

## 前置

- **运行时：默认 bun、兼容 node（经 `scripts/run-js.sh` 探测）**。MCP server 与钩子脚本经 `scripts/run-js.sh` 选 runtime（`$CC_PLUGIN_RUNTIME`/`$CLAUDE_PLUGIN_OPTION_RUNTIME` 经非空+`command -v` 校验后覆盖 → 探测 bun→node），默认 **bun**。本地开发两者皆可：`bun test`（默认）或 `node --test`（须 **Node ≥ 22**，CI 跑 22/24）。依赖安装始终走 npm（须有 npm）。
- **Linux 原生文件系统**：`.claude/intercom/` 与 `~/.claude/sessions/` 依赖 `rename` 原子性与 `process.kill` 验活；WSL 勿放 `/mnt/c`。
- 整个 Node 项目在 `plugins/intercom/` 下。开发请 `cd plugins/intercom` 再装依赖：`npm install`。

## 开发循环

```bash
cd plugins/intercom
npm install              # npm 安装开发 + 运行时依赖到 plugins/intercom/node_modules
npm test                 # 默认 bun test tests/（全部用例）
npm run test:node        # 兼容：node --test（含覆盖率）
```

两 runtime 都从插件内 `node_modules` 解析依赖。`bun test` 完整兼容现有 `node:test` 套件（全套 pass、零重写）。CI 跑双 runtime 矩阵：`test-node`（Node 22/24）+ `test-bun`（bun）——两者都必须绿。

领域逻辑的唯一真源是 `plugins/intercom/lib/*`（仅 `node:` 内建、零第三方依赖；Redis 客户端按 runtime 懒加载——bun 用内置 `Bun.RedisClient`（经自包含 shim `lib/bun-redis-compat/`，加载 0ms）、node 用 `await import('@redis/client')`）。**无构建步骤、无 `npm run build`、无 bundle、无 `scripts/lib/` 镜像**——曾有的 2 个 esbuild bundle + 42 个 `scripts/lib/` 镜像（共 44 派生物）连同 `bundle-freshness.test.mjs` 已全部删除。改 `lib/*` 或 `mcp/*.mjs` 后直接提交即可，无派生物需重建。

**运行时与依赖范式（C′）**：运行时由统一包装 `scripts/run-js.sh` 探测选定（`$CC_PLUGIN_RUNTIME` → `$CLAUDE_PLUGIN_OPTION_RUNTIME`，均须非空 + `command -v` 可解析才采纳 → 探测 bun→node → `exec`），`.mcp.json` 与 `hooks.json` 的 `command` 均为 `bash "…/run-js.sh" "…/入口.mjs"`——**不再裸用 `${user_config.RUNTIME}`**（CC 不回落 hooks command 的 default 会致四钩子全废，见 ARCHITECTURE §14）。代码两 runtime 通用（只用 `node:` 内建 + 相对 import + vendored 依赖）。运行时依赖（`@modelcontextprotocol/sdk`、`zod`、`@redis/client`）在生产由 SessionStart 首位钩子 `scripts/ensure-deps.mjs` 用 `npm ci --omit=dev`（单一 `package-lock.json`，两 runtime 解析一致）装进 `${CLAUDE_PLUGIN_DATA}/node_modules`（pid+TTL 自愈锁 + lockfile-hash 哨兵，只装一次）。**命令路径 bun 上用内置 `Bun.RedisClient`（不读 `node_modules`）**，故 bun 上钩子零 redis 包加载；`@redis/client` 仅 node 命令路径 + keyspace 模式订阅（pump，Bun 无 `pSubscribe`）才加载。**依赖解析锚定 `${CLAUDE_PLUGIN_DATA}`、不再靠 `NODE_PATH`**：bun 的 `createRequire().resolve` 不认 `NODE_PATH`（node 认、bun 不认），裸 ESM `import` 两 runtime 也都不走——故 `mcp/_deps.mjs` 把 `createRequire` 锚在 `${CLAUDE_PLUGIN_DATA}` 走标准 `node_modules` 树查找解析 SDK/zod，`.mcp.json` 已删除 `NODE_PATH`。MCP server 入口三段拆分：`mcp/*-server.mjs` = `node:` 零依赖 bootstrap（等哨兵就绪 → 动态 import 真实现）；`mcp/_deps.mjs` = 锚定解析 shim（带探测+回落）；`mcp/*-server.impl.mjs` = 真实现。无 `CLAUDE_PLUGIN_DATA` 时 `_deps` 回落本文件锚点、从仓库 `node_modules` 解析。

钩子脚本（`scripts/on-{session-start,post-tool-use,stop}.mjs` + `ensure-deps.mjs`）零第三方依赖（`ulid` 已 vendor 进 `lib/vendor/`；Redis 客户端 bun 用内置 `Bun.RedisClient`、node 才懒加载 `@redis/client`），拷贝即跑、无需 install、不打包。`find-session.{mjs,sh}` 诊断 CLI 在 `plugins/intercom/scripts/`。

## 测试约定

- TDD：先写失败用例（RED）→ 最小实现（GREEN）→ 重构。
- 纯逻辑抽成可注入参数的纯函数（如 `formatAge`/`broadcastWaitSeconds`/`shortRef`），便于确定性测试。
- 每个会话/进程态用临时目录隔离（见 `tests/helpers.mjs`、各 `beforeEach`）。
- **`aliveState`/liveness 类测试须设干净临时 `CLAUDE_CONFIG_DIR` + `INTERCOM_PROJECT_DIR`**：`tests/helpers.mjs` 的 `registerActive`/`localPidLiveness` 在 `CLAUDE_CONFIG_DIR` 未设时会读真实 `~/.claude/sessions` → 误读宿主真实会话、活性判定不确定。任何用 `aliveState` 的测试须先隔离这两个 env。
- **改全局 env 的测试务必恢复基线**（不只是 `delete`）：`STORAGE_BACKEND`/`INTERCOM_PROJECT_DIR`/`CLAUDE_CONFIG_DIR` 等改动须在 `after`/`finally` 恢复到**确定基线**（如 `STORAGE_BACKEND = 'redis'`——Redis 单后端下的唯一值，`tests/_setup.mjs` 已全局强制），**不能只 `delete`**——`delete` 后落到的是代码默认值，默认值一旦翻转会让后续用例连错后端。原因见下「两 runner 的隔离模型」。
- **两 runner 的隔离模型（都要会、都要绿）**：`node --test` 默认 `--test-isolation=process`，**每测试文件独立子进程** → 跨文件 `process.env` 天然隔离，文件内 `test()` 顺序执行，改 env 不会踩别的文件；`bun test` **单进程**跑所有文件 → 跨文件 `process.env` **共享**，故上一条「恢复基线」纪律**主要为 bun 而立**（node 的进程隔离会掩盖 env 残留，bun 会暴露）。CI 双 runner 矩阵（`test-node` + `test-bun`）都必须绿——两个 runner 都用、都跑，不存在「只用某一个」。

## 发布

本项目**以 commit SHA 版本化**（`plugin.json`/`marketplace.json` 不写 `version`）——**发布 = 提交**，无需手动 bump tag。使用方 `/plugin marketplace update` + `/plugin update` 即拉到最新。详见 [README「版本与更新」](README.md#版本与更新)。

## 代码风格

- 文档与注释用中文。
- 小而内聚的模块；不可变优先；边界处校验输入（别名/sid 白名单、body 上限）。
- 静默失败是 bug：拒绝要响亮且可操作（带原因与补救提示）。

## 评审

实质改动走 subagent 复审（`code-reviewer` 等），且**核查其反馈而非照单全收**。设计/计划的时点记录可放 [`docs/archive/`](docs/archive/)，当前架构更新进 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。文档**陈旧时归档而非删除**——移入 `docs/archive/` 并加现状注解（为何过时/被什么取代），流程见 [`docs/archive/README.md` 的「归档流程」](docs/archive/README.md)。
