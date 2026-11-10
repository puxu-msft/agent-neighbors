---
doc_status: active
kind: poc-conclusion
date: 2026-08-11
---

# PoC：给护栏引入 bash 语法解析

## 要解决什么

护栏把**注释与 heredoc 正文当成代码扫**，产生纯粹的误报。实测形态：

| 命令 | 今天的判定 | 应有判定 |
|---|---|---|
| `ls  # git checkout .` | 拦 | 放行 |
| `# git stash` | 拦 | 放行 |
| `git status⏎# 别用 git reset --hard⏎git log -1` | 拦 | 放行 |
| `x=$(git rev-parse HEAD) # git reset --hard` | 拦 | 放行 |
| `cat > n.md <<EOF⏎git stash⏎EOF` | 拦 | 放行 |
| `echo "a # b"` / `echo a#b` | 放行 | 放行（已对） |
| `echo "unterminated # git stash` | 拦 | 拦（fail-closed，已对） |

行为还**不一致**：`git log -1  # git clean -fdx` 放行，而 `git log -1  # git reset --hard` 拦——差别只在于前者的规则已迁移到结构化谓词（只看段内第一个 `git`），后者仍是纯正则。18 条规则中 12 条已迁移、6 条未迁移。

反方向还有一个覆盖洞：`echo $(git stash)` **今天放行**，因为 `$(git` 不是独立 token、正则的 `(?=\s|$)` 也不匹配 `stash)`。它是要执行的。

## 为什么不能手搓

`#` 是否起注释作用，取决于引号状态、词边界与行状态；而现有管线是**三趟互不知情的正则**（引号 scrub → 全局选项剥离 → 段切分），彼此无法就"这个 `#` 在不在引号里"达成一致。

也不能用 `shlex` 当 oracle——**实测它与 bash 不一致**：

```
echo a#b     -> ['echo', 'a']     # bash 里 a#b 是一个词
echo ${#x}   -> ['echo', '${']    # bash 里 ${#x} 是一个词
```

在最容易出错的地方给出错误的标准答案，比没有 oracle 更糟。

## 候选与实测

`bash-parser` 最后发布 2022-06、依赖上古 babylon，排除。`tree-sitter-bash` 是 20MB 原生 addon（node-gyp），**作为运行时依赖**对每条命令都要冷启动的 hook 过重——但这个否决只对运行时成立，**作为测试期 oracle 它的体积无关紧要**，见下文。

冷启动实测（本机 node v24.16.0，各 3 次）：

| 方案 | import | parse | 合计新增 |
|---|---|---|---|
| `mvdan-sh` 0.10.1（纯 JS，**已 deprecated**） | 77–122 ms | 8–12 ms | **85–134 ms** |
| `sh-syntax` 0.6.0（WASM 包装 mvdan/sh），node | 11–13 ms | 17–20 ms | **28–33 ms** |
| `sh-syntax` 0.6.0，bun | 16 ms | 25 ms | ~41 ms |

对照基线：`node -e ''` 裸冷启动 35 ms；dispatcher 全链 47 ms（护栏自身逻辑约 12 ms）。

结论：**选 `sh-syntax`**。零传递依赖，2026-07 仍在维护，node 与 bun 均实测可用。

## 功能核验

`sh-syntax` 在 `shlex` 翻车的两处与 bash 一致（`echo "a # b"` 与 `echo a#b` 均**不**产生注释节点），注释跨度经 `Comments[].Hash.Offset` + `Text` 完整可得，多行、纯注释、行尾注释、`$(...)` 之后的注释全部捕获正确。未闭合引号抛 `ParseError`。

## 三个实测出来的坑

1. **`Offset` 是字节偏移，不是 JS 字符串下标。** `echo 中文 # git stash` 的 `Offset=12`，而 `#` 的 JS 下标是 8。直接当下标切会从 `"t stash"` 处下刀——删错区间且把 `# gi` 留在命令里。必须在 `Buffer.from(src,'utf8')` 的字节域上操作再转回。本仓命令里中文遍地，这个坑必踩。
   另有一处同源：注释跨度要用 `Pos`/`End`，**不能**用 `1 + Text.length`——`Text` 是 JS 字符串、其 `.length` 是 UTF-16 单位，而 `Offset` 是字节，混用会在任何非 ASCII 注释上算错。
2. **未闭合引号抛错**，要当 fail-closed 信号，**不可** catch 成"没有注释"。
3. **bun 与 node 都要过**。`run-js.sh` 优先 exec bun。

## 引入方式：用户裁定不入库，先作本机测试手段

用户 2026-08-11 裁定：`sh-syntax` 与 `tree-sitter-bash` **都放进项目内但不纳入版本控制**，不接线、不自动启动，先把本机测试手段备齐。

