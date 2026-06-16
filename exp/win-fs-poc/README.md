# win-fs-poc — Windows/NTFS 文件系统原语 POC

**目的**：在 neighbors 存储抽象（`common/lib/storage/fs/*`）落地 Windows 支持**之前**，实测其依赖的 POSIX 原子原语在 **Win32（libuv）/ NTFS** 下是否成立，把"能不能跨到 Windows"从猜测变成数据。

> 结论与对 FS 适配器的具体修法见 **[FINDINGS.md](FINDINGS.md)**。本文件只讲实验设计与复现方法。

## 被测原语 → 代码站点

存储适配器最终落到 `common/lib/store.mjs` 的几个原语上，每个都有已知的 Windows 风险点：

| 测试 | 原语 | 代码站点 | 假设风险 |
|---|---|---|---|
| T1 | `O_EXCL` 建（`writeFileSync{flag:'wx'}`） | `createJsonExclusive` → `fs/lock.tryCreate`、pidfile 认领 | 低 |
| T2 | 唯一目标名 rename（捕获-rename） | `fs/lock.captureUnlink`（偷锁/释放） | 低 |
| T3 | rename 覆盖已存在目标 | `atomicWriteJson` → KV put/beat | 中 |
| **T4** | **rename 覆盖"读者正打开"的目标** | `atomicWriteJson` ⟂ `readJson` 并发 | **高（共享冲突）** |
| **T5** | 连续 rename-replace 期间并发读一致性 | `listMessages`/`readJson` ⟂ `publish`/`put` | **高（撕裂/瞬时缺失）** |
| T6 | `process.kill(pid,0)` 验活 | `sessions.mjs`、`watch.mjs` | 低 |
| T7 | unlink 被读者打开的文件 | GC `unlinkSync` ⟂ `readJson` | 高 |
| **T8** | **固定目标名 claim 竞争（单胜出）** | `store.moveMessage` → `fs/message.claim`（消息投递单胜出） | **高（重复投递）** |

## 执行面

同一份 `poc.mjs` 在三个面跑，互为对照：

- **ext4** — WSL 原生 `node`（POSIX 基线/对照，应全 PASS）
- **ntfs-win32** — Windows 原生 `node.exe`（`process.platform==='win32'`，真 NTFS via libuv）—— **真正目标**
- **drvfs** — WSL `node` 操作 `/mnt/c`（9p 翻译层，文档明令禁区，用于实证"为何禁"）

## 设计要点

- **真·多进程竞争**：`poc.mjs` 自旋 `spawn(process.execPath, [self, 'w-...'])` 拉起 worker 子进程复现"多个独立 OS 会话竞争同一文件"，而非单进程 async。Win32 node 拉起的是 Win32 子进程，语义一致。
- **屏障对齐**：worker 忙等到同一墙钟时刻（`--at`）再触发临界操作，最大化 race 重叠（结果里 `lateBy:0`、`spawnLag` 为负即证明确实等齐了才开火）。
- **握手就绪**：T4/T7 这类"持有者保持句柄"的测试用 `.ready` 哨兵文件协调 mutator 时序。
- **证据优先**：T2/T8 在 Win32 出现"多进程同报 OK"，故另写诊断脚本清点**实际落地文件数**（见下），区分"真搬了 N 个" vs "libuv 在并发窗口虚报成功"。

## 复现

```bash
# WSL 上一键跑全部可达面（自动发现 Windows node.exe 与 /mnt/c）
./run.sh

# 或单面手动：
node poc.mjs run <scratchDir> <label>

# 在真 Windows 机上验 NTFS（把本目录拷过去，PowerShell/CMD 里）：
node poc.mjs run C:\Temp\nfs-poc ntfs-win32
```

原始结果（JSON + 人读日志）落 `results/`。

## 文件

| 文件 | 作用 |
|---|---|
| `poc.mjs` | 主测试谐振器（T1–T8，多进程，JSON+人读输出）。单文件零依赖，可直接拷到任意 Windows 机跑。 |
| `run.sh` | 编排器：发现并依次跑 ext4 / ntfs-win32 / drvfs，归档到 `results/` |
| `t2probe.mjs` | 诊断脚本：清点 T2 捕获-rename 竞争**实际落地的 cap 文件数**，坐实"8 报 OK 但仅 1 落地" |
| `renameprobe.mjs` | 诊断脚本：(A) 确定性 `rename(不存在源)` 是否抛 ENOENT；(B) 固定目标名 claim 竞争实际落地数 |
| `results/` | 三面的原始 JSON 结果 + 人读日志（留档） |

## 环境注记（本轮实测）

- WSL2 Ubuntu-24.04，`node` v24.12.0（ext4 `/`、9p `/mnt/c`）
- Windows 原生 `C:\Program Files\Volta\node.exe` v24.14.1（`process.platform==='win32'`，NTFS）
- 从 WSL 调 `node.exe` 时 cmd 会打印 `UNC paths are not supported` 告警（cwd 是 WSL 路径所致）——**仅 cwd 告警，node 本身正常**；脚本/数据全用 C: 绝对路径避开，`run.sh` 已过滤该噪声。
