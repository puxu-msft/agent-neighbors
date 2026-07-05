# Bun-native Redis 迁移 — 可行性 spike 结论

> **✅ 已落地（06-25）**：本 spike 的结论已实现并合入 main——命令路径 bun 上用内置 `Bun.RedisClient`（经独立 shim `plugins/intercom/lib/bun-redis-compat/`），keyspace pub/sub 走 `getKeyspaceSubscriber()`（恒 `@redis/client`，因 Bun 无 `pSubscribe`）。生产 commits：`1e4f694`（shim）/ `7b0cbc1`（conn.mjs runtime 选择 + pump seam）/ `473ec4b`（nit）。**当前权威说明见 [docs/ARCHITECTURE.md](../../plugins/intercom/docs/ARCHITECTURE.md) §5 + [CHANGELOG](../../plugins/intercom/CHANGELOG.md)「启动优化：Redis 客户端命令路径 Bun-native」**；本文是落地前的可行性 spike 记录（时点快照，scripts/ 仍可复跑作回归参照）。实测 `on-post-tool-use` 端到端 ~150–200ms → ~40ms。

> 问题：本项目「bun native 为主、node 兼容为辅」。Bun 自带原生 Redis 客户端（`Bun.RedisClient`，内置、加载 0ms）。能否用它替掉 `@redis/client`（npm 包，加载 ~78ms）来削启动成本？
> 对象：Bun `1.3.14`、`@redis/client` `1.6.1`、本地 Redis 7+。证据可复跑（见 §复跑）。
> 背景：先前已把 `redis` umbrella → `@redis/client`（commit `331a208`，每进程省 ~30–40ms）。本 spike 评估更进一步用 Bun 内置客户端。

## TL;DR

| 问 | 答 |
|---|---|
| 性能能省多少？ | 每进程 redis 成本 **~96ms → ~1ms**（`@redis/client`：~78ms 加载 + ~18ms connect；Bun-native：**0ms 加载 + ~0.6ms** connect+首命令）。 |
| 命令语义能等价吗？ | **能。差分 harness 18/18 通过**（对 node-redis 这个独立 oracle）。RESP3-vs-RESP2 返回形状差异是系统性的、但全可在薄 shim 里归一。 |
| 高频钩子受 Bun 限制影响吗？ | **不受**。四个钩子入口的运行时闭包**从不调用 redis pub/sub**——只用 数据命令 + EVAL + scanIterator，这些 Bun-native 全等价。全部高频 win 无拦路。 |
| 唯一的 Bun 限制？ | **Bun pub/sub 不支持模式订阅 `pSubscribe`**（只支持 `subscribe(channel, cb)`）。但模式订阅**仅被长寿命的 MCP server pump**（`channel-server.impl.mjs` 的 `room:*:z`）用——服务器一次性/常驻成本，非高频。 |
| 有事务顾虑吗？ | 无。代码库**零 `.multi()`**（原子性全靠 Lua EVAL）；Bun 缺 MULTI 便捷方法，正好不需要。 |
| 判定 | **值得全面化**，是迄今最大的启动优化，且高频路径（钩子）完全不被 Bun 的 `pSubscribe` 限制影响。门：与 crimson-bear 正在重写的 pump/适配器有时序冲突，须协调、宜在 worktree 做。 |

## 一、性能实测（bun 1.3.14，本地 Redis）

| | 包加载 | connect + 首命令 | 合计/进程 |
|---|---|---|---|
| `@redis/client`（现状） | ~78ms | ~18ms | **~96ms** |
| **Bun-native** | **0ms**（内置） | **~0.6ms** | **~1ms** |

每个钩子（SessionStart / UserPromptSubmit / **每次工具调用的 PostToolUse** / Stop）都付这笔 redis 成本。PostToolUse 端到端估计 **~130ms（Phase 1 后）→ ~50–60ms**（剩 bun 启动 ~10 + import 链 ~25 + ops ~few + connect ~1）。

## 二、命令级语义等价（差分 harness，18/18）

`scripts/parity-harness.mjs` 对同一 Redis、同样操作，经 Bun-native shim 与 `@redis/client`（oracle）各跑一遍、逐项断言相等。覆盖代码库实际用到的 API：`set/get`、`eval`（keys/arguments、嵌套数组、status `OK`、nil）、`sAdd/sMembers/sIsMember/sCard`、`hGet/hSet/hGetAll/hSetNX/hmGet`、`zRangeByScore/zRangeWithScores`、`scanIterator`。

**RESP3-vs-RESP2 差异只 2 处需归一**（已在 `scripts/shim.mjs` 修，修后 18/18）：

| 命令 | Bun（RESP3） | node-redis（RESP2） | shim 归一 |
|---|---|---|---|
| `hSetNX` | `1` / `0` | `true` / `false` | `!!` 强转布尔 |
| `zRangeWithScores` | `[[member,score],…]` 成对 | `[{value,score},…]` | map 成 `{value,score:Number}` |

