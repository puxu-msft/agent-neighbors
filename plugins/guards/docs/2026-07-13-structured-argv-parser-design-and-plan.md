# 结构化 argv 解析器重构 —— 设计与实施计划

日期：2026-07-13
状态：**已完成**（v0.6.0）。经两轮对抗性审查定稿、五阶段实施(Phase 0-4)、合并态审查收尾。8 类规则迁移到结构化谓词,组合短旗标绕过(`git add -Av`/`-fdx`)已闭合。85 测试全绿。实现:`scripts/git-argv.mjs`(解析器)+ `scripts/git-discipline-guard.mjs`(引擎三态回落)。

## 背景与动机

`git-discipline-guard` 目前用**一条正则/规则**的方式匹配危险 git 命令。涉及短旗标簇（`-am`、`-fdx`、`-fd`）的规则不得不在正则里**内联手搓短旗标解析**，典型如 commit 那条：

```
re: /\bgit\s+commit\b[^&|;\n]*\s(?:-[^mFcCStu\s&|;-]*a|--all\b)/
```

`-[^mFcCStu\s&|;-]*a` 的意思是「目标字母 `a` 出现在任何取值短选项（m/F/c/C/S/t/u）之前」——因为取值短选项会把同 token 的后续字符吞作参数值（`-mfast` 的 `fast` 是 message，不是 `-f -a -s -t`）。

### 这套做法的三个问题

1. **重复**：`mFcCStu` 排除在 commit 的 `-a`、`-n` 两条规则里各写一遍；`-[A-Za-z]*d[A-Za-z]*`（branch 强删的短簇含 `d`）在强删/力移规则里各写一遍。同一套短簇语义散落在多条正则里，改一处要同步多处。

2. **脆弱**：注释里反复出现「不加 `[a-z]*\b` 尾巴，否则 `-aS` 因词界失败漏拦」这类极微妙的取舍。每条规则都是一个易碎的手工艺品，新增子命令或旗标都要重新推演一遍词界与回溯行为。

3. **不全面**：组合短旗标仍有绕过。`git add -Av` 绕过 add 规则——`-A\b` 的 `\b` 被 `v` 破坏，词界不成立。这与「全局前缀绕过」同类：都是「合法但换了个写法」，agent 可能无意写出。

## 目标

把命令**先解析成结构化模型**（argv 语义），规则改成对该模型的**声明式谓词**，而非正则体操。这与已落地的两层规范化（引号剥离、全局前缀剥离）**同构**——都是「匹配前把命令归一到规范形态」的思路，这次归一到结构化模型。

预期收益：
- 短簇语义**集中一处**（取值短旗标表），规则不再各自手搓。
- 规则可读性：`model.shorts.has('a')` 取代 `-[^mFcCStu\s&|;-]*a`。
- 修掉 `-Av`/`-vA` 类组合短旗标绕过。
- 位置参数计数（branch 强删 vs 力移的判据）、`--` pathspec 检测、fd 重定向排除等，从每条正则重复实现变成解析器统一产出。

## 非目标（有意保留的边界）

- **不追求 shell 完备分词**。护栏定位是「合作但会犯错的 agent，非控制命令串的对手」（见 README 威胁模型段）。因此：
  - shell 别名（`gaa`）、命令藏进变量（`$CMD`）仍不解——这些非「常见误用」。
  - 引号内已被上游 scrub 中和，解析器面对的是已 scrub 文本。
  - 复杂 shell 语法（进程替换、here-doc）不求精确，够用即可。
- **逃生舱不变**：`GIT_DISCIPLINE_OK=1` 前缀仍第一优先放行。
- **规则的判定语义不变**：这是**重构**，58 个现存测试全绿是硬约束。任何测试翻转都必须是有意的行为改进（如 `-Av` 从放行→拦截），并显式记录。

## 设计

### 数据流（三层规范化 → 解析 → 规则）

```
raw cmd
  → quoteScrubbed   (引号剥离，已有)
  → prefixStripped  (全局前缀剥离，已有 —— 注:见下方"与前缀剥离的关系")
  → 段切分 segments()
  → 每段 parseGitInvocation() → 结构化模型 | null
  → 规则.test(model) 逐条匹配
```

### 结构化模型

```js
{
  sub: string,              // 子命令,如 "commit" "stash"
  shorts: Set<char>,        // 展开后的短旗标集合,如 {a, m}
  longs: Map<name, value>,  // 长旗标,value 为 true(布尔)或字符串
  positionals: string[],    // 位置参数(排除 fd 重定向残留)
  dashDash: boolean,        // 是否出现 --
  afterDashDash: string[],  // -- 之后的 token(pathspec)
  raw: string,              // 原段文本(个别规则可能仍需)
}
```

