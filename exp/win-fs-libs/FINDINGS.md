# FINDINGS — 成熟跨平台库能否满足需求（Windows/NTFS 实测）

> **⚠️ 第二轮对抗审查（3 skeptic）修正——见文末。一句话：(a) 本轮库调研不全面，漏了 `atomically`，它**确实能过 R2**（其 `stubborn-fs` 后端无条件重试 EPERM、无 dest-ENOENT 守卫）——故"没有库能过"应改为"绝大多数库不过，但 `atomically` 过"；内联 shim 是**选择（避开零依赖项目里的 4 包依赖树）而非必需**。(b) 下面 R2f 代码示例的 `deadline=+1000ms` 太短（连本实验自己的 1.2s 读者都熬不过），应 ≥2s。(c) tmp 文件在最终抛错路径会泄漏，需 try/catch unlinkSync(tmp)。净判断（不引库、用内联）仍成立，但理由是依赖成本而非"无库可用"。**

承接 `../win-fs-poc/`：那轮证明 neighbors 在 Windows 上有两个真实 FS 缺口。本轮实测**成熟库**能否直接补这两个缺口，省去自己写。真机同前：WSL `node` v24.12.0（ext4）+ Windows `node.exe` v24.14.1（NTFS）。harness `libpoc.mjs`（多进程真竞争 + 屏障 + 持锁/持句柄窗口），原始结果 `results/`。

## 两个需求 → 候选库

| 需求 | 含义 | 候选库 |
|---|---|---|
| **R1 单胜出 claim/lock** | N 进程抢同一资源恰好 1 胜（消息 claim / 区段锁） | `proper-lockfile`(mkdir)、`lockfile`(wx) |
| **R2 atomicWrite 抗并发读者** | 读者持 dest 句柄时写者 `rename(tmp→dest)` 不 EPERM | `write-file-atomic`、`graceful-fs`、`fast-write-atomic` |

## 结果矩阵

| 测试 | ext4 | **ntfs-win32** | 结论 |
|---|:--:|:--:|---|
| R1a `proper-lockfile` 单胜出 | ✅ | ✅ **1 胜** | mkdir 锁在 Win32 可靠单胜出 |
| R1b `lockfile` 单胜出 | ✅ | ✅ **1 胜** | wx 锁在 Win32 可靠单胜出 |
| R2a `write-file-atomic` | ✅ | ❌ **EPERM** | 内部用裸 `fs.rename`，replace-existing 撞读者即 EPERM |
| R2b `write-file-atomic` + `graceful-fs` | ✅ | ❌ **EPERM** | gracefulify 也救不了（见下） |
| R2c `graceful-fs` rename 直用 | ✅ | ❌ **EPERM** | graceful-fs 的重试**对 replace-existing 是 no-op** |
| R2d `write-file-atomic.sync` | ✅ | ❌ **EPERM** | `renameSync` 不被 graceful-fs 补丁覆盖 |
| R2e `fast-write-atomic` | ✅ | ❌ **EPERM** | 裸 `fs.rename` |
| R2f 内联自定义重试（对照） | ✅ | ✅ **PASS** | 无条件重试 EPERM → 读者释放后即成功 |

> R2 在 Win32 全部稳定复现（3 trials：R2c 恒 EPERM、R2f 恒 PASS）。

## 关键发现：为什么 graceful-fs 也救不了 R2

reviewer B 此前建议「对齐 graceful-fs 重试语义」。实测**这条对我们的场景无效**。graceful-fs 的 rename 重试（`polyfills.js`，仅 win32）核心是：

```js
setTimeout(function () {
  fs.stat(to, function (stater, st) {
    if (stater && stater.code === "ENOENT") fs$rename(from, to, CB) // 仅当 dest 不存在才重试
    else cb(er)                                                     // dest 存在 → 立即放弃，抛原错
  })
}, backoff)
```

它**只在目标 `to` 为 ENOENT 时重试**——设计意图是「rename 到一个新名字时 AV 锁了目录」。而我们的 `atomicWriteJson` 是 **replace-existing**（`dest` 恒存在），graceful-fs 一 `stat(dest)` 发现它在，就**首次失败即放弃**，吐 EPERM。所以 write-file-atomic（依赖 gracefulify）、graceful-fs 直用 全部 fail。

**唯一能过的是无条件重试**（R2f）：不抄 graceful-fs 的 `dest-ENOENT` 守卫，对 `EPERM/EACCES/EBUSY` 一律退避重试到 deadline，读者句柄一释放即成功：