其余（`hGetAll`→对象、`sMembers`→数组、`SISMEMBER`/`EXISTS`→布尔、EVAL 嵌套/nil/status）Bun 与 node-redis **天然一致**。全面化时须用**全套 contract 测试在 bun 下**验证忠实（不止本 harness 的代表性样本）——self-consistent 不算数，以 node-redis + 契约套件为独立 oracle。

## 三、唯一限制：Bun pub/sub 无模式订阅

`scripts/psubscribe-probe.mjs` 证实：
- ✓ `subscribe(channel, cb)`：受支持，签名同 node-redis，投递 `(message, channel)`，**收得到 keyspace 通知**。
- ✗ `psubscribe(pattern, cb)`：Bun 抛 `Expected additional arguments to be a string or buffer for 'psubscribe'`——Bun 的 `psubscribe` 收变长字符串模式、**不收回调**，模式订阅非受支持特性（[官方文档](https://bun.sh/docs/api/redis) pub/sub 节只列 `subscribe`/`unsubscribe`）。

**影响面极窄**：redis pub/sub 调用点只有两处，全在**服务器侧、长寿命**：
- `mcp/channel-server.impl.mjs`（pump）：exact `subscribe`（inbox）**＋** pattern `pSubscribe('room:*:z')`（一条订阅覆盖所有房间）。
- `lib/storage/redis/watch.mjs`（WatchPort，被 `lock(wait)` 同步 handler 用）：只用 exact `subscribe`。

钩子闭包（`on-session-start`/`on-post-tool-use`/`on-stop`/`on-user-prompt-submit`）**零 pub/sub**。

## 四、推荐架构（待全面化）

- **钩子 + 一切命令操作 → Bun-native**（经 shim 归一形状）：拿到全部高频 win，无 `pSubscribe` 依赖。
- **MCP server 的 pub/sub 连接** 二选一：
  1. **保留 `@redis/client` 专做 pub/sub**（pump + WatchPort 自建一条 node-redis 连接）——server 启动一次性 ~78ms 加载，对长寿命进程可忽略；改动最小。
  2. **pump 房间模式订阅改写成 per-room exact `subscribe` + 成员变更时重订阅**（Bun 支持 exact、已验证收 keyspace）——可彻底去掉 node-redis 依赖，但**会动 crimson-bear 的 pump**。
- shim 落在 `conn.mjs` 单点选择客户端（bun → Bun-native；node → `@redis/client` 兜底），适配器零改。

## 五、现成方案调研（build vs reuse，2026-06）

全面化前先查 npm/GitHub 有没有现成的「node-redis/ioredis 兼容层 over Bun 内置客户端」可复用——**结论：没有，得自己写薄 shim**。

- npm registry text 搜索（`bun redis node-redis compatible` / `ioredis bun adapter` / `node-redis bun shim` 等多组词）+ 直名探测（`bun-redis`/`bun-ioredis`/`ioredis-bun`/`node-redis-bun`/`@bun/redis`…）：唯一存在的 `bun-redis` 是 **2022 年的空壳占位包**（`v0.0.1`、无 readme/repo/deps、从未更新），非真实现。其余命中全是普通 socket 客户端（`ioredis`/`@redis/client`/`@valkey/valkey-glide`/`iovalkey`）——它们都是 **npm 包、各有自己的加载成本**，用任何一个都**得不到** Bun 内置客户端「0ms 加载」的好处（那正是本优化的全部意义）。
- GitHub 仓库搜索（`bun RedisClient node-redis compatible`）：**零匹配**。

故 `scripts/shim.mjs` 这种「薄 shim over `Bun.RedisClient`、只覆盖代码库实际 API 面」是当前唯一路径。面很小（~25 方法 + 2 处 RESP3 形状归一），自维护成本低；无需引入新第三方依赖（反而能在 bun 路径上去掉 redis 包）。

## 六、风险 / 门

- **语义忠实**：shim 须归一**所有**代码触及的 RESP3 类型差，靠全套 contract 测试在 **bun 双跑**验证。
- **协调门**：pump/适配器是 crimson-bear 正在重写的活跃区 → 全面化须协调，宜等其落地后在 worktree 做。
- **Bun pub/sub 实验性**：Bun 文档标注 pub/sub 为 experimental（1.2.23 引入）；exact subscribe 已够 WatchPort，但 pump 若走方案 2 需关注其稳定性。

## 复跑

```bash
cd exp/bun-native-redis
bun scripts/parity-harness.mjs    # 差分:Bun-native shim vs @redis/client → 期望 18/18 pass
bun scripts/psubscribe-probe.mjs  # pub/sub 边界:subscribe ✓ / psubscribe ✗
```

需本地 Redis 在 `127.0.0.1:6379`。harness 从 `plugins/intercom/node_modules` 解析 `@redis/client` 作 oracle，用独立测试 namespace `intercom:{exp-bun-parity}` / `intercom:{exp-bun-psub}` 并自清。

## 文件

- `scripts/shim.mjs` — node-redis 兼容 shim over `Bun.RedisClient`（spike 用，覆盖代码库实际 API 面 + 2 处 RESP3 形状归一）。
- `scripts/parity-harness.mjs` — 差分 parity（Bun-shim vs `@redis/client`）。
- `scripts/psubscribe-probe.mjs` — pub/sub 边界探针。