### 取值旗标表（集中的单一事实源）

```js
const VALUE_SHORTS = {
  commit: "mFcCStu",   // -m msg -F file -c/-C commit -S keyid -t template -u mode
  clean:  "e",         // -e pattern
  stash:  "m",         // -m message
  checkout: "bB",      // -b/-B 分支名(其后位置参数=start-point)
  switch: "cC",
  restore: "s",        // -s source
  branch: "",          // ★审查修正:branch 的 -m/-M/-c/-C/-d/-D/-f/-r/-a/-v/-l 在簇里都不吞 glued 值
                       //   (-m old new 取分开的 token)。原草案 "uctm..." 是错误示意,会让
                       //   -fd feat 的 d 被误吞成 f 的值→漏拦。branch 短簇正确值是空。
  add: "",
};
const VALUE_LONGS = {
  commit: ["message","file","reuse-message","reedit-message","gpg-sign","template","untracked-files"],
  // 其余按需
};
```

**VALUE_SHORTS 是整个方案最脆的单点**（branch 4 条规则依赖其精确展开）。因此它必须由 Phase 0 的**穷举测试**钉死每个受拦子命令的取值短旗标集,而非「按需精化」。

短簇展开规则：逐字符展开为 `-x`；遇到取值短旗标即停止（该 token 剩余是粘连值，丢弃；若旗标在 token 末则吞掉下一个 token 作值）；遇非字母字符（`=`、数字）停止。

**取值短旗标的关键规格（审查 ③,checkout -b 系测试翻不翻的前提）**：取值短旗标的**旗标字符仍加入 `shorts`**（记录其存在性,如 `-b` 使 `shorts.has('b')` 为真）,而它**消费的值一律丢弃,绝不进 `positionals`**（可选存入独立 `shortValues` map,但本方案用不到值本身）。

这条规格是两类相反需求的交点:
- 切换类规则需**知道 `-b` 存在**才能放行 `git checkout -b feat`(test 324) → `b` 必须进 `shorts`。
- start-point 规则 `shorts.has('b') && positionals.length>=1` → `-b` 吞掉的分支名 `feat` **必须不进 positionals**,否则 `git checkout -b feat`(无 start-point)会 positionals=[feat] len1 误命中 → 翻转 test 324/327/342。

### 规则改造示例

**关键原则（审查修正）：「统一模型」≠「统一规则」。** 解析器统一产出 `positionals`/`afterDashDash`/`shorts`，但每条规则的判定语义是**异质**的——尤其「是否信任 `--`」逐条不同。天真地把每条都写成 `shorts.has(x)` 会翻转现有测试。下表已修正为**完整**谓词：

| 旧（正则体操） | 新（结构谓词，完整版） | 注意 |
|---|---|---|
| commit `-a\|--all` | `shorts.has('a') \|\| longs.has('all')` | 纯短/长旗标，最简单 |
| commit `-n\|--no-verify` | `shorts.has('n') \|\| longs.has('no-verify')` | 子命令隔离天然（push -n 不误判） |
| **add** `-A\|--all\|.` | `shorts.has('A') \|\| longs.has('all') \|\| positionals.includes('.') \|\| afterDashDash.includes('.') \|\| afterDashDash.some(isDashDangerous)` | **add 不信任 `--`**：`git add -- .` 仍危险、`-- -A` 仍拦（test 472-475）。**卖点「`--` 统一豁免」在此有害**，必须逐规则决定 |
| add `-u`（无 pathspec） | `(shorts.has('u')\|\|longs.has('update')) && afterDashDash.length===0 && positionals.length===0` | 有 pathspec 则放行 |
| clean `-f/-d/-x`（非 dry-run） | `!shorts.has('n') && !longs.has('dry-run') && (['f','d','x'].some(c=>shorts.has(c)) \|\| longs.has('force'))` | 展开后 `-nd` 的 n 正确识别 |
| checkout `.` / `-- .` | `positionals.includes('.') \|\| positionals.includes(':/') \|\| afterDashDash.includes('.')` | 走 positional，非短旗标 |
| restore `.` / `:/` | `positionals.includes('.') \|\| positionals.includes(':/')` | 同上 |
| checkout/switch 切分支 | 见下方「切换类」——涉及裸 `-`、无 `--`+有位置参数等，谓词较复杂 | positional 语义 |
| branch 强删双 lookahead | `shorts.has('D') \|\| ((shorts.has('d')\|\|longs.has('delete')) && (shorts.has('f')\|\|longs.has('force')))` | 依赖 branch 短簇**全布尔**展开 |
| branch 力移三合一 | `!(改名/复制旗标) && (shorts.has('f')\|\|longs.has('force')) && positionals.length>=2` | 位置参数计数 |
| checkout/switch start-point | `(shorts.has('b')\|\|shorts.has('B')\|\|longs.has('create')...) && positionals.length>=1` | `-b` 吞分支名后,剩余 positional=start-point |

