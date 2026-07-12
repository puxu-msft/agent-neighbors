# unbun

**Bun 单文件产物（`bun build --compile` SFX）的静态提取 / 分析 + 运行时内省工具。** 通用于任意 `bun build --compile` 产物（纯静态命令零 Bun 格式硬编码、版本无关），并保留一组针对 Claude Code 二进制的专用能力（`cc` 子命名空间）。

`claude` 本身是 Bun 单文件编译产物：整个 app 作为一段连续的 CommonJS bundle 内嵌在 ELF 的 `.bun` section，尾部有 `---- Bun! ----` trailer + Bun `StandaloneModuleGraph`（模块 / 资产偏移表）。unbun 把这套结构逆向解成一层共享解析 `lib/`，在其上提供统一 CLI。**纯静态命令绝不执行目标二进制**（纯读 + acorn + esbuild + strings）；`cc` 命令族只对二进制的**副本**打等长桩后跑只读探针，对 live 二进制只读。

## 命令一览

工具通过 `bun cli.mjs <command>`（或装为 `unbun` bin）调用。缺省 `<bin>` 回落到 `readlink -f "$(command -v claude)"` 定位的 live claude；纯静态命令的产物缺省落**仓库根** `refs/claude-code-<version>/`（由 `repoRoot()` 定位、与 cwd 无关，**不是** `tools/unbun/refs/`；已由仓库根 committed `.gitignore` 的 `refs/` 规则忽略）。

### 通用命令（任意 bun SFX）

| 命令 | 用法 | 简述 |
|---|---|---|
| `extract` | `unbun extract [bin] [outdir]` | 权威切出 app 入口 bundle → `app.js` / `app.pretty.js`（esbuild 美化）/ `strings-n6.txt` / `manifest.json` |
| `assets` | `unbun assets [bin] [outdir]` | 静态按 module-graph 切出全部非入口内嵌 blob（2 个 `.node` napi 原生模块、mermaid 等 file-loader 资产）→ `assets/*` |
| `split` | `unbun split [bin\|app.js] [outdir]` | acorn 下钻外层 IIFE，按 helper 签名动态识别 `__esm`/`__commonJS` 模块，逐模块写 `modules/NNNNN-<handle>.js` + `index.json` |
| `layout` | `unbun layout [bin] [outdir]` | 用 module-graph 精确边界 + ELF section 元数据做体积分账（engine / app js / 资产 / 字节码+元数据 / 其余段）→ 打表 + `layout.json` |
| `diff` | `unbun diff <dirA\|indexA.json> <dirB\|indexB.json> [outdir]` | 吃两个 split 产物，归一 minifier 改名噪音后比对模块集合（增 / 删 / 改 / 改名 / 不变）→ `diff.json` |
| `rebuild` | `unbun rebuild <appdir\|app.js> [out]` | `bun build --compile` 反向重打包；**兼作 round-trip 完整性 oracle**：extract→rebuild→run 跑得起来 ⇒ 抽取无损 |

### Claude 专用命令（`cc` 子命名空间，依赖 claude 注释锚点）

| 命令 | 用法 | 简述 |
|---|---|---|
| `cc patch` | `unbun cc patch <channels\|agent-model\|all>[,...] [bin] [--check\|--revert\|--all\|--yes\|--full]` | **就地改写 live claude 二进制**（配 `.bak` 备份 + revert + macOS ad-hoc 重签名）。特性可逗号分隔一次多个；缺省 `bin` 时自动检测；多候选破坏性写在 TTY 下弹交互多选菜单。见下表 |
| `cc patch-loader-hook` | `unbun cc patch-loader-hook <bin> [--out <path>] [--force]` | 把 claude bundle 顶部的等长注释锚替换成只读 loader-hook payload，写**副本**（size 分毫不变，TOC-safe）。守卫：锚点零命中即报错；拒写 `versions/` live 安装区除非 `--force`；有 `.bak` 校验尺寸 |
| `cc run` | `unbun cc run <bin> --ext <script> [args...]` | 拷贝→打桩→spawn 起进程（`CC_EXT=<script>`）→收集输出→删临时副本。对 live 二进制只读。跑任意外部只读脚本的逃生口 |
| `cc introspect` | `unbun cc introspect <bin> --probe <assets\|graph\|facts> [--out <dir>]` | `cc run` + 内置探针：`assets`（`Bun.embeddedFiles`→dump）、`graph`（instrument require→加载序 + 调用图）、`facts`（version / Bun.version / process.versions / env→JSON） |

