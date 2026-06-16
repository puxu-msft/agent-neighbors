# FINDINGS — Windows/NTFS 原语 POC 结论

实验设计见 `README.md`；原始数据在 `results/`。本轮：WSL2 + Windows `node.exe` v24.14.1（NTFS）+ WSL `node` v24.12.0（ext4 / `/mnt/c` 9p）。

> **⚠️ 经 3 个独立对抗 skeptic 审查后修正（见文末「对抗审查修正」）。一句话：FS 原语观测全部成立并被独立复现，但 (a) T2/T8 的机制解释原先写错了，(b) 对**当前系统**的影响被高估——`claim()` 尚未接入、live 路径先显示后搬运，故「重复投递」在现状被掩盖，该发现是**面向 FS 适配器接入时的前瞻约束**，非 live bug；(c) EPERM 重试修法需对齐 graceful-fs，原 10 次/~55ms 太短。下面正文保留原始结论，关键处已就地打补丁并标注。**

## 结果矩阵

| 测试 | ext4 (POSIX 基线) | **ntfs-win32** | drvfs (/mnt/c, 9p) |
|---|:--:|:--:|:--:|
| T1 `O_EXCL` 建竞争 | ✅ 1 胜 | ✅ **1 胜** | ✅ 1 胜 |
| T2 唯一名 rename 竞争 | ✅ 1 胜 | ❌ **8 报 OK / 仅 1 落地** | ✅ 1 胜 |
| T3 rename 覆盖（无并发读） | ✅ | ✅ | ✅ |
| T4 rename 覆盖"读者开着的"目标 | ✅ | ❌ **EPERM** | ✅ |
| T5 replace 期间并发读一致性 | ✅ 0 撕裂 | ❌ **写者 EPERM**（37 次后） | ❌ **读者见 2 次 ENOENT** |
| T6 `kill(pid,0)` 验活 | ✅ | ✅ | ✅ |
| T7 unlink 被读者开着的文件 | ✅ | ✅ | ✅ |
| T8 固定名 claim 竞争（单胜出） | ✅ 1 胜 | ❌ **8 报 OK / 仅 1 落地** | ✅ 1 胜 |

## 逐原语判定

### ✅ 跨到 Windows 即可用（无需改）

- **T1 `O_EXCL` 建**：Win32 下 8 进程抢建恰好 1 胜、余者 EEXIST。**`O_EXCL` 是 Windows 上可靠的单胜出仲裁原语。** → `fs/lock.tryCreate`、pidfile 认领 安全。
- **T6 `process.kill(pid,0)`**：活进程→true、死/虚构 pid→ESRCH，与 POSIX 一致。→ liveness（`sessions.mjs`/`watch.mjs`）安全。
- **T7 unlink 开着的文件**：Win32 下成功且**立即消失**（`goneImmediately=true`）——libuv 以 `FILE_SHARE_DELETE` 打开，删除不被读者句柄阻塞。→ GC `unlinkSync` 安全。
- **T3 rename 覆盖（无并发读者）**：正常原子替换。

### ❌ 跨到 Windows 会坏（必须改 FS 适配器）

#### 1. rename 不是 Windows 上的可靠"单胜出"仲裁器 —— **重复投递**（T2/T8，最严重）

