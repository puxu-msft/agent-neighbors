# 贡献指南 — my-claude-plugins monorepo

本仓库是 xp 围绕 Claude Code 的**三支柱**基地：**① 插件 marketplace**（`plugins/`）、**② Claude 机制探索**（`exp/` PoC / 逆向、`tools/` 工具、`refs/` 参考）、**③ 私有云子项目**（`claude-remote-3rd/`）。三支柱共用同一份共享工作树纪律（下节），但贡献路径各异：

- **加 / 维护插件** → 见本文件「插件目录约定」「登记进 marketplace」；单个插件的开发细节（构建、测试、依赖范式）见该插件自己的 `CONTRIBUTING.md`（如 [plugins/intercom/CONTRIBUTING.md](plugins/intercom/CONTRIBUTING.md)）。
- **加机制探索 / 工具** → 见本文件「探索与工具贡献」。
- **在私有云子项目里贡献** → 直接从 [claude-remote-3rd/](claude-remote-3rd/) 自己的 README / ROADMAP / docs 入，它是自成体系的子项目。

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

## 探索与工具贡献

支柱②的机制探索与工具化：

- **PoC / 逆向** → 落 [`exp/<topic>/`](exp/)，每个自成一目录；**结论落地**（`findings/*.md` 或该目录 README），别只留在会话里。原始二进制提取片段（Anthropic 专有）**仅本地、不入库**——`.gitignore` 已忽略这类派生物，只提交分析结论与可复现脚本。
- **打磨成型的工具** → 收进 [`tools/<name>/`](tools/)（自带 README 说明用途 / 用法），如 `unbun`、`channels-patch`。
- **参考资料** → [`refs/`](refs/)，多为逆向 / 对照用的外部快照，通常本地专有、不入库。

## 文档与知识落位

沿用 [CLAUDE.md](CLAUDE.md) 的知识路由：插件 / 子项目项目细节 → 其自己的 `docs/`；跨支柱经验 → 根 `docs/memory/`；触发式流程纪律 → `.claude/skills/`。陈旧文档归档而非删除（移入对应的 `docs/archive/` 并加现状注解）。