### `cc patch <feature>` — 就地功能补丁

不同于只读的 `cc run/introspect`（对 live 只读、只打副本），`cc patch` **直接改写 live 二进制**（这是补丁的核心价值），所有改动都是**原地等长替换**（TOC-safe，size 分毫不变）。吸收自原 `~/.claude/scripts/agent-patch/` 与 `~/.claude/scripts/channels-patch/`（原在 `tools/channels-patch/`，已移出仓库）两个 Python 工具，JS 重写并纳入 `bun test`。

| feature | 作用 | 备份 / revert 语义 |
|---|---|---|
| `channels` | 启用 `--channels`（无需 claude.ai OAuth、不受 provider/allowlist 限制）：决策函数塌缩 + feature-flag/permissions/bun-fallback/cap-strip 配套补丁（打全共 9 个 edit block） | 决策塌缩是破坏性改写 → 首次打补丁前建立 `.bak`，`--revert` 从 `.bak` 整文件恢复 |
| `agent-model` | 放开 `Agent`/`Task` 工具 `model` 入参枚举 `E.enum([...])` → `E.string()`，可传任意后端模型名（如 `gpt-5.5`） | 等长可逆替换，无需 `.bak`，`--revert` 就地字节还原 |

```bash
unbun cc patch channels --check          # 只分析所有检测到的二进制、不改文件（快速路径）
unbun cc patch channels --check --full   # 全面路径：逐项子锚点字节明细（全读+完整 classify）
unbun cc patch channels                   # 就地打补丁（多候选 + TTY → 弹交互多选菜单）
unbun cc patch channels,agent-model       # 一次打多个特性（逗号分隔）
unbun cc patch all --all --yes            # 全部特性 × 全部二进制 + 跳过二次确认
unbun cc patch channels /path/claude      # 对指定二进制打补丁（无菜单）
unbun cc patch channels --revert          # 从 .bak 整文件恢复（同样支持交互多选）
unbun cc patch channels,agent-model --revert  # 一次还原多个特性
```

**多特性**：`<feature>` 可逗号分隔一次指定多个（或 `all` = 全部）。同一二进制施加多特性时按**规范顺序**：`channels`（backup 型，需在二进制干净时建立干净 `.bak`）先于 `agent-model`（inplace 型，等长可逆叠加）；`--revert` 自动**反序**（agent-model 就地还原 → channels 从 `.bak` 整文件恢复），保证能干净回到出厂字节。`.bak` 只在 channels 首打时建立、逐字节等于干净原始，不会捕获 agent-model 补丁。

**目标选择（交互 vs 非交互）**：不给 `<bin>` 时自动检测所有安装位（`~/.local`、editor 扩展内置、PATH、Homebrew）。选哪些的决策：

| 场景 | 行为 |
|---|---|
| 显式 `<bin>` / 只检测到一个 | 直接处理，无菜单；破坏性写在 TTY 下弹一次 `confirm`（除非 `--yes`） |
| `--check`（只读）多候选 | 批量全部探测，**永不弹菜单**、不确认 |
| 破坏性写（patch/revert）+ 多候选 + **TTY** | **弹 @clack 交互多选菜单**（逐个探测 version/status/.bak 作标签），选完再 `confirm` 二次确认 |
| 破坏性写 + 多候选 + **非 TTY**（管道/CI） | 拒绝静默批量，要求 `--all` 或显式 `<bin>` |
| `--all` | 跳过菜单、处理全部；TTY 下仍弹一次 `confirm`（除非 `--yes`），非 TTY 视显式意图直接执行 |

