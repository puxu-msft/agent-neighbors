# Redis 后端配置指南

`intercom` 的存储跑在一层后端无关的抽象上（6 端口：Message / Room / Session / Alias / Lock / Watch，加 2 个内部基座 kvbase/streambase）。**Redis 是默认、主路径**后端——它解除单机约束、支持跨机协作、用服务端 INCR `seq` 抗时钟偏移、用原生 pub/sub 做实时推送。本指南是端到端的**操作手册**；架构原理见 [ARCHITECTURE.md](ARCHITECTURE.md) §5/§13。

> **TL;DR**：什么都不配，默认就是 redis——**本机起一个 Redis 即可用**。要连远端就把 `STORAGE_BACKEND` 设成 `redis://host:port`。Redis 是**唯一**后端，没有文件回退。

---

## 1. 快速上手（三种常见场景）

| 你的情况 | 怎么配 | 说明 |
|---|---|---|
| **本机有 Redis**（默认推荐） | **什么都不用配** | 默认 `STORAGE_BACKEND=redis` → 连 `redis://127.0.0.1:6379` |
| **连远端 / 自定义地址 Redis** | `STORAGE_BACKEND` = `redis://host:port`（TLS 用 `rediss://…`） | 地址**内联进同一个旋钮**，没有单独的 `REDIS_URL` |

**依赖无需手动装**：`redis` 是一等运行时依赖，由插件的依赖自愈机制（`ensure-deps` 预热 + MCP bootstrap 主动确保）自动装进 `${CLAUDE_PLUGIN_DATA}/node_modules`，只装一次。你不需要 `npm install redis`。

启动本机 Redis（任选其一）：
```bash
docker run -d -p 6379:6379 redis:8        # Docker
brew services start redis                  # macOS / linuxbrew
redis-server                               # 直接跑
```

---

## 2. 单旋钮 `STORAGE_BACKEND`（仅 redis 地址内联，非后端开关）

Redis 是唯一后端；这个旋钮**不切换后端**，只**内联 Redis 连接地址**，按值规范化：

| 取值 | 解析 |
|---|---|
| `redis`（**默认**） | 连本地 `redis://127.0.0.1:6379` |
| `redis://host:port` | 连该地址（明文） |
| `rediss://host:port` | 连该地址（TLS） |
| 其它非空值 | 一律规范化为「默认本地 redis 地址」（含旧的 `fs` 值——它不再切换后端，等价于本地默认） |

判定逻辑（`lib/storage/redis/conn.mjs` `redisUrl`）：含 `://` 则取作连接地址，否则一律回落本地默认 `redis://127.0.0.1:6379`。`lib/storage/index.mjs` 的 `backendFor()` 恒返 `'redis'`，无任何后端分支。

---

## 3. 在哪里设

`STORAGE_BACKEND` 是 **userConfig 旋钮**（在 `plugins/intercom/.claude-plugin/plugin.json` 声明，`default: "redis"`）。两条路都行：

- **安装时**：marketplace 安装插件会按 userConfig 提示让你填（直接回车用默认 `redis`）。
- **随时改**：`settings.json` 的
  ```json
  { "pluginConfigs": { "intercom": { "options": { "STORAGE_BACKEND": "redis://10.0.0.5:6379" } } } }
  ```

设好后 Claude Code 自动把它注入为 `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`，**同时到达**：
- MCP server（合并后唯一的 `chat`，含工具 + channel 推送泵）——`.mcp.json` 的 `env` 里也用 `${user_config.STORAGE_BACKEND}` **显式转发**（双保险）；
- 所有钩子脚本（进程环境继承）。

> ⚠️ 关键：必须让两条投递路径（MCP server + 钩子）看到**同一个** Redis 地址。用 userConfig（如上）天然满足；若你改用手动 export 环境变量，务必 export 到**整个会话进程环境**，否则会出现「钩子连一个 Redis、MCP server 连另一个」的分裂。

---

## 4. 跨机协作

跨机靠**键前缀** `intercom:{<repoKey>}:` 做工作区隔离（`conn.mjs` `redisPrefix`）。`repoKey` 取值优先级：

