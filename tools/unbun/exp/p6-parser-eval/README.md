# P6 spike — 换 acorn → 更快解析器？评估结论：**保 acorn**

`split` 的绝对主导耗时是 `splitModules` 用 acorn 全解析 19MB app 源（~3s），也是测试套件 ~29s 的真凶。本 spike 评估用更快的解析器（`Bun.Transpiler` / `oxc-parser` / `@swc/core`）替代 acorn 拿模块边界。

**结论：没有可行候选更快——保 acorn。** 反直觉的根因见下。

## 复现

```bash
bun dump-app.mjs      # 抽真 claude SFX 的入口 app → /tmp/unbun-app.js（19.2MB）
bun eval.mjs          # 只跑 acorn 基线
bun add oxc-parser    # （故意不加进项目 deps）
bun eval.mjs          # 再跑：acorn vs oxc 的 byte-identical + 端到端测时
```

## 各候选评估（真 claude 2.1.205，app=19.2MB，Bun 1.3.14）

| 候选 | 能拿到 split 需要的 4 项？* | 端到端耗时（解析 + 消费 AST 拿全部模块） | 判定 |
|---|---|---|---|
| **acorn**（现状，纯 JS） | ✅ 全部 | **~2.6–3.1s** | 基线 |
| `Bun.Transpiler.scan` | ❌ 只给 imports/exports，无 AST、无顶层 var-decl 结构、**无字节区间** | ~1.0s（但拿不到模块边界） | **不可行**：能力不足 |
| `oxc-parser` 0.139（Rust napi） | ✅ ESTree AST、`start`/`end` 字节区间齐全 | **~4.3–4.8s** | **不采纳**：正确但更慢 |
| `@swc/core` 1.15（Rust napi） | AST 有，但 `parseSync` 对 19MB 文件 **Rust 端 panic**（miette 格式化崩），且返回全量 serde-JSON AST（物化更重） | —（崩溃） | **不可行**：崩溃 + 更重 |

\* split 需要的 4 项：① 定位外层 `(function(exports,…){…})` IIFE ② 遍历其 body 顶层 `var X=helper(…)` var-decl ③ 按 helper 签名 + callback arity 识别两族 helper ④ 拿每模块 declarator 的 `[start,end]` 字节区间。

## 关键发现

**1. oxc 的 AST 与 acorn 逐模块字节完全一致（0 mismatch / 6183 模块）。** 正确性无虞：同样识别到 6183 模块、同样两族 helper（esm=`b`/cjs=`K`），每个 declarator 的 `start`/`end` 逐字节相等，oxc 切出的模块能被 acorn 独立重解析。唯一 AST 差异是 oxc 默认 `preserveParens:true`（外层裸 `(function…)` 被包成 `ParenthesizedExpression` 节点，acorn 直接透明），`unwrap` 多认一层即可。

**2. 但 oxc 端到端更慢（~4.5s vs ~3s），根因是 napi 边界的惰性 AST 物化税。** 逐段测时（见 `localize` 过程）：

- `oxc.parseSync(...)` **返回**：~0.9–1.2s（Rust 解析真的快）——但这是**惰性**的，AST 尚未物化进 JS。
- **触碰外层 body 那个 30204 元素的顶层语句数组**（split 必做）：**~3.5–4.6s**——把这个大扁平数组经 napi 边界物化成 JS 对象是全部成本所在。
- 之后遍历、读 `.start/.end`：~30ms（物化后极廉价）。
- 换 `range:false`（默认）省下 ~1s（不建 `range` 字段），仍 ~4.5s。
- 换 raw-transfer `Visitor` 全树走查：~4.1s（它会下钻全部 74075 var-decl / 281937 call，更不划算）。

**3. 这是「Rust 解析器 via napi」对本工作负载的普适劣势，不是 oxc 的偶然。** acorn 是**纯 JS**：一趟 ~3s 解析**当场产出原生 JS 对象**，零跨边界成本。Rust 解析器（oxc/swc）Rust 端解析快（~1s），但 split 必须在 **JS 侧消费** AST——把 19MB 单文件的 AST（至少 30204 顶层节点，深走则数百万）经 napi 边界物化/走查进 JS 才是瓶颈，~3.5–4.5s，净额 **~1.5–2x 慢于 acorn**。**对「大单文件 + 需在 JS 侧消费整棵 AST」这类负载，纯 JS 解析器胜过 Rust-via-napi，因为瓶颈是 AST 桥接而非裸解析。**

## 未采纳选项及原因（record-not-adopted）

- **`Bun.Transpiler.scan`**：唯一「零加载成本、~1s」的候选，但只吐 imports/exports，拿不到顶层 var-decl 结构与字节区间——**能力不足**，无法切模块。
- **`oxc-parser`**：AST 正确、byte-identical，但端到端更慢（napi 物化税）——**换了会让 split 更慢**，违背 spike 目标。
- **`@swc/core`**：19MB 文件 Rust 端 panic + serde-JSON 全量 AST 物化更重——**不可行**。
- **hybrid（oxc 快解析 + 只取顶层）**：仍绕不开 30204 节点数组物化（~3.5s）——无 <acorn 的 oxc 路径。

## 顺带记录的未决风险（若将来仍想换）

- **oxc 字节偏移的 UTF-16 语义未被本 app 检验**：真 claude 2.1.205 的 app **零非 ASCII 字节**（byteLen == strLen），故「oxc 偏移 == acorn 的 UTF-16 码元偏移」这一相等在本输入上是**平凡成立**、未真正区分 UTF-8 vs UTF-16。若将来某 SFX 的 app 含非 ASCII（emoji/Unicode 串），换 oxc 前必须先用合成非 ASCII 输入显式验证 oxc 偏移的码元语义——`split.mjs` 的 `app.slice(start,end)` 是 UTF-16 码元语义。
- acorn 在测试中还兼任**独立重解析 oracle**（`split.test.mjs` / `cli-split.test.mjs` / `double-magic.test.mjs` / `module-graph.test.mjs`）。即便将来 split 换解析器，这些 oracle 应保留一个**不同**的解析器以守 self-consistent-needs-independent-oracle。