```js
function renameWithRetry(tmp, dest, deadline = Date.now() + 2000) { // ≥2s：须 > 最大读者持句柄时长
  for (let backoff = 5; ; backoff = Math.min(Math.floor(backoff * 1.6), 100)) {
    try { return renameSync(tmp, dest) }
    catch (e) {
      if (!['EPERM','EACCES','EBUSY'].includes(e.code) || Date.now() >= deadline) {
        try { unlinkSync(tmp) } catch {} // 抛前清理 tmp，防泄漏（现状 atomicWriteJson 也缺这步）
        throw e
      }
      sleepJitter(backoff) // 关键：不 stat(dest)、不要求 dest ENOENT（那是 graceful-fs 的盲点）
    }
  }
}
```

> 这是对上一轮「对齐 graceful-fs」的**订正**：error-code 集合对，但**必须去掉 graceful-fs 的 dest-ENOENT 守卫**，否则对 replace-existing 完全失效。

## 库版本（截至本轮，回答「是否最新」）

| 库 | 安装 | registry-latest | 备注 |
|---|---|---|---|
| `proper-lockfile` | 4.1.2 | 4.1.2 ✅ | 最新；维护中 |
| `graceful-fs` | 4.2.11 | 4.2.11 ✅ | 最新；但**不解决 R2** |
| `lockfile` | 1.0.4 | 1.0.4 ✅ | "最新"即 1.0.4，但该版本多年未更新，近乎停维 |
| `fast-write-atomic` | 0.4.0 | 0.4.0 ✅ | 最新；pre-1.0，裸 rename，fail R2 |
| `write-file-atomic` | **7.0.1** | **8.0.0** | npm 自动装 7.0.1，因 **8.0.0 engines 要求 node `^22.22.2 \|\| ^24.15.0 \|\| >=26`**，而本机 24.12.0 / 24.14.1 均 < 24.15.0，故被降解；v8 rename 路径与 v7 相同（仍裸 `fs.rename`），R2 结论不变 |

即：除 `write-file-atomic`（最新 8.0.0 需要比本机更新的 node、且功能等价）外都是最新。但「是否最新」对 R2 结论无影响——**这些库里没有任何版本能过 replace-existing-under-reader；但本轮漏测的 `atomically` 能过（见文末修正）**。

## 净结论：不建议引入库

- **R1**：`proper-lockfile`/`lockfile` 确实能在 Win32 单胜出——但**项目已有等价且更轻的 wx 原语 `createJsonExclusive`**（`win-fs-poc` T1 已证可靠）。引库 = 0 新能力 + 加依赖；且 claim 用变体 B（wx 抢建 `cur/<id>`）本就够，advisory lock 的 release/refresh 模型反而更重、语义不符。
- **R2**：**没有成熟库能过**——graceful-fs 的 ENOENT 守卫使其对 replace-existing 失效，其余裸 rename。**必须**写内联无条件重试（R2f）。
- **架构契合**：neighbors 是零依赖、install-by-copy、裸钩子直接 `require ./lib`（仅 MCP server 经 esbuild 内联依赖）。`store.mjs` 同时被裸钩子与打包 server 用——在 `store.mjs` 引 npm 依赖会**破坏裸钩子零依赖模型**，除非 vendoring（proper-lockfile 还带 `retry`/`signal-exit` 传递依赖）。代价高，且如上两点都不需要它。

**所以：两处都用内联 shim（~15 行 ×2），既必要又充分；库在这里不是捷径。** 实测把「要不要引库」从口味之争变成了数据：R1 引库无收益，R2 引库无效。

## 局限

- 单机、N=8、本机 NTFS（非 SMB/网络盘）；R2 EPERM「是否出现」确定、「频率」随读写节奏变。
- Win32 node 24.14.1 经 Volta；非 Volta 节点（scoop/nvm v22）在 win-fs-poc 已验同构，本轮未重复。
- `write-file-atomic` 8.0.0 因 engines 未在本机原生装（force 装会 engines 告警）；rename 路径与 7.0.1 字节级相同，故 R2 结论可迁移。

---

## 对抗审查修正（第二轮，3 skeptic，2026-06-16）

对本轮库实测做了与 win-fs-poc 同等的 3 路对抗审查（库完整性 / 方法学realism / 实验 vs 落地代码）。**核心判断（不引库、用内联）成立，但有一处被证伪 + 两处真缺陷**：