- 现象：8 进程并发 `rename(同一 from → 同一 to)`，Win32 **全部 8 个 `renameSync` 返回成功（不抛）**，但 `cur/` 里**只落地 1 个文件**（`t2probe.mjs` 清点证实：cap 目录仅 1 文件）。
- 机制（**已修正**）：libuv 的 `fs__rename`（`src/win/fs.c`）是**单次** `MoveFileExW(MOVEFILE_REPLACE_EXISTING)` 调用，**没有**"删源+建目标"的多步分解，也不存在"libuv 把中间态当成功"的代码。确定性单发 `rename(不存在源)` 在 Win32 **会**抛 ENOENT（`renameprobe.mjs` Part A 证实），distinct-source/same-dest 变体**零虚报**（reviewer B 复现）。真正机制：**`MoveFileEx` 的 `REPLACE_EXISTING` 不像 POSIX `rename(2)` 那样把并发的、相同 `(src→dst)` 操作序列化为"单一胜出 + 其余 ENOENT"**——共享同一源目录项的并发 rename 会各自被接受为成功。且**非确定性**（实测既见 8/0 也见 5/3）。故契约测试须断言**实际落地 1 个**（清点文件/校验源被消费），而非断言"OK 返回数=1"。
- 影响（**已修正/降级**）：`store.moveMessage`（= `rename(inbox/new/<id> → inbox/cur/<id>)`）在 `fs/message.claim` 里是消息投递的单胜出闸。**但该 `claim()` 当前零运行时调用方（Phase-1 脚手架，未接入 live 投递）**；真实投递走 `deliver.collectUnread → commit`，消息在 `deliver.mjs:23` **先显示**、`moveMessage` 在 `:28` 作为"标记已读"善后**后搬运**——rename 输家的空操作不影响"已显示一次"。叠加 per-alias 独立信箱 + 同 sid 钩子串行 + §5.5 幂等再收集（"最坏重复注入一次，绝不丢"），**当前系统不会用户可见地重复投递**。因此本条是**"当 `claim()` 作为投递闸接入时（Redis 平价那步）必须满足的前瞻约束"**——届时 rename 在 Windows 不会单胜出，故须用 `O_EXCL` 仲裁——**而非现状的 live bug**。详见文末修正与 reviewer C。

**修法**：claim 的单胜出仲裁改走 `O_EXCL`，不靠 rename。
```
// 以 msg id 为键的 O_EXCL claim-marker 作唯一仲裁，胜者才搬运：
claim(alias, id):
  if (!createJsonExclusive(claimMarker(alias, id), {by: sid}))  // wx：唯一胜出（T1 证可靠）
    return false                                                 // EEXIST：他人已领
  moveMessage(new→cur, id)  // 胜者搬；rename 失败/虚报都无所谓，仲裁已由 wx 完成
  return true
```
或更省一个文件：直接用 `createJsonExclusive(cur/<id>.json, msg)` 作为 claim（wx 建在 `cur/`），成功者再 `unlink(new/<id>.json)`。要点是**胜出由 `wx` 决定，rename/unlink 仅做搬运善后**。

#### 2. `atomicWriteJson` 的 rename-覆盖在"有并发读者"时 EPERM —— **写者间歇失败**（T4/T5）

- 现象：读者进程持 `dest` 句柄（`readJson` 读取窗口）时，写者 `rename(tmp → dest)` **EPERM**（T4）；高频 replace 下写者约 37 次后撞上读者窗口即 EPERM 中断（T5）。
- 关键澄清：**读者侧没问题**——T5 在 NTFS 上读者 3338 次读 **0 撕裂 / 0 空 / 0 ENOENT**，即"写成功时读者总看到完整的旧值或新值"。Windows 的痛点是**写者 rename 被读者句柄挡住报 EPERM**（而非 POSIX 的"换名照成、读者旧句柄看旧 inode"）。
- 影响：`atomicWriteJson` 是 KV `put/patch/incr/casNumber`、liveness `beat`、claimed_ts 补盖的公共写原语。Windows 上只要恰有邻居在读同一文件，写就可能 EPERM。

**修法（**已修正**：对齐 graceful-fs，非原 10 次/~55ms，非 write-file-atomic——后者本身无 rename 重试）**：在 `atomicWriteJson` 的 `renameSync` 外包一层重试，**重试 `EPERM/EACCES/EBUSY`、backoff 10→100ms、每次重 `stat(dest)` 且 dest 不存在即放弃（防永久自旋）、加抖动、对交互式协调存储封顶 ~1s**：
```
function renameWithRetry(tmp, dest, deadline = Date.now() + 1000) {
  for (let backoff = 10; ; backoff = Math.min(backoff * 1.5, 100)) {
    try { return renameSync(tmp, dest) }
    catch (e) {
      if (!['EPERM','EACCES','EBUSY'].includes(e.code)) throw e
      try { statSync(dest) } catch { throw e }        // dest 已不在 → 非瞬时争用，放弃
      if (Date.now() >= deadline) throw e             // 封顶，防读者长持句柄时 livelock
      sleepSyncJitter(backoff)                         // 纯 Windows 路径才触发
    }
  }
}
```
POSIX 下 rename 永不进重试分支，零额外成本。备选 `unlink(dest)+rename` 可绕 EPERM 但引入"dest 瞬时缺失"窗口（drvfs T5 失败面），**故默认用重试保 no-gap 不变量**，unlink+rename 仅作文档化兜底。