破坏性写的确认规则：TTY 下总有一次二次确认（交互菜单内 or direct 的 `confirm`）；`--yes`/`-y` 跳过；非 TTY 无法交互 → 显式 `<bin>`/单候选/`--all` 视为已确认意图直接执行，多候选则拒绝（要 `--all`/显式 bin）。

注意：同一二进制两特性可叠加；但 `channels --revert`（整文件恢复 `.bak`）会连带抹掉同一二进制上的 `agent-model` 补丁，而 `agent-model --revert` 只动自己的位点。

**`--check` 的两条只读路径**：默认**快速路径**（mmap 尾部开窗判级 + 版本抽取，只触碰 bundle 尾部几个百分点，**不全量读入/解码 240MB**），批量探测 7 个二进制 ~0.2s、内存几十 MB；**全面路径**（`--full`）额外给每个子锚点的逐项字节明细（feature flag / bun / cap-strip 各自 clean/patched 计数），代价是全读+全量解码（批量 ~6s / GB 级内存）。两条路径的判级结果一致，差别在信息量而非仅速度；快速判级移植自原 channels-patch 的 `quick_status`。

## 快速上手

```bash
# 纯静态命令的产物由 repoRoot() 定位，恒落**仓库根** refs/claude-code-<version>/
# （与 cwd 无关，不是 tools/unbun/refs/）；从哪个目录跑都一样。
cd tools/unbun
bun install                     # 装 acorn（esbuild 用仓库根的）

# 静态提取 live claude 的 app bundle（缺省切**仓库根** refs/claude-code-<version>/）
bun cli.mjs extract

# 按模块切分（6000+ per-module 文件 + index.json）
bun cli.mjs split

# 体积分账（打表到 stderr + 写 layout.json）
bun cli.mjs layout

# 静态解出内嵌资产（.node / mermaid …）
bun cli.mjs assets

# 运行时内省：dump Bun.embeddedFiles（只读探针，跑二进制副本）
bun cli.mjs cc introspect "$(readlink -f "$(command -v claude)")" --probe assets

# round-trip 完整性 oracle：extract 产物反向重打包成可运行二进制。
# 产物在**仓库根** refs/，从 tools/unbun 用 ../../ 指过去（换成上面 extract 出的真实版本号）。
bun cli.mjs rebuild ../../refs/claude-code-2.1.205
```

产物缺省落**仓库根** `refs/`（已由仓库根 committed `.gitignore` 的 `refs/` 规则忽略）；测试用 `test/fixtures/build-fixture.mjs` 即时 `bun build --compile` 出的小型 SFX（非专有、不入库，同样落被忽略处），不依赖 live claude。

## 文档

| 文档 | 回答 |
|---|---|
| [`docs/spec.md`](docs/spec.md) | **做什么 / 为什么**：三支柱能力、通用 vs Claude 专用界定、命令契约、验收标准 |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | **怎么做的 / 在哪里**：lib 分层、数据流、seam 说明、关键机制点睛 |
| [`docs/FINDINGS-phase0.md`](docs/FINDINGS-phase0.md) | **二进制格式事实**：逆向确证并跨版本核验的 Bun `StandaloneModuleGraph` 字节级布局（下游解码器的地基） |
| [`archive/README.md`](archive/README.md) | **provenance**：`exp/patch-the-claude-binary/` 的原始探索脚本（`git mv` 保历史，加 `ARCHIVED` banner），含被证伪的旧结构模型注解 |

## 依赖

- **acorn**（`tools/unbun/package.json` 本地 dep）— 稳健的顶层语句切分（split）。
- **esbuild**（仓库根已有）— AST 重印美化（beautify）。
- **bun**（≥1.3.14）— 工具本体运行时 + `bun test`。
</content>
</invoke>