**① 库调研不全面——`atomically` 能过 R2（REFUTED「无库可用」）。** reviewer 1 实测了我漏掉的候选：**`atomically`（Fabio Spampinato，electron-store/conf 的存储引擎）在真 Win32 3/3 PASS 且为真原子**（tmp+rename，mid-write 快照见独立 temp 文件）。机制：它委托 `stubborn-fs`，`isRetriableError` 对 `EMFILE/ENFILE/EAGAIN/EBUSY/EACCES/EPERM` **无条件返回 true（无 graceful-fs 的 dest-ENOENT 守卫）**，默认 7500ms 超时——正是 R2f 的库化版本。其余补测：`steno`❌、`move-file`❌、`write-file-atomic@8`❌（裸 rename，证实）；`fs-extra.move/outputFile`、`@npmcli/move-file` 能写成但**非原子**（in-place 覆盖 / 先删后 rename）。`atomically` sync 默认 1000ms 超时 < 1.2s 读者 → 需显式调大。**修正：FINDINGS 原「没有成熟库能过 R2」错；应为「绝大多数库不过，但 `atomically` 过」。内联 shim 因此是「选择（避开 atomically→stubborn-fs→when-exit 等传递依赖，保零依赖裸钩子模型）」而非「必需」。** 净决策不变（见 ③ 架构论证仍 SOUND）。

**② R2f 示例 deadline 太短 + tmp 泄漏（FLAWED）。** reviewer 2 实测：本文上方 R2f 代码示例的 `deadline = +1000ms` **连本实验自己的 1.2s 读者都熬不过（3/3 EPERM、tmp 残留、finalValue 未更新）**；harness 实际用的是 5000ms。**修正：deadline 必须 > 预期最大读者持句柄时长 + 余量，≥2s**（AV 可持文件更久，graceful-fs 用 60s）。另：当前 `store.mjs:26-31` 的 `atomicWriteJson` 与 R2f 示例**最终抛错路径都不清理 tmp**→ 长期泄漏。**修正：rename 外层 try/catch，抛前 `unlinkSync(tmp)`。** （注：scarlet-heron 落地版 deadline=2000ms 已规避①，但 tmp 清理仍待补。）

**③ realism / 单胜出 / 机制归因 / 实验-代码一致 全部 SOUND。** reviewer 2：真实「tight open-read-close 循环」读者把写者 EPERM 命中率推到 **80–92%**（比人造 1.2s 持句柄更狠）——问题被低估而非高估；无读者时 1500 次 rename **0 EPERM**，证实 EPERM 纯由读者句柄共享冲突（非 AV/索引器，尽管 Defender+WSearch 都在跑）；proper-lockfile 与 wx 单胜出 **25/25 trials 恒 1 胜**。reviewer 3：scarlet-heron `storage-1b` worktree 落地代码与（修正后）建议**一致无漂移**——`renameWithRetry`（EPERM/EACCES/EBUSY、**无 ENOENT 守卫**、deadline 2000ms，commit `09bfca7`）、claim 变体 B（`createJsonExclusive(cur/<id>)`+unlink new）、package.json 与 main 字节相同（零依赖守住）；契约测试断言**实际落地数**而非 OK 计数。**零依赖架构论证经验证 SOUND**：build 只把 `common/lib`→`scripts/lib` 字节镜像、esbuild 只打包两个 MCP server，裸钩子运行时无 node_modules→在 `store.mjs` 引 npm 依赖会在钩子运行时挂掉，除非 vendoring（比 15 行更繁）。

### 修正后给 FS 适配器的净建议
- **不引库**仍是对的，但理由更新为「依赖成本 vs 零依赖裸钩子模型」，不再是「无库可用」。若哪天放开零依赖，`atomically`（async + timeout ≥ 读者窗口）是经实测的 drop-in。
- **deadline ≥ 2s**（落地版 2000ms 已达标）。
- **补 tmp 清理**：`atomicWriteJson` / `renameWithRetry` 抛前 `unlinkSync(tmp)`——现状 `store.mjs` 与 R2f 示例都缺，是真实（轻度）泄漏。

> 致谢这轮把「我没做的事」补上了：第一轮（原语）已对抗审查，第二轮（库实测）此前**未**审查、且确有一处结论被证伪——正是做 rigor 对等的价值。
