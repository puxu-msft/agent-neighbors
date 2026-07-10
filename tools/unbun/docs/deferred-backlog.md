# unbun — deferred backlog

本文追踪 `unbun` 全分支 final review 里被判为 **ADVISORY（非阻塞）** 的改进项。它们不影响当前正确性与验收，但长期值得做（正确性韧性 / 性能 / 可观测性 / 可维护性）。每条给「现状」+「方向」，实现前回读 [`FINDINGS-phase0.md`](FINDINGS-phase0.md) 与 [`ARCHITECTURE.md`](ARCHITECTURE.md) 对齐字节级事实。

> 归档策略：这些是 durable 追踪项，故落常驻文档而非 gitignored ledger。做掉一条即从本表移除并回写对应活文档（ARCHITECTURE / CHANGELOG / 该 lib 注释）。

## A1 — `readBinary` 双读 257MB（`extractApp` + `parseModuleGraph`）

- **现状**：`extract` 路径与 module-graph 解码路径各自把整块二进制读进内存一次，同一进程内对同一 257MB 文件发生两次全量读，纯属重复 I/O + 常驻内存翻倍。
- **方向**：给 `module-graph.mjs` 的解码入口加一个「接受 / 透出已读 `buf`」的 seam（可选 `buf` 形参 + 返回已读缓冲），让上游 `extract` 把它读到的 buffer 复用给 module-graph 解析，一次读贯穿全流程。

## A2 — `bun-binary.mjs` 名字扫描无越界守卫 + `readBinary` 无 ELF 校验

- **现状**：`bun-binary.mjs` 里按 `\0` 找名字结尾的 `while(buf[end]!==0)` 循环没有 `end<buf.length` 边界条件，遇到损坏 / 截断的 strtab（无终止 `\0`）会读到缓冲区尾外、退化成 hang 或越界。另外 `readBinary` 不校验 ELF magic（`\x7fELF`）与 `ELFCLASS64`，喂进非 ELF / 32 位文件会在后续解码处以晦涩错误炸掉，而非在入口 fail-loud。
- **方向**：给名字扫描补 `end<buf.length` 上界守卫，越界即显式 `throw`（别静默截断）；在 `readBinary` 入口加 ELF magic + `ELFCLASS64` 断言，非法输入尽早报清晰错误。

## A3 — `module-graph.mjs` 死分支 + `entryPointId` 检查宜前置

- **现状**：`nameOff<0` / `cOff<0` 两个分支在 `StringPointer` 为 `u32`（恒非负）的前提下永不触发，是死代码；`entryPointId>=n` 的越界检查目前放在读取记录之后。
- **方向**：删掉两个不可达的 `<0` 分支（减噪）；把 `entryPointId>=n` 检查前置到读记录数组之前，越界即 fail-loud，避免先用坏索引再检查。

## A4 — outdir 命名分歧（解析 version vs `basename(bin)`）

- **现状**：`extract` / `split` 用解析出的真实 `version` 命名默认 outdir（`refs/claude-code-<version>/`），而 `assets` / `layout` 用 `basename(bin)` 命名——同一二进制经不同命令跑，产物目录名可能不一致（`claude-code-2.1.205` vs `claude-code-claude`）。
- **方向**：统一命名来源，优先都用解析 version（version 解析失败再回落 `basename(bin)`），使四命令产物落同一目录、可交叉消费。

## A5 — `assets` 同名 basename 静默覆盖

- **现状**：`assets` 以 blob 名的 `basename` 落盘，若两个模块 basename 同名（不同 `$bunfs` 路径），后写者静默覆盖前者，丢资产且无告警。
- **方向**：命名加 offset tiebreaker（如 `<basename>-<offset>.<ext>`）消歧，只在冲突时启用回落分支；补一个构造同名 basename 的测试覆盖该回落路径。

## A6 — `diff` 的 `(kind,bytes)` 近似身份

- **现状**：`diff` 用 `(kind, bytes)`（种类 + 字节数）作为跨版本模块配对的内容指纹。字节数相同但内容不同的模块会被误判为「未变 / 改名」，是近似身份、非精确。
- **方向**：稳健版让 `split` 输出每模块的内容哈希（如 sha256），`diff` 改用哈希做精确内容身份，`(kind,bytes)` 仅作快速预筛。

## A7 — `layout` 无 CLI 层烟测

- **现状**：`layout` 的分账逻辑有单元覆盖，但缺一条走 CLI dispatch 的端到端烟测（`unbun layout <fixture>` → 断言打表 + `layout.json` 产出），CLI 接线回归无守。
- **方向**：加一条 CLI 层烟测，对 build-fixture 跑 `layout` 命令、断言 `layout.json` 结构与关键字段，护住 dispatch 接线。

## A8 — 测试各自重读 257MB → 套件 ~32s

- **现状**：多个测试各自独立把 257MB live 二进制读一遍（或各自重跑昂贵的 extract），套件整体 ~32s，重复 I/O 是主要耗时。
- **方向**：引入共享缓存 fixture（一次读 / 一次 extract，跨测试复用产物或缓冲），削掉重复全量读，缩短套件时长。

## A9 — fixture 缓存无淘汰，`/tmp` 无界增长

- **现状**：`build-fixture.mjs` 的内容寻址缓存（`$TMPDIR/unbun-test-fixtures/<variant>-<hash>/`）只增不删。缓存键 = sha256(本文件源 + Bun 版本 + 变体参数)：每次改 `build-fixture.mjs`（或升 Bun）就换键，旧键目录（每变体 ~94MB round-trip SFX，另有 mini / version-anchor 变体）滞留 `/tmp` 不回收，长期在活跃开发 / 多 worktree 下无界堆积。
- **方向**：给缓存加淘汰策略——体积上限（LRU 逐出超限旧键）或按 mtime 淘汰（清理超 N 天未命中的键目录），或在 test-run 结束时清理非当前键的目录。注意保留并发安全（多 peer/进程同时命中/构建），淘汰不能删掉别的进程正在用的键。
