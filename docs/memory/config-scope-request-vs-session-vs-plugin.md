---
name: config-scope-request-vs-session-vs-plugin
description: 设计判断——一个配置该放哪层（请求级 vs 会话级 vs 插件/部署级），按「决定权归谁」分类
metadata:
  node_type: memory
  type: feedback
  originSessionId: e3d32aad-0d8c-4288-90f0-700751906181
---

新增/复审一个配置开关时，按「决定权归**谁**」给它的**作用域**分类——别把一切都默认成全局插件选项：

- **请求级**：表达**单个**具体动作的意图/紧急度；**发起方**在调用时就知道。→ 做成工具/调用上的参数（存到消息/操作上）。正确例子：`wake`（这条广播是否值得唤醒 idle 收件方）、`expects_reply`、lock `ttl_s`（每次 acquire）。
- **会话级**：某个会话偏好的属性（免打扰、本会话行为）。→ 做成会话属性（如 SessionStart 时种进 `.self`），而非部署级标志。
- **插件/部署级（正确用法）**：应统一适用的全局保护 / 硬限制 / 拓扑 / 调参。例子：`MESSAGE_MAX_CHARS`、`LIVENESS_TTL`、`SCOPE`（注：旧例 `SESSION_DEAD_TTL`/`HEARTBEAT_TTL` 双阈值已被单一 `LIVENESS_TTL` 取代，见 ARCHITECTURE §13）。

**Why:** 给一个本质上 per-action 或 per-session 的东西用全局 `CLAUDE_PLUGIN_OPTION_*`，会逼出粗粒度的全有或全无，actor 无法表达其真实意图（如「就为这一条唤醒所有人」）。这在 broadcast-idle-wake 起初被错做成插件选项、后改为请求级 `wake` 参数时浮现（commit cb49218）。

**How to apply:** 加 `CLAUDE_PLUGIN_OPTION_*` 前先问「这是某个动作的**调用方**决定、某个**会话**决定、还是统一的部署策略？」只有第三种才是插件选项。

（本项目具体的 neighbors 配置错配审计——`REQUEST_DEFAULT_TIMEOUT`→请求级 `reply_timeout`、`IDLE_WATCH`→会话级、channel pump 惊群——已迁入 lock/reply spec `plugins/intercom/docs/archive/lock-reply-hook-unification.md` §5「后续增量」，由 golden-puma 跟踪，不在此重复。）