1. 显式 `INTERCOM_NAMESPACE`（见下，部署级覆盖）；
2. 否则该仓库的 **git 根提交哈希**（16 hex）——**同一仓库的所有克隆 / worktree / 机器自动得到同一前缀**，故跨机天然互通、不同仓库天然隔离；
3. 再否则 `local` 兜底（非 git）。

所以跨机零配置：**两台机器克隆同一个 repo + 连同一个 Redis**，就自动在同一 namespace 里互为同伴。

> **隔离边界（须知）**：这是**约定式逻辑隔离，非安全隔离**——共享 Redis 上任何有访问权的客户端都能读任意前缀。多租户安全隔离请用 Redis ACL / 独立逻辑 DB / 独立实例。破坏性运维（`FLUSHDB`）会跨所有 namespace，生产请谨慎。

---

## 5. 高级旋钮（env-only，非 userConfig）

这些不在插件 UI，靠进程环境变量设：

| 变量 | 作用 |
|---|---|
| `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE` | 显式覆盖键前缀的 repoKey（部署级）。非 git 环境，或想强制多机/多仓共用一个 namespace 时，在各机设**相同**值。 |
| `RUNTIME` | 跑 MCP server 与钩子的 JS 运行时偏好：`bun`（默认）/ `node`。**特例 userConfig**：不经 `CLAUDE_PLUGIN_OPTION_*` 行为旋钮、非存储相关。runtime 现由 `scripts/run-js.sh` 探测选定（bun→node），此选项仅当 CC 注入 `CLAUDE_PLUGIN_OPTION_RUNTIME` env（显式设才注入）被 run-js.sh 采纳；可靠强制途径是 `CC_PLUGIN_RUNTIME`（settings.json `env`）。 |

**WatchPort 与 keyspace 通知**：Redis watch 适配器会**尽力** `CONFIG SET notify-keyspace-events KEA` 开启键空间事件以即时唤醒；若 Redis 禁止 `CONFIG`（如托管 Redis），自动**降级为轮询**（略有延迟，功能不受损）。要低延迟就放开 keyspace 通知。

---

## 6. 启动行为与故障排查

**配 redis 但连不上 → 快速失败、绝不带病运行**（`assertBackendReady` / `backend-guard`）：

- **MCP server**：连接前探测一次 Redis，不可达即**非零终止**（server 不假装就绪）。
- **钩子脚本**：`assertBackendOrExit` 探测失败即 `exit 0` **快速退出**（不在 watch 轮询里 `timeoutMs=0` 永久挂起）。

| 症状 | 原因 / 处理 |
|---|---|
| MCP server 起不来 / 报 `STORAGE_BACKEND=redis 但 Redis 不可达` | Redis 没起或地址错。启动 Redis，或核对 `STORAGE_BACKEND` 的地址。 |
| 同伴互相看不见、消息不通 | 多半是地址/namespace 不一致：确认各会话 `STORAGE_BACKEND` 相同、连**同一个** Redis、且在**同一 repoKey**（同仓库或同 `INTERCOM_NAMESPACE`）。 |
| 唤醒有延迟 | Redis 禁了 keyspace 通知 → watch 降级轮询。放开通知即可。 |
| 想确认到底走没走 Redis | 见下「验证」。 |

---

## 7. 验证

**调试 CLI**（后端无关，直接看 Redis 后端是否真在用）：
```bash
CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis \
  bun plugins/intercom/scripts/find-session.mjs <别名> --json
```
能列出会话（非空）即说明 self 记录在落 Redis（`--all` 看全部，`--global` 跨项目）。

**直接查 Redis**：
```bash
redis-cli keys 'intercom:*'          # 看本部署的所有键（按 namespace 前缀分组）
redis-cli keys 'intercom:{<repoKey>}:*'
```

---

> 配置项权威表见 [README.md](../README.md) 的 userConfig 表;架构与端口语义见 [ARCHITECTURE.md](ARCHITECTURE.md) §5(存储抽象层)/§13(配置)。