### ⚠️ `/mnt/c`（DrvFs/9p）独有的失败：replace 对读者**非原子**（T5）

drvfs 上 T2/T8 反而 PASS（9p 部分保留 Linux 端 rename 语义），但 **T5 读者见到 2 次 ENOENT**——即 9p 的 rename-replace 存在"目标瞬时缺失"窗口，读者会读到文件不存在。这从一个**不同于 NTFS** 的失败面再次实证了文档"`.claude/neighbors/` 勿放 `/mnt/c`"。结论：**即便在 Windows 上原生跑，也必须用本机 NTFS 路径，不能跨 WSL 边界；WSL 用户须放 Linux 原生 fs。**

## 对存储抽象（`docs/superpowers/specs/2026-06-16-storage-abstraction-design.md`）的结论

抽象**接缝选对了**：所有 Windows 差异都收敛在 `common/lib/store.mjs` 的三个原语 + claim 逻辑里，无需碰上层。Windows 版 FS 适配器两处改动（**定级见文末对抗审查修正**）：

1. **claim 单胜出改 `O_EXCL` 仲裁**（变体 B + new∩cur 对账）——**前瞻**：仅当 `claim()` 接入为 live 投递闸时才需要（现状 `claim()` 未接入，无 live 重复投递）。
2. **`atomicWriteJson` 的 rename 加 graceful-fs 式 EPERM 重试**——**Windows 健壮性（LOW）**：缓解 T4/T5 写者间歇 EPERM；现状写均下一拍自愈，唯一真暴露是 `on-post-tool-use.mjs:15` 未保护的 `beat()`。

`O_EXCL` / `kill(pid,0)` / unlink-开文件 / 无读者时的 rename-覆盖 均跨平台可用。**净判断：FS 后端经上述两处加固后可支持 Windows 原生 NTFS（非 `/mnt/c`）。** 这两点建议直接进 spec 的"FS 适配器 Windows 注意事项"，并各配一条针对性契约测试（claim 并发单胜出、atomicWrite 抗并发读者）。

## 复算/局限

- 单机一轮（N=8 竞争，多次复跑结果稳定）；非统计性压测。EPERM 命中率随读写频率变化，"是否出现"是确定的、"多久一次"非确定。
- Win32 node 经 Volta shim 拉起；shim 仅做版本解析，不改 libuv fs 语义（确定性 T3/T6/T7 与 POSIX 预期一致即旁证）。
- 真 Windows 机（非 WSL 调用）建议复跑一遍 `node poc.mjs run C:\Temp\x ntfs-win32` 作终验——脚本零依赖单文件，拷过去即可。

---

## 对抗审查修正（3 个独立 skeptic，2026-06-16）

对本 POC 做了三路对抗审查（方法学 / libuv 域 / 真实系统影响），各自独立复现并尝试证伪。结果：**FS 原语观测全部 CONFIRMED**，但机制解释、影响定级、修法细节需修正。

**A · 方法学（CONFIRMED，无伪影）**：用不共享 spawn/parse 机制的从零谐振器（worker 写独立结果文件、父进程直接清点 FS）复现 T2/T8「8 报 OK / 仅 1 落地」与 T4/T5 EPERM。证伪了"UNC 告警污染 stdout"假说（worker stdout 干净、stderr 分流、解析方向只会造 false-FAIL 不会 false-OK）。屏障确产生亚毫秒同时性（`lateBy=0`）。非 Volta 伪影（scoop/nvm v22 复现一致）。

