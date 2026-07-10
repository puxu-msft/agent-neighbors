# unbun — deferred backlog

本文追踪 `unbun` 里已知但尚未做的改进项。它们不影响当前正确性与验收，但长期值得做（正确性韧性 / 性能 / 可观测性 / 可维护性）。每条给「现状」+「方向」，实现前回读 [`FINDINGS-phase0.md`](FINDINGS-phase0.md) 与 [`ARCHITECTURE.md`](ARCHITECTURE.md) 对齐字节级事实。

> 归档策略：这些是 durable 追踪项，故落常驻文档而非 gitignored ledger。做掉一条即从本表移除并回写对应活文档（ARCHITECTURE / CHANGELOG / 该 lib 注释）。
>
> **进度**：原表 A1–A8（E1–E8 增强批次：单读贯穿 / ELF·strtab 守卫 / outdir 命名统一 / asset 去重 / 内容哈希身份 / 并发写 + layout 烟测 / strings·beautify 并行 / fixture 缓存共享）**已全部实现合入**，机制已回写 [`ARCHITECTURE.md`](ARCHITECTURE.md)、从本表移除。下面剩 A9（未做）+ 两条需用户决策的 perf spike（P4 / P6）。

## A9 — fixture 缓存无淘汰，`/tmp` 无界增长

- **现状**：`build-fixture.mjs` 的内容寻址缓存（`$TMPDIR/unbun-test-fixtures/<variant>-<hash>/`）只增不删。缓存键 = sha256(本文件源 + Bun 版本 + 变体参数)：每次改 `build-fixture.mjs`（或升 Bun）就换键，旧键目录（每变体 ~94MB round-trip SFX，另有 mini / version-anchor 变体）滞留 `/tmp` 不回收，长期在活跃开发 / 多 worktree 下无界堆积。
- **方向**：给缓存加淘汰策略——体积上限（LRU 逐出超限旧键）或按 mtime 淘汰（清理超 N 天未命中的键目录），或在 test-run 结束时清理非当前键的目录。注意保留并发安全（多 peer/进程同时命中/构建），淘汰不能删掉别的进程正在用的键。

## P4 — `pread` 定点读替代 257MB 全量常驻（perf spike，需用户决策）

- **现状**：`readBinary` 用 `readFileSync` 把整块 257MB 二进制全读进 Buffer 常驻整个进程生命周期。但各命令真正需要触碰的字节远小于此：`layout` ~0（元数据全在文件末 ~50KB 的 trailer + section 头）、`assets` ~5MB（非入口 blob）、`extract`/`split` ~18MB（入口 blob）；222MB 引擎机器码 + 字节码从不被读到。当前把全量常驻在内存上纯属浪费，对内存吃紧环境（如 WSL、多并行会话）尤甚。
- **方向**：给 `readBinary` 提供定点读路径——`pread` ELF header + section 头表 + `.bun` 尾窗定位 trailer + blob 各按 `offset`/`length` 各自 `pread`，只把真正要用的段拉进内存，常驻 257MB → 18/5/~0MB（按命令）。收益：内存普适下降，`layout`/`assets` 也顺带提速（省掉读 222MB 无关字节）。风险中：要把现有「整 buf + ELF/graph 全解析」重写成分段 `pread`，且必须保 fail-loud 自证（越界 / magic 校验照旧显式 throw，绝不因分段读而静默回退）。survey 建议 P1（已做=E1 单读贯穿）先行，P4 是其进阶——两者不冲突，P4 是把「单读」进一步收窄成「按需读」。

## P6 — 换 acorn → 更快解析器（split 的不可约 CPU，perf spike）— **已评估：保 acorn**

- **现状**：`splitModules` 用 acorn 解析 19MB app 源耗 ~3s，是 `split` 命令绝对主导耗时，也是整个测试套件 ~29s 的真凶（E8=A8 已证：全解析不可约、非 I/O）。acorn 是纯 JS 解析器，对这种体量的单文件解析先天慢。
- **评估结论（2026-07-10 spike，完整过程 + 复现 → [`../exp/p6-parser-eval/`](../exp/p6-parser-eval/README.md)）：没有更快的可行候选，保 acorn。** 真正理由（非「纯 JS 永胜 Rust」）是两条对本工具的硬约束：
  - `oxc-parser` 0.139（默认 eager 路）：AST 与 acorn **逐模块字节完全一致**（0 mismatch / 6183 模块、同两族 helper、切片可重解析），但端到端 **~4.5s > acorn ~3s**。逐段插桩定位：`parseSync` 返回 ~0.8–1.1s（Rust 解析快），成本全在**访问 `.program` 这一步 ~3.3s——它一次性 eager 反序列化整棵 ESTree**（含数百万深层 module body 节点），之后触碰顶层数组 + 读 split 需要的浅层字段仅 ~23–45ms。正确但更慢，**不采纳**。
  - `oxc-parser`（lazy/raw-transfer 剪枝路）：split **只需顶层骨架、从不消费 module body**，理论上剪枝 lazy 走查能只碰顶层、绕开 eager 物化——但 ① 实测 Bun 1.3.14 `rawTransferSupported()===false`，`experimentalLazy`/`experimentalRawTransfer`/`experimentalGetLazyVisitor` **一调即抛**（"…or other runtimes"），unbun 是 **Bun 工具**故此路不可用；② 即便在 node v24（`rawTransferSupported()===true`、lazy 顶层遍历 ~4–47ms）也暴露 oxc **native AST（非 ESTree）**（顶层函数 `params.type==='FormalParameters'`、首参在 `.items[0].pattern.name`、语句容器键也不同），采用 = 把 split 识别层整个按另一套 schema 重写。**双重不可行。**
  - `Bun.Transpiler.scan`：~1s 但只吐 imports/exports，**无 AST、无字节区间**——能力不足，**不可行**。
  - `@swc/core` 1.15：19MB 文件 Rust 端 **panic** + serde-JSON 全量 AST 更重——**不可行**。
  - 未决风险（若将来仍想换）：真 claude app 零非 ASCII 字节 → oxc 偏移的 **UTF-16 语义未被检验**（本输入上平凡成立）；换前须用合成非 ASCII 输入验证 oxc 偏移是码元语义（`app.slice` 是 UTF-16）。且 acorn 在测试中兼任独立重解析 oracle，换 split 解析器时这些 oracle 应保留一个不同解析器（self-consistent-needs-independent-oracle）。
