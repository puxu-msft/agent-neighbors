# my-claude-plugins — xp 的 Claude Code 插件市场

本仓库是一个 **Claude Code 插件 marketplace（monorepo）**，把多个自研插件集中托管、统一分发。每个插件**自包含**（自带 README / CHANGELOG / docs），代码在 [`plugins/<name>/`](plugins/) 下；仓库根只承载 marketplace 壳与跨插件的协作纪律。

## 插件一览

| 插件 | 一句话 | 文档 |
|---|---|---|
| **intercom** | Agent 会话间通信：让同一仓库内并发的多个 Claude Code 会话互为「同伴」——钩子自主投递 + 可选 `channel` 实时推送、点对点/聊天室/项目室广播、advisory 区段锁。 | [plugins/intercom/README.md](plugins/intercom/README.md) |
| **codex-subagent** | 让一个 Claude 会话**主动发起**私有、task-scoped、运行中可 steer 的 codex subagent（MCP server：`codex_start`/`send`/`poll`/`answer`/`interrupt`/`stop`）。 | [plugins/codex-subagent/README.md](plugins/codex-subagent/README.md) |

## 安装

```
/plugin marketplace add puxu-msft/my-claude-plugins      # 或本地路径
/plugin install intercom@xps-marketplace
/plugin install codex-subagent@xps-marketplace
```

各插件**安装即用**：marketplace cache 整拷 `plugins/<name>/` 即自包含，运行时依赖按需自动装入 `${CLAUDE_PLUGIN_DATA}`。装法/配置/约束详见各插件自己的 README。

## 版本与更新

本 marketplace 内的插件**均不固定 `version` 字段**——Claude Code 按 git 源回退到 **commit SHA 当版本**，每次提交即一个新版本，无需手动 bump。使用方拉最新：

```
/plugin marketplace update xps-marketplace
/plugin update <plugin>        # 然后新开会话让新 hooks/MCP 生效
```

## 在本 base 开发

- **协作纪律（必读）**：本仓库常被多个并发 Claude 会话共享同一 git 工作树开发——共享工作树 git 铁律、同伴协调、知识路由、活文档与归档纪律见 [CLAUDE.md](CLAUDE.md)。
- **加一个新插件**：目录约定、自包含规则、marketplace 登记见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **可复用工作经验记忆库**：[docs/memory/MEMORY.md](docs/memory/MEMORY.md)（每轮自动载入，是背景召回）。
