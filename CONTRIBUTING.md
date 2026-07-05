# 贡献指南 — my-claude-plugins monorepo

本仓库是 Claude Code 插件 marketplace（monorepo）。本文件讲**如何在本 base 加/维护一个插件**；单个插件的开发细节（构建、测试、依赖范式）见该插件自己的 `CONTRIBUTING.md`（如 [plugins/intercom/CONTRIBUTING.md](plugins/intercom/CONTRIBUTING.md)）。

## 共享工作树纪律（必读）

本仓库常被**多个并发 Claude 会话共享同一 git 工作树**开发。动手前务必读 [CLAUDE.md](CLAUDE.md) 的「核心约束」——一律 pathspec 提交（`git add -- <paths>`，绝不 `git add -A`）、每阶段落绿即提交、碰共享文件前先协调。

## 插件目录约定

```
plugins/<name>/
├── .claude-plugin/plugin.json   # 插件清单（name/description/userConfig 等；不写 version → SHA 版本化）
├── README.md                    # 插件入口：安装、用法、配置、约束
├── CHANGELOG.md                 # 该插件的演进史（可选，按需）
├── CONTRIBUTING.md              # 该插件的开发细节（可选）
├── docs/                        # 该插件的活文档（ARCHITECTURE / 索引 / archive/ 等）
├── mcp/ · lib/ · hooks/ · scripts/ · skills/ · commands/   # 实现（按需）
└── package.json · package-lock.json   # 若插件有 Node 运行时依赖
```

**核心规则：每个插件自包含。** marketplace cache 会整拷 `plugins/<name>/`——**任何穿出 plugin root 的引用（相对 import、依赖、资源）都会在 cache 里断**。运行时依赖装进 `${CLAUDE_PLUGIN_DATA}/node_modules`（由插件自己的 SessionStart 钩子按需 `npm ci`），不依赖仓库根。

## 登记进 marketplace

在 [.claude-plugin/marketplace.json](.claude-plugin/marketplace.json) 的 `plugins` 数组加一条：

```json
{ "name": "<name>", "source": "./plugins/<name>", "description": "<一句话>" }
```

marketplace 名为 `xps-marketplace`。装法：`/plugin install <name>@xps-marketplace`。插件均**不写 `version`**，Claude Code 按 git 源解析为 commit SHA——发布 = 提交。

## 文档与知识落位

沿用 [CLAUDE.md](CLAUDE.md) 的知识路由：插件项目细节 → 该插件 `docs/`；跨插件经验 → 根 `docs/memory/`；触发式流程纪律 → `.claude/skills/`。陈旧文档归档而非删除（移入该插件 `docs/archive/` 并加现状注解）。
