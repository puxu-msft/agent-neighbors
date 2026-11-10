# PoC：shell 解析器选型、坑位实测与双 oracle 差分

结论见 [`../../docs/2026-08-11-shell-parser-poc.md`](../../docs/2026-08-11-shell-parser-poc.md)。

## 依赖不入库

按用户 2026-08-11 裁定，两个解析器**放在项目内但不进版本控制**，只作本机测试手段，不接线、不自动启动。本目录的 `.gitignore` 挡住 `node_modules/`、`package.json`、`package-lock.json`，保持 `git status` 干净。

准备（一次即可）：

```bash
cd my/guards/exp/shell-parser-poc
npm init -y >/dev/null
npm install sh-syntax tree-sitter tree-sitter-bash --no-audit --no-fund
```

**不需要批准 npm install 脚本**：`tree-sitter` 与 `tree-sitter-bash` 随包分发 prebuild，`node-gyp-build` 在 require 时解析，实测无需执行任何第三方安装脚本。（`mvdan-sh` 已在选型中被淘汰，无需安装；`bench-mvdan.mjs` 若要跑需另行 `npm install mvdan-sh`。）

## 主工具

```bash
node differential.cjs            # 双 oracle 差分，20 条语料，退出码 0/1
VERBOSE=1 node differential.cjs  # 连通过项也打印跨度
```

`differential.cjs` 拿 **sh-syntax（mvdan/sh，Go 手写递归下降）** 与 **tree-sitter-bash（生成式 GLR 语法）** 两个独立实现血统互校，判定「哪些文本是注释 / heredoc 正文，因而不该被护栏当代码」。

判据是**显式期望**（`mustMask` / `mustKeep`），不是「两者输出相同」。因为两者跨度约定本就不同：`sh-syntax` 的 `Hdoc` 含结束界定符、`tree-sitter` 的 `heredoc_body` 不含；缩进 heredoc 一个含前导 tab 一个不含。拿输出全等做判据，会把纯约定差异报成分歧，真正的语义分歧反而淹没在噪声里。输出里 `≈` 表示「跨度约定不同但都满足期望」。

## 单项实验

```bash
node bench-shsyntax.mjs     # WASM 方案冷启动，实测新增 28–33 ms
node bench-mvdan.mjs        # 纯 JS 方案冷启动，实测新增 85–134 ms（需另装 mvdan-sh）
node ast-shape.mjs          # 各形态能否解析、未闭合引号是否抛错
node comment-capture.mjs    # 注释跨度捕获，含 `echo a#b` / `echo "a # b"` 负例
node offset-encoding.mjs    # 证明 sh-syntax 的 Offset 是字节偏移而非 JS 下标
node ts-check.cjs           # tree-sitter-bash 能否加载、注释与 heredoc 节点形态
node offset-units.cjs       # 证明 tree-sitter 用 JS/UTF-16 下标（与 sh-syntax 相反）
```

## 两个解析器的差异（实测，接线时必须处理）

| | sh-syntax | tree-sitter-bash |
|---|---|---|
| 偏移单位 | **字节** | **JS/UTF-16 下标** |
| 解析失败 | 抛 `ParseError` | 从不抛错，树里出现 `ERROR`/`MISSING` 节点 |
| heredoc 跨度 | `Hdoc`，含结束界定符 | `heredoc_body`，仅正文 |
| 体积 | 848 KB（含 720 KB wasm） | 20 MB（原生 addon + prebuilds） |
| 定位 | 候选运行时依赖 | **仅测试期 oracle** |

`offset-units.cjs` 与 `offset-encoding.mjs` 是最要紧的两支：它们证明两个解析器的偏移单位**相反**，任一侧直接拿去切字符串，都会在含中文或 emoji 的命令上删错区间。

「从不抛错」同样是坑：tree-sitter 侧若不显式检查 `ERROR`/`MISSING`，未闭合引号会被当成解析成功，fail-closed 就失效了。

## 这套语料自证有效（变异实测）

四发变异，各自打红且归因精确：

| 变异 | 打红 |
|---|---|
| 字节折算改回 JS 下标 | 恰好 2 条非 ASCII 用例 |
| 吞掉 `ParseError` 当作「无注释」 | 恰好 2 条未闭合引号用例 |
| 忽略 tree-sitter 的 `ERROR` 节点 | 恰好 2 条未闭合引号用例 |
| 掩码不生效 | 全部 `mustMask` 用例 |

还原后回到 20/20。