**未在原表列出、必须一并设计谓词的规则**（审查补）：`checkout .`、`restore .`、`checkout -`(裸 dash=上一分支)、`checkout main --`(空 pathspec=切换)、`switch --orphan`(清空树) vs `checkout --orphan`(保留树)。这些走 positional/afterDashDash/dashDash 组合,不是短旗标问题。

### 与全局前缀剥离的关系

全局前缀剥离（`git -C dir` → `git`）**保留**——它作用于 `git` 与子命令之间，是解析器识别子命令的前置。两者互补：前缀剥离处理「子命令之前」，短簇展开处理「子命令之后」。可以考虑把前缀识别并入解析器（更统一），或保留为独立的预处理层（改动更小）——**实施时评估，倾向后者以缩小 blast radius**。

### 段边界

解析器按 `& | ; 换行` 切段（引号已 scrub，安全），只解析含 `git <sub>` 的段。这统一了目前各正则用 `[^&|;\n]` 手工约束段内的做法。

## fail-closed 策略（审查定死，不再是待决）

对**拦截型**护栏,解析失败的默认值是语义正确性问题,不是风格选择,必须在 Phase 1 前定死:

- **段根本不是 `git <sub>`** → fail-**open**（放行）。否则 malformed 测试(test 442-460 要求 exit 0)翻转。
- **段是已知拦截子命令,但结构化解析异常** → fail-**closed 到旧正则**。护栏有逃生舱兜底,宁可误伤不可漏拦。

这条策略直接决定架构:**旧正则不删,作为 fallback 长期保留**。见下方双轨设计。

## 双轨设计（长期,非临时脚手架）

每条规则同时持有 `re`(旧正则)与 `match(model)`(新谓词)。引擎逐段解析出 model 后:
- model 解析成功 → 用 `match(model)` 判定（新语义,含 `-Av` 修复等改进）。
- model 为 null 或解析异常 → 回落到 `re.test(该段)` （fail-closed 到旧行为）。

**双轨是永久的冗余防线,不是迁移期临时物**——这与「解析失败 fail-closed 到旧正则」是同一决策的两面。原草案 Phase 4「删除旧正则」**撤销**。

**单规则同一时刻只有一种判定生效**（model 成功用 match,否则用 re）,不存在「同一命令被 re 和 match 双判」——避免 `-Av` 改进启用时新旧判定打架(依赖遍历顺序)。

## 引擎循环（重构后）

```
for each segment in segments(prefixStripped):
  model = parseGitInvocation(segment)   // 可能 null
  for each rule:
    // ★三态回落(审查 ②):迁移与否、解析成败,共三种,回落到两个分支
    if (model && typeof rule.match === 'function')
      hit = rule.match(model)           // 已迁移 + 解析成功 → 新语义(主判定)
    else
      hit = rule.re.test(segment)       // 未迁移(match 缺失) 或 解析失败(model null) → 旧正则
    if (hit):
      if (rule.family === 'add' && refineAllowsAdd(rawCmd, cwd)) continue  // ★契约不变
      block()
```

「model 存在但 `rule.match` 缺失」(未迁移规则)与「model 为 null」(解析失败)**回落到同一分支 `re`**。故任何时刻未迁移规则都走 re,天然无 Phase 2 过渡空窗、不会 `undefined(model)` 崩溃。

**`family` 标签契约（审查 HIGH-1,硬约束）**：`family:'add'` 标签驱动 `refineAllowsAdd()` 的 dry-run 实探层(12 个 dryrun 测试押在它上)。迁移 add 规则到 `match` 时:
- `family` 标签**必须保留**。
- `refineAllowsAdd()` **本次不改**（它有自己的独立 tokenizer 跑在 raw cmd 上,验证过、隔离好）。
- 未来可选:让 refineAllowsAdd 复用 model 的 positionals/shorts 替代其重复 tokenizer——**属 Phase 4+ 额外收益,不是本次必做**。

## 风险与缓解（修订）

