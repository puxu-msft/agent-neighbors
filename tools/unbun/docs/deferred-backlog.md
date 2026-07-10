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

## P6 — 换 acorn → 更快解析器（split 的不可约 CPU，perf spike，需用户决策）

- **现状**：`splitModules` 用 acorn 解析 19MB app 源耗 ~3-4s，是 `split` 命令绝对主导耗时，也是整个测试套件 ~28s 的真凶（E8=A8 已证：全解析不可约、非 I/O——共享 fixture 缓存削掉了重复读却削不掉这段 CPU）。acorn 是纯 JS 解析器，对这种体量的单文件解析先天慢。
- **方向**：评估更快的解析器拿模块边界——`Bun.Transpiler`（`scan` 只取 imports/exports 边界，Bun 内置零加载成本）/ `oxc-parser` / swc（Rust 解析器，通常快数倍）。目标是拿到与 acorn 等价的顶层 var-decl 模块切片 + helper 签名信息。收益：`split` 3-4s → 可能 <1s、测试套件大幅提速。风险高：换核心解析器要重写 `split.mjs` 的 helper 识别层（外层 IIFE 顶层作用域扫描 + arity 二分），并重验 `split.test` 的 M2 lookalike 判别式与全 split 契约（不同解析器的 AST 节点形状 / 位置信息不同，识别逻辑要重接线）。survey 明确标注「独立 spike，别与其它性能项混做」——单独一轮、独立验证。
