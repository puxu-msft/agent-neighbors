# 贡献指南

## 前置

- **Node ≥ 22**（CI 跑 22/24）。
- **Linux 原生文件系统**：`.claude/neighbors/` 与 `~/.claude/sessions/` 依赖 `rename` 原子性与 `process.kill` 验活；WSL 勿放 `/mnt/c`。
- 安装开发依赖：`npm install`（仅开发期需要——运行时零依赖，见下）。

## 开发循环

```bash
npm test                 # node --test，全部用例 + 覆盖率
npm run build            # 重建自包含 bundle（见下）
```

共享 lib 的唯一真源是 `common/lib/*`（仅 node: 内建、零依赖）。改动 `common/lib/*` 或任一 `plugins/neighbors/mcp/*.mjs` 后**必须** `npm run build` 并提交——构建会 (1) 把 `common/lib` 装配成 `plugins/neighbors/scripts/lib/`（**生成物，勿手改**；核心插件的钩子运行时按 `./lib` 加载它），(2) esbuild 把两个 server 打成自包含的 `plugins/neighbors/mcp/neighbors-server.bundle.mjs`（`chat`）与 `plugins/neighbors/mcp/channel-server.bundle.mjs`（`channel`）（内联 SDK/zod/common-lib，运行时零依赖）。`tests/bundle-freshness.test.mjs` + CI 守护两个 bundle 及 `plugins/neighbors/scripts/lib` 拷贝与源码字节一致；漂移即红。请在 **linux-x64 + 锁定依赖版本**下构建以保证字节可复现。

钩子脚本（`plugins/neighbors/scripts/on-*.mjs`）零依赖，无需打包。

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
