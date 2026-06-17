# Redis 后端配置指南

`neighbors` 的存储跑在一层后端无关的抽象上（5 端口：KV / Message / Lock / Liveness / Watch）。**Redis 是默认、主路径**后端——它解除单机约束、支持跨机协作、用服务端 INCR `seq` 抗时钟偏移、用原生 pub/sub 做实时推送。本指南是端到端的**操作手册**；架构原理见 [ARCHITECTURE.md](ARCHITECTURE.md) §5/§13。

> **TL;DR**：什么都不配，默认就是 redis——**本机起一个 Redis 即可用**。要连远端就把 `STORAGE_BACKEND` 设成 `redis://host:port`。完全不想用 Redis 就设成 `fs`。

---

## 1. 快速上手（三种常见场景）

| 你的情况 | 怎么配 | 说明 |
|---|---|---|
| **本机有 Redis**（默认推荐） | **什么都不用配** | 默认 `STORAGE_BACKEND=redis` → 连 `redis://127.0.0.1:6379` |
| **连远端 / 自定义地址 Redis** | `STORAGE_BACKEND` = `redis://host:port`（TLS 用 `rediss://…`） | 地址**内联进同一个旋钮**，没有单独的 `REDIS_URL` |
| **不想用 Redis（单机文件后端）** | `STORAGE_BACKEND` = `fs` | 二等回退：零依赖、单机、无需 Redis 服务；失去跨机/实时推送 |

**依赖无需手动装**：`redis` 是一等运行时依赖，由插件的依赖自愈机制（`ensure-deps` 预热 + MCP bootstrap 主动确保）自动装进 `${CLAUDE_PLUGIN_DATA}/node_modules`，只装一次。你不需要 `npm install redis`。

启动本机 Redis（任选其一）：
```bash
docker run -d -p 6379:6379 redis:8        # Docker
brew services start redis                  # macOS / linuxbrew
redis-server                               # 直接跑
```

---

## 2. 单旋钮 `STORAGE_BACKEND`（吃 scheme）

唯一一个旋钮，按值规范化：

| 取值 | 解析 |
|---|---|
| `redis`（**默认**） | 连本地 `redis://127.0.0.1:6379` |
| `redis://host:port` | 连该地址（明文） |
| `rediss://host:port` | 连该地址（TLS） |
| `fs` | 文件后端，不连 Redis |
| 其它非空值 | 一律规范化为 `redis`（连本地） |

判定逻辑（`lib/storage/index.mjs` `backendFor` + `lib/storage/redis/conn.mjs` `redisUrl`）：值为 `fs` → fs；否则 → redis，含 `://` 则取作连接地址、否则回落本地默认。

---

## 3. 在哪里设

`STORAGE_BACKEND` 是 **userConfig 旋钮**（在 `plugins/neighbors/.claude-plugin/plugin.json` 声明，`default: "redis"`）。两条路都行：

- **安装时**：marketplace 安装插件会按 userConfig 提示让你填（直接回车用默认 `redis`）。
- **随时改**：`settings.json` 的
  ```json
  { "pluginConfigs": { "neighbors": { "options": { "STORAGE_BACKEND": "redis://10.0.0.5:6379" } } } }
  ```

设好后 Claude Code 自动把它注入为 `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`，**同时到达**：
- 两个 MCP server（`chat` 与 `channel`）——`.mcp.json` 的 `env` 里也用 `${user_config.STORAGE_BACKEND}` **显式转发**（双保险）；
- 所有钩子脚本（进程环境继承）。

> ⚠️ 关键：必须让两条投递路径（MCP server + 钩子）看到**同一个**后端。用 userConfig（如上）天然满足；若你改用手动 export 环境变量，务必 export 到**整个会话进程环境**，否则会出现「钩子走 Redis、channel server 走 fs」的分裂。

---

## 4. 跨机协作

跨机靠**键前缀** `neighbors:{<repoKey>}:` 做工作区隔离（`conn.mjs` `redisPrefix`）。`repoKey` 取值优先级：

1. 显式 `NEIGHBORS_NAMESPACE`（见下，部署级覆盖）；
2. 否则该仓库的 **git 根提交哈希**（16 hex）——**同一仓库的所有克隆 / worktree / 机器自动得到同一前缀**，故跨机天然互通、不同仓库天然隔离；
3. 再否则 `local` 兜底（非 git）。

所以跨机零配置：**两台机器克隆同一个 repo + 连同一个 Redis**，就自动在同一 namespace 里互为邻居。

> **隔离边界（须知）**：这是**约定式逻辑隔离，非安全隔离**——共享 Redis 上任何有访问权的客户端都能读任意前缀。多租户安全隔离请用 Redis ACL / 独立逻辑 DB / 独立实例。破坏性运维（`FLUSHDB`）会跨所有 namespace，生产请谨慎。

---

## 5. 高级旋钮（env-only，非 userConfig）

这些不在插件 UI，靠进程环境变量设：