这个安排把 `tree-sitter-bash` 的定位纠正了：先前按**运行时**成本否掉它（20 MB 原生 addon），而作为**测试期的第二个异源 oracle**体积无关紧要，且它与 mvdan/sh 是完全独立的实现血统（生成式 GLR 语法 对 Go 手写递归下降），正好补上 `shlex` 被证伪后缺的交叉验证源。

落地在 `exp/shell-parser-poc/`，该目录的 `.gitignore` 挡住 `node_modules/`、`package.json`、`package-lock.json`。**实测无需批准 npm install 脚本**——两个 tree-sitter 包随包分发 prebuild，`node-gyp-build` 在 require 时解析，没有任何第三方安装脚本执行。

### 两个解析器的实测差异（接线时必须处理）

| | sh-syntax | tree-sitter-bash |
|---|---|---|
| 偏移单位 | **字节** | **JS/UTF-16 下标** |
| 解析失败 | 抛 `ParseError` | **从不抛错**，树里出现 `ERROR`/`MISSING` 节点 |
| heredoc 跨度 | `Hdoc`，含结束界定符 | `heredoc_body`，仅正文 |

偏移单位**相反**，任一侧直接拿去切字符串都会在含中文或 emoji 的命令上删错区间。「从不抛错」同样是坑：tree-sitter 侧不显式检查 `ERROR`/`MISSING`，未闭合引号就会被当成解析成功，fail-closed 失效。

### 差分工具的判据必须对准断言

`differential.cjs` 的判据是**显式期望**（`mustMask` / `mustKeep`），不是「两个解析器输出相同」。第一版用输出全等，20 条里报出 4 条"分歧"，逐条查下来全是 heredoc 跨度**约定**差异（结束界定符是否计入、缩进 heredoc 的前导 tab 是否计入），而两者都没让危险文本存活——**语义完全一致**。

待断言的命题是「危险文本不再被当作代码，合法代码仍然可见」，判据就必须直接问这句话。换成显式期望后 20/20，其中 4 条标 `≈` 表示约定不同但都满足期望。

### 语料自证有效

四发变异各自打红且归因精确：字节折算改回 JS 下标 → 恰好 2 条非 ASCII 用例；吞掉 `ParseError` → 恰好 2 条未闭合引号用例；忽略 tree-sitter 的 `ERROR` 节点 → 同样 2 条；掩码不生效 → 全部 `mustMask` 用例。还原后 20/20。

## 落地形态

**解析器不进热路径**：只在「快路径判定为拦截」且命令含 `#` 时才解析。平均新增成本约 0，最坏约 30 ms。

这给出一条**结构性**的安全保证：解析器只能把 BLOCK 变成 ALLOW，永远不可能新增拦截。因此本改动在"新增误拦"方向上不可能出错——这比任何测试都强。

**依赖必须 vendor，不能靠 `npm install`。** 插件由 marketplace **目录复制**安装，不会自动装依赖；不 vendor 就等于该能力在真实安装里一次都不运行。运行时只需三个文件：`main.wasm`（720 KB）、`lib/index.js`、`vendors/wasm_exec.cjs`。同时 lazy import 包在 try 里：拿不到解析器就不做放宽，护栏退回今天的行为。

## 验证策略

- **差分 + 单调性**：真实语料跑新旧两条管线，断言**从不出现 ALLOW→BLOCK**，且每处 BLOCK→ALLOW 都能指出被剥离的注释跨度。检查的是改动方向，不是样本。
- **非 ASCII 属性测试**：每条含注释用例自动生成中文/emoji 前缀变体，直接钉住坑 1。
- **变异三发**：字节偏移改回 JS 下标、`ParseError` 吞成"无注释"、lazy import 失败当成"允许"，各自必须打红对应用例。
- **oracle 的边界要说清**：我们不验证 mvdan/sh 对不对（它是 bash 语义的事实标准），只验证**我们用它的方式**对不对。

## 分期

- **P1**：注释剥离，走 block 路径，vendored + lazy + 降级。
- **P2**：heredoc 正文（误报面比注释更大，位置信息在同一份 AST 里，机制复用）。
- **P3**：命令位判定（消 `echo git stash`）。补集实测：`sudo git reset --hard`、`env FOO=1 git reset --hard`、`xargs git reset --hard` 今天全拦、改后全放行，需要包装命令白名单，而该集合不封闭，故白名单必须 fail closed。
- **P4**：反向补 `echo $(git stash)` 覆盖洞。**注意**：P4 会让解析器进入 allow 路径，成本模型与安全论证都要重做，不能顺手做。

## 复现

PoC 代码见 `exp/shell-parser-poc/`。
