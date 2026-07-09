# Intercom 文档

## 活文档（反映现状，权威）

| 文档 | 内容 |
|---|---|
| [`../README.md`](../README.md) | 项目入口：安装、用法、配置、约束（**先看这个**） |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | **当前实现**的单一权威：存储/发现/钩子/工具/房间/GC/配置/线程化/限频/韧性 |
| [`../CHANGELOG.md`](../CHANGELOG.md) | 按能力归类的演进史（SHA 版本化） |
| [`ACCEPTANCE.md`](ACCEPTANCE.md) | 真机验收清单（单测/CI 之外的集成点） |
| [`redis-backend-config.md`](redis-backend-config.md) | Redis 后端：配置、跨机、keyspace 通知、fail-fast、排查操作手册 |
| [`SUBAGENT.md`](SUBAGENT.md) | subagent 与 intercom 的边界：为何非同伴、探索发现、可行方案及取舍（决策：不加支持） |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | 开发：依赖范式、测试、发布 |
| [`deferred-backlog.md`](deferred-backlog.md) | 推迟的次要特性 / 非关键改进 / 已知残余（每条含背景+触发+建议做法） |
| [`plan-hook-runtime-and-server-selfregister.md`](plan-hook-runtime-and-server-selfregister.md) | 定稿已实施：统一 runtime 探测包装 `run-js.sh` + MCP server 自注册兜底（07-10；待 follow-up 完成后移入 `archive/`） |

## 设计 / 决策记录（已归档 [`archive/`](archive/)，溯源用；与 ARCHITECTURE 冲突一律以后者为准）

| 文档 | 状态 | 内容 |
|---|---|---|
| [`specs/2026-06-25-alias-takeover-design.md`](archive/specs/2026-06-25-alias-takeover-design.md) | **已实现**（见 ARCHITECTURE §6a） | 别名接管 `takeover(alias,to,force)`/`release`：1 sid:N alias（self 存名集）、仅重路由零迁移、默认宽限+force 越限、`to` 在线硬门、preempt 同 EVAL 原子族谱（=历史+审计）、resume CAS 重申防脑裂、`send` 自选 `from`/`status` 设主名、安全性如实声明 intercept-future。经三路对抗审查硬化（§11）+ 7 阶段 TDD 落地 |
| [`channel-centric-architecture-design.md`](archive/channel-centric-architecture-design.md) | **已实现**（见 ARCHITECTURE §7a/§8/§10） | 完整目标架构设计记录：三层消息（私信/聊天室/项目室=广播）、Redis 单后端、channel 中心（send-resolve=commit、per-room 双水位、删 idle-rewake/wait/去重/FS、lock 同步等待+重试、reply 自然消解）；patched-only |
| [`storage-ports-refactor-design.md`](archive/storage-ports-refactor-design.md) | **已实现**（见 ARCHITECTURE §5） | 存储层端口重构研讨记录：6 端口(Message/Room/Session/Alias/Lock/Watch)+ 2 内部基座(kvbase/streambase)、按域实体分、键 taxonomy、分阶段计划 |
| [`wake-direction-keep-asyncrewake.md`](archive/wake-direction-keep-asyncrewake.md) | **未采纳**（channel-centric 取而代之） | 唤醒架构候选 A：保留 asyncRewake、退役 channel——逐能力核对、盲动窗口、机制事实、质询实录 |
| [`wake-direction-keep-channel.md`](archive/wake-direction-keep-channel.md) | **已被取代**（被 channel-centric 完整设计实现） | 唤醒架构候选 B：决策过程记录——五点裁决、结构性死结、patch 依赖账 |
| [`alias-claim-kv-decouple-design.md`](archive/alias-claim-kv-decouple-design.md) | **已实现**（见 ARCHITECTURE §5/§11） | 别名认领与锁子系统解耦：AliasStore 独立 KV 键空间、不再寄生 LockStore |
| [`lock-reply-hook-unification.md`](archive/lock-reply-hook-unification.md) | **已实现后被取代** | Lock/Reply 等待→asyncRewake 钩子统一；channel-centric 后 asyncRewake/reply-wait 已删、lock 改同步、reply 消解 |
| [`archive/`](archive/) | 时点快照 | 更早的设计归档（仅供溯源；以 ARCHITECTURE 为准） |

## 快速定位代码

| 关注点 | 文件 |
|---|---|
| 路径解析 / 作用域锚定 | `plugins/intercom/lib/paths.mjs`、`lib/storage/redis/conn.mjs`（namespace） |
| 存储抽象（6 端口工厂 + redis 适配器） | `plugins/intercom/lib/storage/`（`index.mjs` 工厂；`redis/{message,room,session,alias,lock,watch}.mjs` 端口 + `{kvbase,streambase,conn}.mjs` 基座） |
| 房间模型（私信 / 命名聊天室 / 项目室=广播） | `plugins/intercom/lib/room.mjs`（域层）+ `lib/storage/redis/room.mjs`（端口） |
| 在线发现 / 注册表韧性 | `plugins/intercom/lib/sessions.mjs` |
| 投递 / 未读收集 / 渲染 | `plugins/intercom/lib/deliver.mjs` |
| 发送核心（写消息，`send` 工具 + lock 唤醒路径共用） | `plugins/intercom/lib/send-core.mjs` |
| 资源区段锁 / 心跳 / 别名认领 / 身份 | `plugins/intercom/lib/{locks,heartbeat,lockoverlap,alias-claim,identity}.mjs` |
| GC（房间含广播保留期 / cur / 死会话） | `plugins/intercom/lib/gc.mjs` |
| 双语文案（单一来源 zh/en） | `plugins/intercom/lib/messages.mjs` |
| 配置解析 | `plugins/intercom/lib/config.mjs` |
| 限频 | `plugins/intercom/lib/ratelimit.mjs` |
| 钩子 | `plugins/intercom/scripts/on-{session-start,post-tool-use,stop}.mjs` + `ensure-deps.mjs` |
| MCP `chat` server（`send/list/status/query/lock` + 2 房间工具） | `plugins/intercom/mcp/intercom-server.impl.mjs`（真实现；`intercom-server.mjs`=零依赖 bootstrap） |
| channel 实时推送（push，并入 `chat` server 的推送泵） | `plugins/intercom/mcp/channel-server.impl.mjs`（泵引擎：`pump`/`subscribeKeyspace`/`armChannelPump`，由 `chat` 的 `runStdio` 武装） |
