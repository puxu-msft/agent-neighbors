# CLAUDE.md — intercom 插件专属指引

`intercom` 是一个 Claude Code 插件（单一 MCP server `chat` + 钩子，让同一仓库内并发的多个 Claude 会话互为「同伴」协作；`channel` 实时推送泵已并入 `chat`）。

- **当前架构与实现细节**：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（本插件内单一权威）。
- **文档索引**：[docs/README.md](docs/README.md)（README / CHANGELOG / ACCEPTANCE / redis 配置 / SUBAGENT / 设计归档）。
- **演进史**：[CHANGELOG.md](CHANGELOG.md)（按能力归类、SHA 版本化）。
- **开发（构建/测试/依赖范式 C′）**：[CONTRIBUTING.md](CONTRIBUTING.md)。

## 开发纪律 skill（intercom 专属）

以下触发式纪律现居**仓库根** `.claude/skills/`（待后续归位本插件），做对应工作前用 Skill 工具调用取完整 how-to：

- **`intercom-sweep`** — 改名/删符号（尤其 MCP 工具名/导出名）、修归一化或比较类 bug、blanket replace、声称「扫干净了」前:全仓全类型 grep + 逐 hit triage。
- **`intercom-test-discipline`** — 写改测试、判 wire/协议/消息格式正确性:测行为不 byte-pin 模板、wire 用独立 oracle、reviewer 修复建议先自验。

## 回指仓库级纪律

**共享工作树 git 铁律、同伴协调、知识路由、活文档与归档纪律是仓库级的**，见根 [../../CLAUDE.md](../../CLAUDE.md)——本插件开发同样必须遵守。跨插件工作经验记忆库见根 [../../docs/memory/MEMORY.md](../../docs/memory/MEMORY.md)。
