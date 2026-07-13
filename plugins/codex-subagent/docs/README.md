# codex-subagent 文档

## 活文档(反映现状,权威)

| 文档 | 内容 |
|---|---|
| [`../README.md`](../README.md) | 插件入口：17-tool 高低层两面、pull/push、message/text/completion、durable resume、vendored 说明、安装与配置（**先看这个**） |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | **当前实现**的单一权威：拓扑生命周期 / 11 低层 + 6 高层 / receive policy / 数据流 / 结构化呈现 / durable resume / vendored / 测试分工 |
| [`../CHANGELOG.md`](../CHANGELOG.md) | 按里程碑归类的演进史(SHA 版本化,最新在上) |
| [`ROADMAP.md`](ROADMAP.md) | 前瞻:现状(§5 已完整、无已承诺下一里程碑)+ 指向 BACKLOG 的候选方向 |
| [`BACKLOG.md`](BACKLOG.md) | 推迟清单:候选大特性(messaging ②③ / 容器 sandbox / Windows)、已裁定不做的边界、standing follow-ups(每条含背景+判定+触发) |
| [`../skills/driving-codex-subagent/SKILL.md`](../skills/driving-codex-subagent/SKILL.md) | 消费侧使用纪律:选面决策 + 直驱 poll 循环坑 + handle 计费/收尾 + approval 安全 + 跨会话 resume |
| [`../agents/codex-driver.md`](../agents/codex-driver.md) | `codex-driver` 子代理:上下文隔离的操作员,内部跑完整循环、只回蒸馏结论 |

## 设计 / 决策记录(在源仓 codex-broker,溯源用)

本插件是 codex-broker MCP 面的 drift-guarded vendored 拷贝,设计文档住在源仓;与 ARCHITECTURE 冲突一律以后者为准。

| 文档 | 内容 |
|---|---|
| [ADR-034 codex-mcp-face](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md) | 第四张面的架构决策(为什么):MCP-server 面、task-scoped、直驱 CodexSession;含 2026-07-06 加固节 + 2026-07-07/07-10 amendment |
| [ADR-0001 channel-push-reliability](../../../docs/decisions/0001-channel-push-reliability.md) | 仓库级:channel push 是可靠主交付通道(push 可靠性模型的权威源) |
| [§5 driver-face spec](../../../claude-remote-3rd/docs/spec/2026-07-07-codex-driver-face.md) | 身份感知直驱 + 三张委派面的规格 |
| [push+registry spec](../../../claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md) | server push + durable label→thread registry 规格 |
| [active-messaging spec](../../../claude-remote-3rd/docs/spec/2026-07-10-codex-active-messaging.md) | codex→Claude 主动发声(含 §3 记录的延后通道 ②③ 设计上下文) |

## 归档([`archive/`](archive/),溯源用)

| 文档 | 状态 | 内容 |
|---|---|---|
| [`archive/REVIEW.md`](archive/REVIEW.md) | **已兑现** | 2026-07-06 外部审查(对标官方 codex 插件),P1–P6 + §5 建议全部 shipped(见 CHANGELOG / ADR-034) |

## 快速定位代码(vendored 拷贝在此,改行为去源仓)

| 关注点 | 文件 |
|---|---|
| bootstrap → impl | `mcp/codex-server.mjs`(bootstrap)· `mcp/codex-server.impl.mjs`(buildServer/runStdio) |
| 17-tool 高低层工具面 | `mcp/tools.mjs` |
| manager(容量 / 看门狗 / registry / push) | `mcp/manager.mjs` |
| handle(事件 / push 触发 / gate) | `mcp/handle.mjs` |
| server 构造(DI sdk/zod,drift-guard) | `mcp/_build-server.mjs` |
| codex core(spawn 的 JSONL stdio 客户端) | `codex/{session,connection,transport,events,protocol}.mjs` |
| 断连自退 | `mcp/_exit-on-disconnect.mjs` |
| deps bootstrap / runtime 探测 | `mcp/{_bootstrap,_deps,_ensure-deps-core}.mjs` · `scripts/run-js.sh` |
| 孤儿清扫 / 依赖预热 | `scripts/{sweep-orphans,ensure-deps}.mjs` · `hooks/hooks.json` |
| $0 selfcheck(drift-guard + boot smoke + orphan-sweep) | `test-selfcheck.mjs` |
| vendored 同步 | `scripts/sync-core.mjs` |

> **测试住在源仓**:真·行为 / 契约 / billed E2E 在 [`claude-remote-3rd/codex-broker/scenarios/`](../../../claude-remote-3rd/codex-broker/scenarios/);本插件 `test-selfcheck.mjs` 是 $0 drift-guard + boot smoke。分工见 [`ARCHITECTURE.md §8`](ARCHITECTURE.md)。
