# 锁承重原语 POC 研究：文件系统互斥的实测对比与方案裁定

> 背景：neighbors 协作增强（资源区段锁）的整个正确性，压在"获取/偷锁原语在真实文件系统上是否原子独占"这一**经验前提**上。
> audit 警告 `O_EXCL`/`rename` 的原子性在 WSL DrvFs/overlay 上不保证；且本会话此前曾因"想当然"翻车（把 task-notification 的"只带路径"误说成"带正文"）。故在建全特性前，对承重原语做并发压测，**不靠假设**。
> 脚本：`poc.mjs`（wx/rename-verify/fs.watch）、`poc2.mjs`（捕获-rename）、`poc3.mjs`（mkdir）。

## 0. 方法

- 环境：`/home/xp/src/neighbors`（WSL 原生 fs，`stat -f` 报 `ext2/ext3`，即 `.claude/neighbors/` 实际所在 FS）。
- 并发：每轮 spawn N=24 子进程，**busy-spin 屏障**同步到同一墙钟时刻后同时下手，求最大争用；ITERS=40~60 轮。
- 不变量：每轮**恰好 1 个胜者**；任何一轮胜者≠1 即记违例。

## 1. 统一原理（实测钉死）

文件系统互斥只能来自**原子独占**的操作：

| 操作 | 对什么独占 | 实测 | 证据 |
|---|---|---|---|
| `O_EXCL`（`writeFileSync flag:'wx'`）建文件 | **创建** | ✅ 原子独占 | `poc.mjs` Test1：40×24 → 违例 0 |
| `mkdir` 建目录 | **创建** | ✅ 原子独占 | `poc3.mjs`：60×24 → 违例 0 |
| `rename` 的 **源** | **移走一次** | ✅ 独占（源消失，他人 ENOENT） | `poc2.mjs`：60×24 → 违例 0 |
| `rename` 的 **目标**（替换） | — | ❌ **不独占**（最后写者覆盖） | `poc.mjs` Test2：~半数双胜 |
| 写文件后**读回校验** | — | ❌ **不独占**（读撞自身未被覆盖的瞬间） | 同 Test2 |
| `fs.watch` 对 `unlink` | （唤醒底座） | ✅ 可靠 | `poc.mjs` Test3：20/20 触发，均延迟 55ms |

**核心结论：`rename` 对"源"独占、对"目标"不独占。** ∴ `rename` 可用于**捕获已存在的锁**（移走源），**不可**用于**获取/创建锁**（替换目标）。

## 2. 灾难性发现：`rename + 读回校验` steal 实测崩坏

设计 v3/v4 一度采用的 steal 原语 = 写 tmp → `rename(tmp → 共享锁)` → 读回锁内容，==自身则判持有。

实测（`poc.mjs` Test2，40×24）：**每轮约 13/24 个进程都读回到自己的 pid、都判"持有"** —— 违例 40/40，约**半数双持有**。

根因：`rename(tmp → 锁)` 是**替换**语义，文件最终只剩最后一个 renamer 的内容；但许多进程的"读回"恰好发生在"自己刚 rename、下一个还没覆盖"的窗口，于是纷纷读到自己 → 集体误判胜出。**"读回 tie-break"是假象**——它不是 compare-and-swap，POSIX 文件系统没有 CAS。

> 教训：audit 中已有人提示"rename 不是真 CAS"，但仍被拍板采用，以为读回能定胜。**唯有实测的不可预测输出能证伪想当然。** 若不 POC，这会成为整个锁特性的承重假象（advisory 锁的核心保证"互斥"在约半数争用下直接失效）。

## 3. 修正：`捕获-rename（源独占）+ wx` 实测正确

正确的 steal 利用 rename 的**源独占**：

```
steal(陈旧锁 L):
  rename(L → locks/.cap/<lockId>.<nonce>)   // 源只能被移走一次
    成功 → 我独占捕获了 L（他人将得 ENOENT）→ 丢弃捕获内容 → wx 建新锁（必成功）
    ENOENT → 他人已捕获 → 退避重试
```