| 变量 | 作用 |
|---|---|
| `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_<PORT>` | **逐端口覆盖**全局后端。`<PORT>` ∈ `KV` `MESSAGES` `LOCKS` `LIVENESS` `WATCH`。如 `..._WATCH=fs` 把 watch 单独留在本机 FS。仅在你清楚每个端口语义时用——**跨机一致应 5 端口都 redis**。 |
| `CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE` | 显式覆盖键前缀的 repoKey（部署级）。非 git 环境，或想强制多机/多仓共用一个 namespace 时，在各机设**相同**值。 |
| `CLAUDE_PLUGIN_OPTION_RUNTIME` | 跑 MCP server 与钩子的 JS 运行时：`bun`（默认）/ `node`。是 userConfig，但作用于 `.mcp.json`/`hooks.json` 的 `command` 字段，非存储相关。 |

**WatchPort 与 keyspace 通知**：Redis watch 适配器会**尽力** `CONFIG SET notify-keyspace-events KEA` 开启键空间事件以即时唤醒；若 Redis 禁止 `CONFIG`（如托管 Redis），自动**降级为轮询**（略有延迟，功能不受损）。要低延迟就放开 keyspace 通知，或把 `STORAGE_BACKEND_WATCH=fs` 留在本机。

---

## 6. 启动行为与故障排查

**配 redis 但连不上 → 快速失败、绝不带病运行**（`assertBackendReady` / `backend-guard`）：

- **MCP server**：连接前探测一次 Redis，不可达即**非零终止**（server 不假装就绪）。
- **钩子脚本**：`assertBackendOrExit` 探测失败即 `exit 0` **快速退出**（不在 watch 轮询里 `timeoutMs=0` 永久挂起）。

| 症状 | 原因 / 处理 |
|---|---|
| MCP server 起不来 / 报 `STORAGE_BACKEND=redis 但 Redis 不可达` | Redis 没起或地址错。启动 Redis，或核对 `STORAGE_BACKEND` 的地址，或临时设 `fs` 回退。 |
| 邻居互相看不见、消息不通 | 多半是后端/namespace 不一致：确认各会话 `STORAGE_BACKEND` 相同、连**同一个** Redis、且在**同一 repoKey**（同仓库或同 `NEIGHBORS_NAMESPACE`）。 |
| 唤醒有延迟 | Redis 禁了 keyspace 通知 → watch 降级轮询。放开通知或 `STORAGE_BACKEND_WATCH=fs`。 |
| 想确认到底走没走 Redis | 见下「验证」。 |

---

## 7. 验证

**调试 CLI**（后端无关，直接看 Redis 后端是否真在用）：
```bash
CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis \
  bun plugins/neighbors/scripts/find-session.mjs <别名> --json
```
能列出会话（非空）即说明 self 记录在落 Redis（`--all` 看全部，`--global` 跨项目）。

**直接查 Redis**：
```bash
redis-cli keys 'neighbors:*'          # 看本部署的所有键（按 namespace 前缀分组）
redis-cli keys 'neighbors:{<repoKey>}:*'
```

---

## 8. 何时用 FS 回退

`STORAGE_BACKEND=fs` 适合：没有 / 不想跑 Redis 的纯单机使用、CI、或离线。代价：失去跨机、失去 channel 实时 pub/sub 推送（退化为钩子投递）。数据落 `<锚>/.claude/neighbors/`（建议 `.gitignore`）。FS 与 Redis 共享同一套契约测试、行为等价（单机内）。

---

## 9. 从 FS 迁移既有数据

此前用 FS 后端(`STORAGE_BACKEND=fs`)积累过消息/状态,切到 Redis 时用一次性脚本 `plugins/neighbors/scripts/migrate-fs-to-redis.mjs` 把**持久用户数据**带过去,不丢历史。

**先停掉所有会话**(脚本会预检源无活会话,有活会话默认拒绝),然后:

```bash
# 先 dry-run 预览(只报不写)
node plugins/neighbors/scripts/migrate-fs-to-redis.mjs --to redis://127.0.0.1:6379 --dry-run
# 确认无误后实迁
node plugins/neighbors/scripts/migrate-fs-to-redis.mjs --to redis://127.0.0.1:6379
```

| flag | 作用 |
|---|---|
| `--to <url>`（必填） | 目标 Redis,吃 `redis://` / `rediss://` scheme |
| `--namespace <ns>` | 覆盖目标键前缀(否则按 git 根派生,同仓库即身份对齐) |
| `--from <dir>` | 覆盖源 FS neighbors 目录(默认 `<锚>/.claude/neighbors`) |
| `--dry-run` | 只报不写 |
| `--force` | 越过「源有活会话」预检(危险:并发迁移可能致投递乱序/别名冲突) |

**搬**:广播历史、信箱(未读 `new`/已读 `cur`,保留 `claimed_ts`)、`status`(含 `ts`)。**幂等**——按消息 id / 别名去重,可重跑(已存即跳)。**不搬**:cursor/chan/cont/self/liveness/锁/订阅/waits/watch 等瞬态状态(会话重启时 SessionStart 自动重建)与别名认领(停机下全部可回收)。消息排序令牌 `_order` 跨后端必然由 Redis 的 `seq` 重铸(按 ULID 升序 publish 保相对序);游标全部重建,故无副作用。

---

> 配置项权威表见 [README.md](../README.md) 的 userConfig 表;架构与端口语义见 [ARCHITECTURE.md](ARCHITECTURE.md) §5(存储抽象层)/§13(配置)。