| 风险 | 缓解 |
|---|---|
| 重写引入行为回归 | 58 个现存测试是黄金回归网,每阶段跑全绿;先补齐边界测试(Phase 0)再动引擎 |
| **add/checkout/restore 的 `.`/`:/`/`-- -A` 被误当短旗标处理** | 谓词表已修正为完整版:这些走 positional/afterDashDash,且 **add/checkout/restore 不信任 `--`**(逐规则决定信任语义)。Phase 0 锚测试 `git add -- -A`、`git add .` 先钉死 |
| 解析失败漏拦 | fail-closed 到旧正则(双轨永久保留) |
| VALUE_SHORTS 表不全/错标 | 单一事实源 + Phase 0 穷举测试钉死每个受拦子命令;branch 已修正为空 |
| 位置参数计数受 fd 重定向干扰 | 解析器统一排除 `\d+[<>]`、纯 `\d+`;用现有 branch/checkout 测试验证 |
| 段切分改变行为 | quoteScrubbed **必须**在 segments() 之前(实现加断言/测试锁死顺序);段内「任意位置找 `git <sub>`」以保持现状(不改成"仅段首") |

## 实施阶段（修订）

### Phase 0：加固回归网 + 钉死 VALUE_SHORTS（先扩测试,不动引擎）
- 补锚测试(会翻转/易错):`git add -- -A`(保持 block)、`git add .`(保持 block)、`echo git stash && git stash push -- x`(记录现状期望)。
- **VALUE_SHORTS 穷举测试**:对每个受拦子命令,断言其取值短旗标集(尤其 branch=空)。
- 为将改进的行为占位:`git add -Av`/`-vA` 当前放行 → 标记「待拦截」(注释/xfail)。
- 目标:测试套件成为规格,**此阶段全绿(新拦截项未启用)**。

### Phase 1：实现解析器 + 定死 fail-closed（纯函数,独立测试）
- `parseGitInvocation(seg)` + `segments(cmd)` + VALUE_SHORTS/VALUE_LONGS 表。
- 独立单元测试直接断言结构化模型(PoC 已验证核心用例)。
- 明确 null/异常语义(见 fail-closed 节)。不接入规则引擎,零行为影响。

### Phase 2：引擎双轨改造（结构变更,行为不变）
- 循环重构为「逐段解析 → model 有则 match,无则 re」(见上方引擎循环)。
- 所有规则此时仍只有 `re`(match 未写),故 model 成功时 `rule.match` 缺失 → 需保证此过渡态等价旧行为(或 Phase 2 与 Phase 3 首条合并,避免中间空窗)。
- `family` 标签 + refineAllowsAdd 契约验证:12 dryrun 测试全绿。

### Phase 3：逐条迁移规则到谓词
- **只迁短簇/位置参数类规则**（commit -a/-n、clean、add、checkout/switch 切换与 start-point、restore、branch 强删/力移）。无短簇的规则（stash 清扫/drop、worktree remove、update-ref、reflog、reset --hard 等纯长旗标/子命令匹配）**可永久留在 `re`、不迁移**——双轨天然允许,风险为零。
- 迁移顺序按风险从低到高:先迁纯短/长旗标的(commit -a/-n),再迁 positional 语义的(add/checkout/restore 的 `.`),最后迁位置参数计数的(branch 强删/力移、checkout start-point)。
- 每条迁移后跑全套;`-Av` 类改进项在其规则迁移后启用并翻转对应测试(同时该条**摘掉会与新语义打架的旧 re 分支**,只保留能作 fail-closed fallback 的形态——即旧 re 语义是新 match 的子集时可留,冲突时以 match 为准)。

### Phase 4：清理与文档
- **不删**已迁移规则的旧正则（fail-closed fallback）,也**不迁**无短簇规则的 re。仅整理注释,标注「re=fallback, match=主判定」。
- 更新脚本头注、README、reference.md:短簇不再是绕过。
- 版本 bump。合并态 subagent 审查。

## 待决问题（审查两轮后收敛,均已定）

1. ~~取值旗标表完备度~~ → 已定:只覆盖有拦截规则的子命令,其余全布尔短旗标。branch=空。
2. ~~fail-open vs fail-closed~~ → 已定:非 git 段 fail-open,已知拦截子命令解析异常 fail-closed 到旧正则(双轨永久)。
3. **前缀剥离并入解析器还是保留独立层** → 保留独立层(缩小改动),Phase 1 最终确认。
4. ~~Phase 2 过渡空窗~~ → 已定:引擎三态回落(`model && rule.match` 用 match,否则 re),未迁移规则天然走 re,无空窗、无崩溃(见引擎循环)。