**B · libuv 域**：① **机制原解释错误**（已就地修正）——libuv 单次 `MoveFileExW(REPLACE_EXISTING)`，无多步、无"中间态当成功"；真因是 `REPLACE_EXISTING` 不序列化并发同源 rename。② **O_EXCL 修法 SOUND**（同紧屏障下 5/5 恰 1 胜），但**仅本机 NTFS**——SMB/网络盘 `CREATE_NEW` 原子性无保证，须作硬前提；且 claim 应选**变体 B（`createJsonExclusive` 直接抢建 `cur/<id>.json`，再 unlink `new/<id>.json`）+ 启动期 new∩cur 对账**，避免变体 A 在"wx 建 marker 后、move 前崩溃"留下永久 brick 该 id 的孤儿 marker。③ **EPERM 重试原方案不足**：10 次/~55ms 太短（实测需 ~850ms 才熬过 800ms 读者；AV/索引器可持文件数秒）；**且引错先例**——`write-file-atomic` 本身**无** rename 重试，真正成熟做法是 **graceful-fs**：retry on `EPERM/EACCES/EBUSY`、backoff 10→100ms、**每次重 `stat(dest)`，dest 不存在即放弃**（防永久自旋）、加抖动；对交互式协调存储**封顶 ~1s**（非 graceful-fs 的 60s）。重试本身无撕裂风险（tmp 先写全）。④ 备选：`unlink(dest)+rename` 可绕开 EPERM，但引入"dest 瞬时缺失"窗口（即 drvfs T5 失败面）——故**默认仍用重试**（保 no-gap 不变量），unlink+rename 仅作文档化兜底。

**C · 真实系统影响（关键降级）**：① **CLAIM A「重复投递」= MASKED，非 live bug**——`FsMessageStore.claim()` 零运行时调用方；live 路径 `deliver.mjs` 先显示（:23）后搬运（:28）；per-alias 信箱 + 同 sid 钩子串行（idle-rewake/watcher/channel 从不 move/commit）⇒ 无任何二者并发抢同一 id；§5.5 幂等再收集 + ARCHITECTURE §7"rename 幂等，最坏重复注入一次绝不丢"。**O_EXCL-claim 仅在 `claim()` 真接入为投递闸（Redis 平价）时才相关，是前瞻约束而非缺陷修复。** ② **CLAIM B「EPERM 破坏 KV/beat」= PARTIALLY REAL，LOW**——所有 `atomicWriteJson` 写的是自 sid 文件，跨进程并发**读**窗口窄（他人 liveness 扫描读 `.self/<sid>.json`）；命中后 cursor/beat/status 均下一拍自愈，**不丢不重**。唯一真暴露：`on-post-tool-use.mjs:15` 的 `beat()` 无 try/catch，EPERM 可抛进钩子→该拍注入+commit 跳过（但下拍重做）；最坏=投递延一拍 + 钩子非零退出的观感噪声，非正确性破坏。"破坏 KV put/patch/incr"高估了——那些 port 当前无受争用的 live 调用方。

### 修正后给 FS 适配器的建议（净)

- **claim 单胜出（前瞻，接入 `claim()` 时）**：用 `O_EXCL` 变体 B + new∩cur 启动对账；硬前提"本机 NTFS，非 SMB/`/mnt/c`"；契约测试断言**实际落地 1**（非 OK 计数）。
- **`atomicWriteJson` EPERM 重试（Windows 健壮性，LOW）**：对齐 graceful-fs 策略（非 10 次/55ms，非 write-file-atomic）；顺手给 `on-post-tool-use.mjs:15` 的 `beat()` 包 try/catch。定位为"Windows 原生健壮性改进"，非"修复已坏的写"。
- O_EXCL / `kill(pid,0)` / unlink-开文件 / 无读者 rename 覆盖：跨平台可用，不变。

> 原始三份审查全文见会话记录；本节为综合。审查未推翻任何 FS 原语观测，只校正了机制叙述、影响定级与修法参数——这正是发出去前做对抗审查的意义。
