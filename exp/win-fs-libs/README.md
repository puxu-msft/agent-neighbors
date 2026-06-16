# win-fs-libs — 成熟跨平台库能否满足 Windows 需求

承接 `../win-fs-poc/`。那轮定位了 neighbors 在 Windows 的两个 FS 缺口（R1 单胜出、R2 atomicWrite 抗并发读者）；本轮实测**成熟库**能否直接补上，省去自己写。**结论见 [FINDINGS.md](FINDINGS.md)**。

## 测什么

- **R1 单胜出**：`proper-lockfile`(mkdir 锁)、`lockfile`(wx 锁) —— N 进程抢同一资源是否恰好 1 胜。
- **R2 atomicWrite 抗并发读者**：`write-file-atomic`、`graceful-fs`、`fast-write-atomic`（+ 内联自定义重试对照）—— 读者持 dest 句柄时写者 rename 是否 EPERM。

## 复现

```bash
npm install                       # 装候选库
node libpoc.mjs run <scratch> ext4    # POSIX 基线

# Win32（真 NTFS）：库是纯 JS，把 node_modules + libpoc.mjs 拷到 C: 路径再用 node.exe 跑
W=/mnt/c/Users/<you>/AppData/Local/Temp/win-fs-libs
mkdir -p "$W"; cp -rf node_modules libpoc.mjs package.json "$W/"
"/mnt/c/Program Files/Volta/node.exe" "$W\\libpoc.mjs" run "$W\\scratch" ntfs-win32
```

## 文件

| 文件 | 作用 |
|---|---|
| `libpoc.mjs` | harness：R1（proper-lockfile/lockfile 单胜出）、R2（各库 + 内联重试对照），多进程+屏障+持锁/持句柄窗口 |
| `package.json` | 候选库依赖清单 |
| `results/` | ext4 + ntfs-win32 原始 JSON |
| `FINDINGS.md` | 结论：R1 库可行但项目已有等价 wx 原语；R2 无库可过（graceful-fs 的 dest-ENOENT 守卫使其对 replace-existing 失效）；净判断不引库 |

## 方法学要点（避坑）

- **R1 必须「持锁穿过测量窗口」**：worker 抢到锁后要 hold 一段再退，否则 proper-lockfile/lockfile 在进程退出时自动释放（signal-exit），错峰串行获取会被误计为多胜。屏障也要够大（2500ms）吸收 CJS-load 冷启动。
- **R2 写在父进程、读者在子进程**：`gracefulify` 会改父进程全局 fs，故按变体顺序可能污染——已知，结论不受影响（各变体 Win32 均独立稳定复现）。
- CJS 库经 `createRequire(import.meta.url)` 从 .mjs 加载。
