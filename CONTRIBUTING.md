# 贡献指南

## 前置

- **Node ≥ 22**（CI 跑 22/24）。
- **Linux 原生文件系统**：`.claude/neighbors/` 与 `~/.claude/sessions/` 依赖 `rename` 原子性与 `process.kill` 验活；WSL 勿放 `/mnt/c`。
- 整个 Node 项目在 `plugins/neighbors/` 下。开发请 `cd plugins/neighbors` 再装依赖：`npm install`。

## 开发循环

```bash
cd plugins/neighbors
npm install              # 安装开发 + 运行时依赖到 plugins/neighbors/node_modules
npm test                 # node --test，全部用例 + 覆盖率（从插件内 node_modules 解析依赖）
```

领域逻辑的唯一真源是 `plugins/neighbors/lib/*`（仅 `node:` 内建、零第三方依赖；`redis` 仅 `await import('redis')` 懒加载）。**无构建步骤、无 `npm run build`、无 bundle、无 `scripts/lib/` 镜像**——曾有的 2 个 esbuild bundle + 42 个 `scripts/lib/` 镜像（共 44 派生物）连同 `bundle-freshness.test.mjs` 已全部删除。改 `lib/*` 或 `mcp/*.mjs` 后直接提交即可，无派生物需重建。

**运行时依赖范式（C′）**：运行时依赖（`@modelcontextprotocol/sdk`、`zod`；`redis` 可选）在生产由 SessionStart 首位钩子 `scripts/ensure-deps.mjs` 用 `npm ci --omit=dev` 装进 `${CLAUDE_PLUGIN_DATA}/node_modules`（pid+TTL 自愈锁 + lockfile-hash 哨兵，只装一次），`.mcp.json` 设 `NODE_PATH` 指向它。MCP server 入口三段拆分：`mcp/*-server.mjs` = `node:` 零依赖 bootstrap（等哨兵就绪 → 动态 import 真实现）；`mcp/_deps.mjs` = `createRequire().resolve`（走 `NODE_PATH`）+ `import(fileURL())` 解析 SDK/zod（裸 ESM `import` 不走 `NODE_PATH`）；`mcp/*-server.impl.mjs` = 真实现。无 `CLAUDE_PLUGIN_DATA` 时 bootstrap 视为 dev、从仓库 `node_modules` 解析。

钩子脚本（`scripts/on-*.mjs`、`idle-rewake.mjs`、`watcher-run.mjs`、`ensure-deps.mjs`）零第三方依赖（`ulid` 已 vendor 进 `lib/vendor/`、`redis` 懒加载），拷贝即跑、无需 install、不打包。`find-session.{mjs,sh}` 诊断 CLI 在 `plugins/neighbors/scripts/`。

## 测试约定

- TDD：先写失败用例（RED）→ 最小实现（GREEN）→ 重构。
- 纯逻辑抽成可注入参数的纯函数（如 `formatAge`/`broadcastWaitSeconds`/`shortRef`），便于确定性测试。
- 每个会话/进程态用临时目录隔离（见 `tests/helpers.mjs`、各 `beforeEach`）。
- 改 `userConfig` 的测试务必 `try/finally` 清理环境变量，防泄漏到其他用例。

## 发布

本项目**以 commit SHA 版本化**（`plugin.json`/`marketplace.json` 不写 `version`）——**发布 = 提交**，无需手动 bump tag。使用方 `/plugin marketplace update` + `/plugin update` 即拉到最新。详见 [README「版本与更新」](README.md#版本与更新)。

## 代码风格

- 文档与注释用中文。
- 小而内聚的模块；不可变优先；边界处校验输入（别名/sid 白名单、body 上限）。
- 静默失败是 bug：拒绝要响亮且可操作（带原因与补救提示）。

## 评审

实质改动走 subagent 复审（`code-reviewer` 等），且**核查其反馈而非照单全收**。设计/计划的时点记录可放 [`docs/archive/`](docs/archive/)，当前架构更新进 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。
