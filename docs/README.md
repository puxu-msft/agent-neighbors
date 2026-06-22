# Neighbors 文档

| 文档 | 内容 |
|---|---|
| [`../README.md`](../README.md) | 项目入口：安装、用法、配置、约束（**先看这个**） |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | **当前实现**的单一权威：存储/发现/钩子/工具/GC/配置/线程化/限频/韧性 |
| [`../CHANGELOG.md`](../CHANGELOG.md) | 按能力归类的演进史（SHA 版本化） |
| [`ACCEPTANCE.md`](ACCEPTANCE.md) | 真机验收清单（单测/CI 之外的集成点） |
| [`SUBAGENT.md`](SUBAGENT.md) | subagent 与 neighbors 的边界：为何非对等会话、探索发现、可行方案及取舍（决策：不加支持） |
| [`storage-ports-refactor-design.md`](storage-ports-refactor-design.md) | **存储层端口重构目标设计**（三轮研讨定稿）：6 端口(Message/Room/Session/Alias/Lock/Watch)+ 2 内部基座(kvbase/streambase)、按域实体分、键 taxonomy、分阶段计划 |
| [`channel-centric-architecture-design.md`](channel-centric-architecture-design.md) | **已决策的完整目标架构**:三层消息(私信/聊天室/项目室=广播)、Redis 单后端、channel 中心(send-resolve=commit、per-room 双水位、删 idle-rewake/wait/去重/FS、lock 同步等待+重试、reply 自然消解)；patched-only。实现蓝图 |
| [`wake-direction-keep-asyncrewake.md`](wake-direction-keep-asyncrewake.md) | 唤醒架构候选 A(**被否决对照**):保留 asyncRewake、退役 channel——逐能力核对、盲动窗口、机制事实、质询实录 |
| [`wake-direction-keep-channel.md`](wake-direction-keep-channel.md) | 唤醒架构候选 B(**已被上面完整设计取代**):决策过程记录——五点裁决、结构性死结、patch 依赖账 |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | 开发：依赖范式、测试、发布 |
| [`archive/`](archive/) | 设计归档（时点快照，仅供溯源；以 ARCHITECTURE 为准） |

## 快速定位代码

| 关注点 | 文件 |
|---|---|
| 路径解析 / 作用域锚定 | `plugins/neighbors/lib/paths.mjs` |
| 存储（file-per-message / maildir / 原子写） | `plugins/neighbors/lib/store.mjs` |
| 在线发现 / 注册表韧性 | `plugins/neighbors/lib/sessions.mjs` |
| 投递 / 未读收集 / 渲染 | `plugins/neighbors/lib/deliver.mjs` |
| 发送核心（写消息，两 server 共用） | `plugins/neighbors/lib/send-core.mjs` |
| GC（广播水位线 / cur / 死会话） | `plugins/neighbors/lib/gc.mjs` |
| 配置解析 | `plugins/neighbors/lib/config.mjs` |
| 限频 | `plugins/neighbors/lib/ratelimit.mjs` |
| 钩子 | `plugins/neighbors/scripts/on-{session-start,post-tool-use,stop}.mjs` |
| idle 唤醒 / watcher | `plugins/neighbors/scripts/{idle-rewake,watcher-run}.mjs` |
| MCP 工具（chat: send/list/status/query/lock） | `plugins/neighbors/mcp/neighbors-server.mjs` |
| channel 实时推送（push，插件内置第二 server） | `plugins/neighbors/mcp/channel-server.mjs` |
