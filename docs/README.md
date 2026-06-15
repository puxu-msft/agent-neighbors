# Neighbors 文档

| 文档 | 内容 |
|---|---|
| [`../README.md`](../README.md) | 项目入口：安装、用法、配置、约束（**先看这个**） |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | **当前实现**的单一权威：存储/发现/钩子/工具/GC/配置/线程化/限频/韧性 |
| [`../CHANGELOG.md`](../CHANGELOG.md) | 按能力归类的演进史（SHA 版本化） |
| [`ACCEPTANCE.md`](ACCEPTANCE.md) | 真机验收清单（单测/CI 之外的集成点） |
| [`SUBAGENT.md`](SUBAGENT.md) | subagent 与 neighbors 的边界：为何非邻居、探索发现、可行方案及取舍（决策：不加支持） |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | 开发：构建、测试、bundle、发布 |
| [`archive/`](archive/) | 设计归档（时点快照，仅供溯源；以 ARCHITECTURE 为准） |

## 快速定位代码

| 关注点 | 文件 |
|---|---|
| 路径解析 / 作用域锚定 | `common/lib/paths.mjs` |
| 存储（file-per-message / maildir / 原子写） | `common/lib/store.mjs` |
| 在线发现 / 注册表韧性 | `common/lib/sessions.mjs` |
| 投递 / 未读收集 / 渲染 | `common/lib/deliver.mjs` |
| 发送核心（写消息，两 server 共用） | `common/lib/send-core.mjs` |
| GC（广播水位线 / cur / 死会话） | `common/lib/gc.mjs` |
| 配置解析 | `common/lib/config.mjs` |
| 限频 | `common/lib/ratelimit.mjs` |
| 钩子 | `plugins/neighbors/scripts/on-{session-start,post-tool-use,stop}.mjs` |
| idle 唤醒 / watcher | `plugins/neighbors/scripts/{idle-rewake,watcher-run}.mjs` |
| MCP 工具（chat: send/list/status/read/lock） | `plugins/neighbors/mcp/neighbors-server.mjs` |
| channel 实时推送（研究预览，push + reply） | `plugins/neighbors-channel/mcp/channel-server.mjs` |
