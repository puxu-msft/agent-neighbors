---
name: config-scope-request-vs-session-vs-plugin
description: 设计判断——一个配置该放哪层（请求级 vs 会话级 vs 插件/部署级）；附 neighbors 错配选项的审计
metadata:
  node_type: memory
  type: feedback
  originSessionId: e3d32aad-0d8c-4288-90f0-700751906181
---

新增/复审一个配置开关时，按"决定权归**谁**"给它的**作用域**分类——别把一切都默认成全局插件选项：

- **请求级**：表达**单个**具体动作的意图/紧急度；**发起方**在调用时就知道。→ 做成工具/调用上的参数（存到消息/操作上）。正确例子：`wake`（这条广播是否值得唤醒 idle 收件方）、`expects_reply`、lock `ttl_s`（每次 acquire）。
- **会话级**：某个会话偏好的属性（免打扰、本会话行为）。→ 做成会话属性（如 SessionStart 时种进 `.self`，或专门的工具），而非部署级标志。
- **插件/部署级（正确用法）**：应统一适用的全局保护 / 硬限制 / 拓扑 / 调参。例子：`MESSAGE_MAX_CHARS`、`SESSION_DEAD_TTL`、`HEARTBEAT_TTL`、`SCOPE`。

**Why:** 给一个本质上 per-action 或 per-session 的东西用全局 `CLAUDE_PLUGIN_OPTION_*`，会逼出粗粒度的全有或全无，actor 无法表达其真实意图（如"就为这一条唤醒所有人"）。这是在 broadcast-idle-wake 起初被（错误地）做成插件选项、后改为请求级 `wake` 参数时浮现的（commit cb49218：send/reply `wake` → `m.wake`，`deliver.hasUnread` 据 `m.wake` 门控广播）。

**How to apply:** 加 `CLAUDE_PLUGIN_OPTION_*` 前先问"这是某个动作的**调用方**决定、某个**会话**决定、还是统一的部署策略？"只有第三种才是插件选项。

**项目审计（neighbors `common/lib/config.mjs`）——错配，已交接给 golden-puma（它管 asyncRewake/lock-reply 重设计，这些就住在那儿）：**
- `REQUEST_DEFAULT_TIMEOUT` → 应为**请求级**：等回复多久是每个 `expects_reply` 的事（发起方知道紧急还是可等）；加 `reply_timeout` 参数，全局留作 fallback。`watcher-run --reply-to` 当前硬用 `requestDefaultTimeout()`。
- `IDLE_WATCH`（idleWatchEnabled）→ 应为**会话级**："这个会话是否接受被唤醒"是收件方的免打扰偏好；与 `wake`（发件方的"值得唤醒"）正交。当前是全局开关。
- 较弱：`BROADCAST_MIN_INTERVAL`（紧急绕行可做请求级）、`CONTINUATION_CAP` / `DELIVERY_MODE`（可争论为会话级）。

已正确分层的：lock `ts_s`/`expects_reply`/`wake`（请求级）；保护/限制/调参/拓扑类选项（插件级）。更广的 neighbors 重构状态见 [[storage-1b-carried-followups]]。