实测（`poc2.mjs`，60×24，预置"死持有者"锁后 N 进程并发偷）：**违例 0、捕获后 wx 失败 0 → ✅ 独占成立**。

## 4. 候选方案 brainstorm 与裁定

| 方案 | 正确性 | 裁定 |
|---|---|---|
| **A2 `wx`-文件 + 捕获-rename steal** | ✅ 实测 | **采用**。复用 store 现有"文件 + rename"惯用法，零新概念、无持久进程要求、契合"会话跨多进程持锁"。 |
| C1 `mkdir`-目录 + 捕获-rename | ✅ 实测 | 备选。mkdir 原子性比 O_EXCL 更跨 FS（老 NFS 上 O_EXCL 不稳）。但与文件式 store 异构；§9 已限定本地 POSIX，故当前 YAGNI。 |
| B nonce-register（每竞争者一文件，最旧胜） | ❌ | 两竞争者各只见子集 → 都判己胜 → 双持有。最终一致下的共识难题，无 settle 阶段不可靠。 |
| D rename-to-acquire（替换获取） | ❌ | 即 Test2，实测多胜。 |
| E `flock`/`fcntl` 内核锁 | ❌ 架构不兼容 | 教科书正解（内核强制、**持有者死自动释放、无陈旧锁问题**），但要求一个**持有 fd 的常驻进程**贯穿锁生命周期；而 neighbors 的"持有者"是跨多个独立 hook/MCP/工具进程的**会话**，持锁干活时无此常驻 fd 属主。加零依赖约束（Node 无原生 flock）。解释了我们为何只能用文件原语。 |
| F 代际计数 CAS（rename 替换） | ❌ | 非 CAS，同 D。 |
| symlink 变体（`symlink` 原子独占 + `readlink` 读持有者） | ✅ | 正确但 DrvFs/Windows 受限，不优于 wx。 |

**裁定：A2。** 唯二实测正确的是 A2/C1；A2 与现有 store 一致、最小、无新依赖/目录/进程。

## 5. A2 最终形态（acquire/steal 统一重试循环）

```
acquire(lockId, holder_alias):
  loop（带退避上限）:
    createJsonExclusive(locks/<lockId>.json, {resource, holder_alias, acquired_ts})
      成功 → return HELD
    EEXIST → cur = readJson(锁)
      isAlive(cur.holder_alias) == ENGAGED|AMBIGUOUS 且未超租约
        → return CONTENDED(cur.holder_alias)   // try 返回；wait 则武装 lockFree 后让出
      else（DEAD 或超 LOCK_HOLD_TTL 遗弃）
        → rename(锁 → locks/.cap/<lockId>.<nonce>)   // 捕获，ENOENT 即他人已捕获
        → （捕获内容丢弃）→ continue   // 重试 wx，胜者 wx 成功、余者 EEXIST 再读到新持有者
release: from==holder_alias 才 unlink。
```

正确性依据：`wx` 与 `rename-源` 均实测原子独占；只偷"DEAD/遗弃"者（死者不会再写）消除了与 live 续约的竞态。

## 6. 复现

```bash
node exp/lock-poc/poc.mjs    # wx ✅ / rename-verify ❌ / fs.watch ✅
node exp/lock-poc/poc2.mjs   # 捕获-rename steal ✅
node exp/lock-poc/poc3.mjs   # mkdir ✅
```

## 7. FS 契约（落入设计 §9）

锁依赖本地 POSIX 的原子 `O_EXCL` + `rename`。**NFS/overlayfs/WSL DrvFs（`/mnt/*`）不保证**——`neighborsDir()` 解析到非本地 FS 时应拒绝锁功能或显式告警。本机 `.claude/neighbors/` 在 WSL 原生 ext，满足。
