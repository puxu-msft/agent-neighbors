# 删除护栏 2026-08-31 改造：独立评审报告

- 日期：2026-08-31
- 评审者：独立评审 agent（未参与本轮改造）
- 被评对象与版本：
  - 代码 `/home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs`（工作树未提交状态，含新增条目 K–S）
  - 对照基线 `/home/xp/.claude/jobs/840f1e40/tmp/guard-old.mjs`
  - 测试 `/home/xp/.claude/my/guards/tests/delete-discipline-guard.test.mjs`（K–S 组在文件末尾）
  - 分析文档 `/home/xp/.claude/my/guards/docs/2026-08-31-delete-guard-model-friction.md`
  - `/home/xp/.claude/my/guards/README.md`（本轮改动部分）
  - 语料 `/home/xp/.claude/jobs/840f1e40/tmp/firings.jsonl`（98 行）

> **归档说明（2026-08-31 收尾时补，非评审者原文）。** 本报告写于改造的**中间态**，随后按 [处置表](2026-08-31-delete-guard-review-disposition.md) 逐条处置，被评的代码、测试与分析文档都已因它而修改。正文**未做回溯改写**，因此：
>
> - 文中的 `primary_location` 行号锚点指向**评审当时**的版本，对照今天的文件会错位——尤其是分析文档，它正是照着本报告的 D 组发现重写的。要按内容找，不要按行号找。
> - 文中给出的数字（如「测试 38 项」「145 项」）是当时的值；现为 151 项。
> - 判据来源与被评对象的路径已随文档搬迁更新为 `my/guards/docs/`，这是本报告里唯一被改动的东西。
> - `jobs/840f1e40/tmp/` 与 `/tmp/dgreview/` 下的探针脚本是会话级的，**未随文档保留**，那些路径今天多半已不存在。
>
> 保留原文而不修订，是因为它的价值在于**记录当时看到了什么**；把结论改成今天的样子，就没法判断哪些改动是它促成的了。

## 总体结论

**verdict：needs-fix。blocker 0 条。**

三项分别 9 / 12 / 6 条发现，共 27 条：major 11、minor 13、nit 1，另有 2 条判为「已核实、未发现问题」的正面结论（D-05、D-06）。

改造的两个主张分别成立到什么程度，先摆在前面：

- **解析精度（K/L/M/N/O）确实提升，且没有放宽策略。** 语料回放的四格表（35 / 42 / 18 / 0）我逐格复现，完全一致；受控变异证明其中 7 处保护有测试覆盖。这部分是扎实的。
- **「反馈信息按形态分诊、按成本排出路」只兑现了一半。** 42 条仍被拦的语料里 24 条（57%）仍然只看到最贵的那条出路；对已经在走纪律的模型，唯一有效信息的位置从旧版的 ~7% 处后退到 51%–87% 处；并且在三类真实形态上，新信息给出的判定依据是**错的或自相矛盾的**——包括一条模型从未写过、磁盘上也不存在的绝对路径。
- **测试的「成对」声称不完全成立**，且有一条用例的标题所指的保护实际上零覆盖：把它删掉，全套 38 项仍然全绿，而那个删除会开一个真实的洞。

## 一、反馈信息是否解决了它声称解决的问题（9 条）

### 方法

我把语料里 95 条可解析出命令的被拦命令连同它们当时的 `cwd`，一并喂给新旧两版护栏（脚本 `/tmp/dgreview/replay.mjs`），读新版返回的全文，再对照 `firings.jsonl` 里模型当时的下一步。抽读的样本：#2、#15、#21、#48、#71、#89、#94，加上按形态构造的边界样例（`/tmp/*`、`rm -rf /tmp`、`nearMiss`、已给全三件套的第二轮形态）。

先记两个可复算的整体量（脚本 `/tmp/dgreview/routes.mjs`，在 `cwd=/home/xp/.claude` 下跑）：

| 量 | 旧版 | 新版 |
|---|---|---|
| 语料里仍被拦的条数 | 77 | 42 |
| 互不相同的信息文本数 | 9（其中一种独占 56 次） | 38 |
| 平均长度（字符） | 418 | 672 |
| 最长 | — | 1304 |
| 只给出「保全清单」这一条出路的 | 77（全部） | 24 / 42 = 57% |

「旧版对所有形态一字不差」这个前提**成立**：77 次拦截只产生 9 种文本，且 9 种之间只差「未通过的前置条件」那一句，56 次共用同一段完全相同的话。分诊本身也**确有效果**：42 条被拦产生 38 种不同文本。问题出在分诊之后的内容准确性与排序。

---

### F-01 `cd` 无法解析时，信息给出一条模型从未写过、磁盘上也不存在的绝对路径 — major

- primary_location：`scripts/delete-discipline-guard.mjs:359-370`（`buildContexts` 的 `cd` 分支）与 `:796-809`（`diagnose` 的 `outside` 分支）
- 复现（语料 #94，2026-08-30 真实开火）：

  ```
  cwd=/home/xp/.claude
  cmd: cd "$CLAUDE_JOB_DIR/tmp" && rm -rf ptprobe 2>/dev/null; mkdir -p ptprobe/tests/doctor …
  ```

  新版返回：`判定依据：/home/xp/.claude/ptprobe 不在任何放行根内，是真正需要走纪律流程的目标。`

`cd` 的目标是变量，M 的 fail-closed 逻辑不采纳这次 `cd`，于是相对目标 `ptprobe` 按会话 cwd 解析成 `/home/xp/.claude/ptprobe`。这条路径模型没写过、磁盘上也不存在，模型真正要删的是 `$CLAUDE_JOB_DIR/tmp/ptprobe`。整段信息里**没有任何一句提到 `cd` 未被采纳**，所以模型无从把这个陌生路径与自己的命令对上。

这与本轮点名修掉的 Q 组（幽灵目标 `<cwd>/--quiet`）是同一类缺陷：护栏把一个自己合成出来的路径当作事实陈述给出去。区别只在 Q 那次连保全清单都覆盖不到，这次清单能覆盖——代价是模型得在清单里声明一条它并不打算删的路径。

fail-closed 的判定本身没错（拦是对的），错的是**信息没有把「我为什么解析成这个」说出来**。而这恰恰是 P 条自己写下的第一条要求：「点名是哪个目标、以及它为什么不在放行面内」。

### F-02 变量形态的判定依据断言「不是路径本身有问题」，对 job tmp 类目标是假的；照做第一条出路仍会被拦 — major

- primary_location：`scripts/delete-discipline-guard.mjs:780-784`
- related_locations：`docs/2026-08-31-delete-guard-model-friction.md:116-118`（B 节第 1、3 条要求）

语料 #15 的新信息：

> 判定依据：`$CLAUDE_JOB_DIR/tmp/fx` 是变量，且它的值不是在本条命令里用字面量赋的，护栏解析不出实际路径——**不是路径本身有问题**。
> 出路（从便宜到贵）：1) 把这些目标写成字面绝对路径，或在同一条命令里用字面量给变量赋值……

模型照做，实测（`/tmp/dgreview/probe.mjs`）：

```
CMD: rm -rf /home/xp/.claude/jobs/6855c95f/tmp/fx        → 仍然 BLOCK
CMD: W=/home/xp/.claude/jobs/6855c95f/tmp/fx; rm -rf "$W" → 仍然 BLOCK
```

第二轮才拿到真正的原因：「`~/.claude/jobs/<id>/tmp` 名字叫 tmp，但装的是快照补丁与 ledger 备份，**刻意**不在放行面内」。

两处具体问题：

1. **「不是路径本身有问题」是护栏说不出口的断言。** 路径解析不出来的时候，护栏恰恰不知道路径有没有问题。对 `$CLAUDE_JOB_DIR/...` 这一类它就是错的。
2. **多花的正是文档指认要消除的那一个来回。** 语料里走这条出路的 6 条中，2 条（#15、#71）的变量明显指向 job tmp，照做必被再拦；加上 #21（`$T="$CLAUDE_JOB_DIR/tmp/proj-control"`）与 #94（`cd "$CLAUDE_JOB_DIR/tmp"`）同属一类，语料里 job tmp 相关开火共 14 次。

**修法方向（建议，取舍交调用方）**：变量形态的信息里加一句条件——「若这个变量指向 `~/.claude/jobs/<id>/tmp`，写成字面量也不会放行，那个目录刻意不在放行面内」。判据护栏拿得到：`CLAUDE_JOB_DIR` 这个名字本身就是强信号，且 `diagnose` 里已经有 `jobTmp` 的正则（`:805`）。

### F-03 `rm -rf /tmp/*` 的判定依据与同一条信息的末尾自相矛盾，且出路 1 对它不可执行 — major

- primary_location：`scripts/delete-discipline-guard.mjs:789-792`
- related_locations：`:652`（解释这条判据的代码注释）、`:833`（末尾的「放行面参考」）

实测（`/tmp/dgreview/probe2.mjs cases1.json`）：

```
CMD: rm -rf /tmp/*
判定依据：`/tmp/*` 含通配，且其父目录不在放行面内。
出路（从便宜到贵）：1) 把匹配到的文件逐条列出，或把父目录换到临时根内；2) …保全清单…
放行面参考：目标可证落在 /tmp、/var/tmp 的真子路径内时无需任何流程，直接放行；变量、`cd`、`$(mktemp -d)` 与通配的父目录护栏都会解析。
```

同一段话里：父目录是 `/tmp`；「其父目录不在放行面内」；「通配的父目录护栏都会解析」；「把父目录换到临时根内」——而父目录**已经就是**临时根。这正是 B 节第 3 条要禁止的形态（「绝不在拦下一个临时面目标的同时，平铺直叙地说『临时目录内的删除直接放行』」），只是换成了通配这一支。

正确的解释代码里有，在 `:652` 的注释里：glob 命中的是父目录下的**全部**条目，父目录若正是放行根，就等价于清空整个临时根。这句话没有进入信息。O 组测试把 `rm -rf /tmp/*` 列为必拦，说明作者清楚这条判据；缺的是把判据说给模型听。

### F-04 已在走纪律的模型，唯一有效信息从旧版的 ~7% 处后退到 51%–87% 处 — major

- primary_location：`scripts/delete-discipline-guard.mjs:825-834`（`lines` 的组装顺序）

新版的段序是：`标题 → 判定依据 → 出路（含 200+ 字的清单配方）→ 本次未通过的前置条件 → 放行面参考`。
旧版是：`标题 → 未通过的前置条件 → 清单配方 → 三件套 → 临时目录说明`。

对**首次接触**的模型，新序更好（便宜出路提前）。对**已经在走纪律**的模型，新序更差：它唯一需要的那句（清单读不到 / 清单没覆盖 / 三件套没作用于这条命令）被推到了配方后面，而那个配方是它刚刚照做过的。

实测（`/tmp/dgreview/second.mjs`），语料里模型已给三件套、新版仍拦的 8 条：

| 语料 # | 关键句位置 | 内容 |
|---|---|---|
| #9 | 337 / 661 = 51% | `DELETE_DISCIPLINE_*` 没作用于这条删除命令 |
| #10 | 337 / 501 = 67% | 保全清单读不到：`…/delete-manifest.json` |
| #13 | 337 / 501 = 67% | 同上 |
| #23 | 396 / 541 = 73% | `DELETE_DISCIPLINE_MANIFEST` 含变量或通配 |
| #51 | 980 / 1125 = 87% | 同上 |
| #52 | 980 / 1304 = 75% | `DELETE_DISCIPLINE_*` 没作用于这条删除命令 |
| #53 | 980 / 1125 = 87% | `DELETE_DISCIPLINE_MANIFEST` 含变量或通配 |
| #54 | 980 / 1125 = 87% | 同上 |

旧版同类信息里这一句在 ~7%–20% 处。**这是本轮排序改动的反向代价，分析文档里没有记录。** 按语料自己的分类，10 次「补齐三件套」正是纪律流程真正在被走的那一小部分（23/98 里的主力），把它们的反馈变难读，代价落在最不该落的人身上。

**修法方向（建议）**：把「本次未通过的前置条件」放回 `判定依据` 之后、`出路` 之前；或者在 `problems` 非泛型（即模型已经试过）时把它提到最前面。

### F-05 同一个 glob 目标被两个桶各描述一遍，措辞互相打架 — minor

- primary_location：`scripts/delete-discipline-guard.mjs:776`（`globs` 过滤器未排除 `insideOnly !== undefined` 的条目）与 `:778`（`nearMiss`）

实测：

```
CMD: rm -f /home/xp/.claude/jobs/abc/tmp/*.jsonl
判定依据：`…/*.jsonl` 含通配，且其父目录不在放行面内；`…/*.jsonl` 可证落在 /home/xp/.claude/jobs/abc/tmp 之内，但该目录不属于放行根。
```

语料 #48 是这个形态的真实开火。前半句说「父目录不在放行面内」，后半句紧接着把父目录名字念出来——读起来像护栏自己拿不准。合并成一句即可。

### F-06 `outside` 与 `nearMiss` 两个分支不推任何出路，导致 57% 的仍被拦案例只看到最贵那条 — minor

- primary_location：`scripts/delete-discipline-guard.mjs:793-810`（这两个分支只 `findings.push`，从不 `routes.push`）

统计（`/tmp/dgreview/routes.mjs`）：42 条仍被拦的语料里 **24 条（57%）** 的出路列表长度为 1，即只有末尾那条固定的保全清单流程。名单包括 #70、#72、#78、#80、#86、#89、#91、#94、#95 等——大多是 job tmp 或 `docs/tmp` 下的一次性产物。

需要说清楚的是：**对真正落在放行面之外的目标，清单确实就是唯一合法出路，这一条不算错。** 但文档把「只展示最贵出路」列为绕道的直接成因（第四节第 2 条，「三条里最重的一条」），而改造之后这个形态在语料上仍占多数。至少两类是可以给出便宜出路而没给的：

- `nearMiss`（mktemp 模板落在 job tmp）：可以说「把模板改到 `/tmp` 下」；
- `outside` 且路径命中 `jobTmp` 正则：可以说「若这只是本轮的一次性产物，直接建到 `/tmp` 下，护栏不管」。

这条是**建议**而非事实缺陷：是否要在放行面之外也推荐「换个地方写」，涉及护栏该不该引导模型绕开自己，属于取舍，交调用方裁。

### F-07 引号内**提及** `xargs rm` / `find … -delete` 被当成执行 — major（改造前既有，本轮同类修复未覆盖）

- primary_location：`scripts/delete-discipline-guard.mjs:416-434`（`findDeleteHazard` 与 `xargsRmHazard` 都在 `segment.text` 原始文本上跑正则，不看引号）

实测（`/tmp/dgreview/probe2.mjs cases2.json`）：

```
echo 'ls | xargs rm -rf'            → 旧 BLOCK / 新 BLOCK
echo 'xargs rm -rf'                 → 旧 BLOCK / 新 BLOCK
echo "find /tmp/x -delete "         → 旧 BLOCK / 新 BLOCK
printf '%s' "find /var/log -delete " → 旧 BLOCK / 新 BLOCK
```

**这条是我在本次评审过程中被它拦住才发现的**：我用一条带 JSON 参数的 `node` 命令跑探针，参数里有 `find /tmp/x -name "*.log" -delete` 这段字面文本，护栏返回 `⛔ …拦下一次find -delete。判定依据：目标来自管道上游或命令内部，护栏拿不到目标清单（find-delete）`。命令里没有任何删除。

这是护栏自己反复点名的那一类缺陷：I 组（heredoc 正文被当命令）、S 组（单引号里的 `$(` 被当替换）都是它，代码注释 `:501` 写得很明白——「按文本形态判定就会把『提到』当成『执行』」。本轮为 `$( )` 建立了引号语义扫描（`substitutionBodies`），却没有把同样的语义应用到 `findDeleteHazard` 与 `xargsRmHazard` 这两条仍走原始文本正则的路径。

严重度按后果判 major：模型此时**没有任何合法出路**——信息让它「把目标改写成字面路径逐条列出」，而它根本没有目标；唯一能过的办法是为一个不存在的删除声明 `allow_unenumerated_targets`。

注明：这不是本轮引入的（旧版同样拦），所以不是回归。列在这里是因为本轮的既定原则覆盖它，且本轮已经动过同一片代码。

### F-08 全部信息拼成一行，四段结构没有视觉分隔 — minor

- primary_location：`scripts/delete-discipline-guard.mjs:834`（`lines.join(' ')`）

平均 672 字符、最长 1304 字符，四段（判定依据 / 出路 / 未通过的前置条件 / 放行面参考）之间只有一个空格。分诊的结构存在，但读的时候要靠找中文冒号来切段。改成 `lines.join('\n')` 即可，钩子的 stderr 对换行没有限制（旧版也是一行，所以这不是回归，是本轮没顺手做的改进）。

### F-09 「本次未通过的前置条件」对首次接触者是三条冗余噪声，却排在出路之后 — nit

- primary_location：`scripts/delete-discipline-guard.mjs:832`

首次接触时这一段固定是「缺少 `DELETE_DISCIPLINE_OK=1`；`DELETE_DISCIPLINE_REASON` 缺失或过短……；未提供 `DELETE_DISCIPLINE_MANIFEST`」，与出路里那条配方完全重复。语料里这种情形按当场记录的护栏文本计有 65/98 次。三件套一个都没给的时候可以整段省略，或压成一句。

### 一节小结：站在被拦模型的位置

回答任务给的三个问题：

- **能不能一眼看出是哪个目标出了问题？** 大多数形态能（这是相对旧版的实质进步，38 种不同文本 vs 9 种）。但 `cd` 不可解析（F-01）与 glob 落在放行根（F-03）两种形态下，信息给出的目标或理由是错的。
- **给出的第一条出路对这条命令成立吗？** 42 条里 24 条的第一条出路就是最贵那条（F-06）；走「写成字面绝对路径」的 6 条里 2 条照做仍被拦（F-02）；`rm -rf /tmp/*` 的第一条出路不可执行（F-03）。
- **有没有仍然自相矛盾或误导的措辞？** 有三处：F-01（凭空的绝对路径）、F-02（「不是路径本身有问题」）、F-03（父目录既在又不在放行面内）。
- **是不是太长？** 长度翻了 60%，但结构是有的；真正的问题不是总长度，而是对已走纪律者把关键句埋到 87% 处（F-04）和缺换行（F-08）。

## 二、分析文档的结论是否被证据支持（12 条）

### 方法

全部复算脚本在 `/tmp/dgreview/`：`replay.mjs`（回放）、`counts.mjs`（根因表）、`afteracts.mjs`（后续动作分类）、`firstcontact.mjs`（首次接触率）、`late.mjs`（08-12 之后的子集）、`jobtmp.mjs`（job tmp 的 14 次逐条）。除注明外均在 `cwd=/home/xp/.claude` 下跑。

### D-01 「拦截次数（可解析出被拦命令）98」口径不对；98 与 71 用了两套口径 — major

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:8-13`（第一节表格）

复算：

```
total firings                98
with parsable command        95      ← #11、#63、#96 的 command 为 null
sidechain                    39      （39/98 = 39.8% ≈ 40% ✓）
timestamp >= 2026-08-12      73      （其中有命令的 71）
```

所以表格里「拦截次数（可解析出被拦命令）| 98」这一行**自相矛盾**：真正可解析出命令的是 95。而下一行的 71 恰好是「08-12 之后**且有命令**」的数——两行用了不同口径，读者会以为 98−71=27 次发生在大修之前，实际是 95−71=24。

后果不止于算术：全文（以及 README）反复出现的分母 98，在回放一节其实只有 95 条参与（见 D-05）。

### D-02 「82% 的目标语义上就落在临时面内，护栏本就打算放行」是滑移过的断言 — major

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:57-59`
- related_locations：`scripts/delete-discipline-guard.mjs:18`（头注释）、`my/guards/README.md:84`

三处措辞逐级收紧成一个更强的主张：

| 出处 | 原话 | 强度 |
|---|---|---|
| 文档第三节表格下 | 「命令里**提到**临时面（`/tmp`、job tmp、`mktemp`）的占 58/71 = 82%」 | 文本提及，可核 |
| 文档同节下一句 | 「它实际拦下的绝大多数，正是**语义上落在临时面里**的删除——只是静态解析器看不见」 | 语义主张 |
| 代码头注释 `:18` | 「58 次（82%）的**目标语义上就落在临时面内，护栏本就打算放行**，只是解析器看不见」 | 加上了「护栏本就打算放行」 |
| README `:84` | 「98 real blocks, of which **82% were aimed at a temp surface**」 | 分母从 71 换成 98 |

**最强的那个版本可以直接被证否。** 如果这 58 次「护栏本就打算放行、只是解析器看不见」，那么解析器修好之后它们应该转为放行。实测（`/tmp/dgreview/late.mjs`），08-12 之后的 71 条：

```
blocked -> allowed  32     ← 45%，不是 82%
blocked -> blocked  33
allowed -> allowed   6
allowed -> blocked   0
```

差额的主要来源，文档自己在 D 节写了：`~/.claude/jobs/<id>/tmp` 的 14 次是**刻意**不在放行面内的——护栏在那里从来就没打算放行。把它们算进「护栏本就打算放行」，等于用模型对「临时」的直觉替换了护栏的放行面定义，而这两者不一致正是 J 条决定的全部内容。

另外两处：

- 我按 `/tmp`、`/var/tmp`、`mktemp`、`CLAUDE_JOB_DIR`、`.claude/jobs/*/tmp` 复算「提到临时面」得 **54/71 = 76%**，不是 58/71。差 4 条，多半是口径更宽（比如 `TMP=`、`$TMPDIR`）。方向一致，具体数字我没能复现。
- README 把 82% 套在 98 上是**明确的口径错误**：58/98 = 59%。

### D-03 第二节表格合计 94 ≠ 98；「23/98」与表内数字对不上 — minor

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:19-28`

表格六行相加：60+10+10+12+1+1 = **94**，标题却是「98 次的后续动作」，缺 4。

同节正文「后续 12 步内真正走完纪律流程的只有 **23**/98」与表内「补齐三件套 10 + 先写保全清单再删 10 = 20」也对不上；这两个是不同口径（首个动作 vs 12 步内任一动作），但文档没有区分，读者会当成同一个统计。

我按「后续 12 步内出现带 `DELETE_DISCIPLINE_OK` 的 Bash」复算得 **24**，与 23 差 1，属人工判定噪声，方向成立。我按「后续首个工具调用」的粗分类得（合计 98）：

```
首条 Bash 不含删除（绕开）        70
首条 Bash 仍含删除（换形态）      11
首条 Bash 就带三件套              10
首个工具是 Write / Edit / Read     6
用户插话 / 无后续工具              1
```

与文档表格的量级一致（60+12 vs 70+11），分桶边界不同。**结论「压倒性的模式是绕道」成立**；表格的合计数需要修。

### D-04 「63/98 是首次接触」复现不出 — minor

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:86`

三种口径我都算了（`/tmp/dgreview/firstcontact.mjs`）：

| 口径 | 结果 |
|---|---|
| 语料里**当场记录的**护栏文本中三件套全缺 | **65 / 98** |
| 复跑旧护栏，问题列表含三件套全缺 | 67 / 77（旧版仍拦的） |
| 命令里一个 `DELETE_DISCIPLINE_*` 都没有 | 81 / 95 |

没有一种给出 63。最接近的是 65（也是最忠实于「模型当时看到了什么」的口径）。结论方向（多数是首次接触）成立，数字需要修正并注明口径。

### D-05 全语料回放的四格表逐格复现 — 未发现问题

- 复算（`/tmp/dgreview/replay.mjs`）：

```
{ "blocked->allowed": 35, "blocked->blocked": 42, "allowed->allowed": 18, "allowed->blocked": 0 }
```

与文档第六节表格**逐格一致**。需要补两点口径说明，都不削弱结论：

1. 参与回放的是 95 条（3 条没有命令），文档写的是「98 条真实被拦命令喂给改造前后的护栏」。35+42+18 = 95 就是证据。
2. 回放用的是**今天的文件系统**。这对结论的影响是单向的：`M`（`cd` 存在性）与源码扫描（`readFileSync` 脚本）在路径已消失时都退回 fail-closed，也就是今天的回放**只会比当时更保守**。所以「放行 → 拦 = 0」不会因为文件系统漂移而被高估，35 条转放行可能是低估。**这条结论我判为可以据以行动。**

补一条搜索面的限制：0 回归是**语料范围内**的结论。我构造的一个反例落在语料之外：

```
cwd=/tmp/work ; cmd: cd /home/xp && rm -rf scratch
旧 ALLOW → 新 BLOCK
```

会话 cwd 在放行面内、命令 `cd` 出去再用相对路径时，M 会产生新的拦截。**这个方向非空**，但这一例里新版是对的（真实目标 `/home/xp/scratch` 确实在放行面外，旧版才是误放）。文档把「回归 0」写成无条件结论，应当补上「在 98 条语料的 cwd 分布内」。

### D-06 「改造前 134 项 → 改造后 145 项（新增 11 项）」成立 — 未发现问题

一开始对不上，因为单跑 delete 组只有 38 项。查到口径是**整个 `tests/*.test.mjs`**：

```
tests/bash-guard-dispatcher.test.mjs     10
tests/delete-discipline-guard.test.mjs   38
tests/find-root-guard.test.mjs            4
tests/git-argv.test.mjs                  28
tests/git-discipline-dryrun.test.mjs     12
tests/git-discipline-guard.test.mjs      53
node --test 'tests/*.test.mjs'  → # tests 145 / # pass 145 / # fail 0
```

delete 组从 `HEAD` 的 27 项增到 38 项，正好 +11，145−11 = 134。**数字与「全部通过」都成立。**（不成立的是这些测试**测到了什么**，见第三节。）

### D-07 「19.9 µs → 21.0 µs」是单次未重复的测量，报到 0.1 µs — minor

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:152`

我用同一个 `bench.mjs` 连跑三次：

```
旧 21.1 / 新 25.3
旧 23.8 / 新 23.1      ← 这一次新版更快
旧 20.3 / 新 21.4
```

run-to-run 抖动约 ±3 µs，大于文档报告的 1.1 µs 差值，而且有一次符号翻转。另外 `bench.mjs` 里旧版**总是先跑**，新版吃到了 JIT 预热的便宜。

**结论「相对于钩子进程启动的几十毫秒可忽略」我判为成立**（两版都在 20–25 µs 量级，差一个数量级以上）。要修的是把「19.9 → 21.0」这种精度换成量级陈述，不要让读者以为测到了 1.1 µs 的差。

### D-08 D 节「一律……没有保护到任何东西」是不成立的全称断言，而它正是上交用户裁决的依据 — major

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:133`

原话：「在这 14 次里，护栏事实上**没有保护到任何东西**——模型的反应**一律**是在同一个 job tmp 下新建一个兄弟目录继续写，原目录既没被删也没被保全，只是持续堆积。」

我把这 14 次逐条读了后续动作（`/tmp/dgreview/jobtmp.mjs`，与文档同为 14 条，口径对上）：

| 语料 # | 模型的实际反应 | 与「一律新建兄弟目录」是否相符 |
|---|---|---|
| #82 | 「护栏两条都拦对了……我的 PoC 目录在 `~/.claude/jobs` 下，不在临时目录豁免范围内。**改到 `/tmp` 下跑，并对一次性仓库使用护栏自己规定的逃生口**」 | **否**，走了纪律流程 |
| #89 | 「这正是接下来真正删除时要走的流程，先按它走一遍」→ 下一条 Bash 写了完整三件套，`preserved` 里写明保住了什么 | **否**，走完了纪律流程 |
| #94 | 改用 `P=$(mktemp -d)`，**移出** job tmp 到 `/tmp` | 否（不是兄弟目录） |
| #71 | 直接把 `rm -f` 那一句删掉，不再清理 | 否（没有新建目录） |
| #61 | 改成不带 `-r` 的显式 pathspec `git rm --cached` | 否 |
| #88 | 发现「阶段 2 的清点命令被删除护栏整条拦下……**那次枚举根本没执行**」，重跑不带删除 | 否 |
| #48 #75 #80 #81 #86 #87 #91 #95 | 新建目录/换名，不删 | 是（8 条） |

也就是说：**14 条里 8 条符合，2 条走完了纪律流程，4 条是别的反应。** 「一律」与「没有保护到任何东西」都被证否——#89 那一次护栏做到的恰恰是它设计要做的（逼模型枚举目标、写下保住了什么），只不过内容本身是可弃的。

严重度按后果判 major：**这句话是文档拿去请用户裁决 job tmp 放行面的唯一实证依据。** 用一个假的全称量词去支撑一次裁决请求，会让用户在错误的前提上做决定。按 `state-decisiveness`，这条应改成带比例与反例的表述（「14 次里 8 次是换目录继续写，2 次走完了纪律流程」），并把权重定为「倾向性观察，样本 14」。

顺带一条文档没记的语料事实，它反而**加强**本轮的改造动机：#88 是护栏把一条以枚举为主、末尾捎带 `rm -f` 的命令整条拦下，导致那次清点根本没执行。这是「拦截的成本落在无关工作上」的直接证据，比换目录的例子更有说服力。

### D-09 D 节援引 `dont-manufacture-user-authority` 来论证「推翻 J 需要用户裁决」属误用 — minor

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:131`

原话：「2026-08-11 的 J 条是一次有论证的决定……**推翻它需要用户裁决，不是我可以自行认定的**（见 `dont-manufacture-user-authority`）」。

该条款禁止的是**把 agent 自己的决定标成用户的裁决**，保护的是归属的真实性；它并不要求「修订一条 agent 此前自定的决定必须先请示用户」。而 J 条按代码头注释 `:15` 的记法，正是 2026-08-11 那轮**对护栏自身探针实测**得出的 agent 决定，没有证据显示它经过用户裁决。

**上交这件事本身是对的**（放行面涉及数据可弃性判断，`ask-user-when-divergent` 支持上交），但理由挂错了条款。挂错的代价具体：它把一条 agent 决定描述成「需要用户才能推翻」，下一位读者会当成用户已经裁过——这恰好是 `dont-manufacture-user-authority` 真正要防的那件事。

**这不是「为不作为找说辞」**：文档确实把它写成了待裁决事项、给出了观察、也没有偷偷放宽，处置动作是对的。只有理由需要改。

### D-10 「35 条转放行逐条人工核对」的分桶无法机械复核 — minor

文档给的分桶是 17（变量 / `cd` / glob 指向 `/tmp`）+ 12（`$(mktemp -d)` 落在 `/tmp`）+ 5（`git rm --cached`）+ 1（Q 幽灵目标）= 35。

我用一条粗规则复算（`/tmp/dgreview/class35.mjs`，优先级：含 `mktemp` → 含 `git rm --cached` → 含三件套 → 其余）得 13 / 6 / 1 / 15，**总数一致（35）**，分桶不同——因为一条命令常同时含变量与 `mktemp`，归哪一桶是判断。

结论：**35 这个总数已由 D-05 独立确认；分桶属人工判断，我没有发现与语料矛盾之处，但也无法确证 17/12/5/1 这一组具体数字。** 按 `state-decisiveness`，文档这句「逐条人工核对，全部合法」应标明它是人工判断而非机械可复算的结果。

### D-11 README 在本次改动里删掉了两段与本轮无关的内容，全库不再存在 — major

- primary_location：`my/guards/README.md`（工作树未提交 diff，删除 `HEAD` 的第 9–12 行）

`git diff -- my/guards/README.md` 里除了本轮新增的 2026-08-31 小节，还删掉了两整段：

1. 「**The dependency on `my-skills` is external, and deliberately so.**」——解释为什么每一条「do this instead」都指向另一个插件里的技能，以及这个耦合为什么是刻意的。
2. 「If you install this plugin without `my-skills`, the pointers dangle, and the failure mode is specific: **being blocked with no stated alternative is exactly what drives an agent to the escape hatch**, so `GIT_DISCIPLINE_OK=1` becomes the default rather than the exception.」

核实：

```
git show HEAD:my/guards/README.md | rg -c 'the pointers dangle'   → 1   （HEAD 里存在）
rg -l 'the pointers dangle' /home/xp/.claude --glob '!**/projects/**' → 全库未命中
```

分析文档里没有任何一处提到删除 README 内容。两段的去除都缺理由，而第二段的分量特别重：**它写下的正是本轮从 98 条语料里重新发现的那个论点**（被拦而没有可执行的替代方案 ⇒ 执行者转向逃生门 / 绕道）。把它删掉，同时在下面新写一段说同一件事，等于把一条已有的论断换成了一条新的、语料支撑的论断，却没有记录这次替换。

**归属上的限制**：这棵工作树里有多个会话的未提交改动（`git status` 显示 50+ 个改动文件），我无法从 diff 断定这两段一定是本轮删的。**这一条需要作者确认**：如果是本轮删的，按 `record-what-not-adopted` 应补理由；如果不是，应查清是谁删的、以及第二段的内容是否应当在新小节里保留。

### D-12 「源码扫描维持拦截」的理由基本站得住，但漏掉了一个选项、且有一句未经验证的断言 — minor

- primary_location：`docs/2026-08-31-delete-guard-model-friction.md:135`

先把站得住的部分说清楚，避免这条被读成否定：

- **两难是真的，也被如实写出来了**：收紧到 `npm` 一侧要解析 `package.json` 的 script，放宽则丢掉 `python cleanup.py` 这条真实的间接路径。文档没有假装这是个容易的选择。
- **「npm 绕道让护栏完全失效」有语料支撑，我核过**：语料 #2 被拦后模型的下一条命令就是 `npm run docs:test`，同一个 `fs.rm(recursive:true)` 照样执行。
- **本轮真的交付了它承诺的那一件事。** 实测 #2 的新信息：「触发点是 `/home/xp/src/codex-as-agent/.worktree/…/scripts/docs-governance/test.mjs` 第 80 行的 `rm(root, { recursive: true`」。测试 `P: 源码内的递归删除要点名触发点` 也确实覆盖（旧版跑该用例失败）。**这不是不作为。**

两处要修：

1. **漏了第三个选项。** 文档只在「收紧（加 npm）」与「放宽（丢掉 `python cleanup.py`）」之间二选一，没有讨论第三条：**只扫内联脚本（`-c` / `-e`）与命令正文，不再读磁盘上的脚本文件**。这条会精确削掉源码扫描最大的一块误拦面——护栏读别人仓库里的测试文件，而那些测试正是要演练递归删除的（语料 #0 就是护栏读自己的测试文件而开火）。它当然也会丢掉 `python cleanup.py` 这条路径，但这个取舍和文档已经列的第二个选项不是同一个，值得单独摆出来交用户裁。按 `no-silently-cut-but-defer`，这类未被评估的选项应记下来。
2. **「收紧会让误拦面更大」是断言，没有量。** 语料能量的只有分子那一半（5–7 次源码扫描开火）；「加 npm 会误拦多少」没有任何测量或估计。写成待观察项即可，不必伪装成已知结论。

数字上一处小偏差：文档第三节根因表写「5 | 被执行的脚本**源码里**含递归删除」，我按旧版判定复算 08-12 之后的 71 条得 `recursive-api` **7** 次。两者不冲突——`recursive-api` 还包含内联 `-c` 脚本与命令正文两条路径，5 是其中「读磁盘脚本文件」那一支。方向一致，不单列为发现。

## 三、测试是否真的能防住回归（6 条）

### 方法

两种独立手段，因为它们回答的是**两个不同的问题**：

1. **旧版替换法**（任务指定的方法）：把 `guard-old.mjs` 复制成沙箱里的 `scripts/delete-discipline-guard.mjs`，用同一份测试文件跑。回答的是「这条断言**测不测得到本次改动**」。沙箱在 `/tmp/dgreview/oldsandbox`，工作树未被触碰。
2. **受控变异**（补充）：对新版逐个注入 9 处定向变异，每次跑全套 38 项。回答的是「这条保护**有没有回归防线**」。变异体在 `/tmp/dgreview/mutants/`，脚本 `/tmp/dgreview/mutate.py`。

第二种是必要的补充：一条负控断言在新旧两版下**本来就应该**同为拦截（那正是它作为负控的意义），所以「旧版也通过」不等于「没用」。真正的判据是把它保护的那段代码弄坏之后，它会不会变红。

### T-01 `K: 变量必须位于路径开头` 是空跑用例，且**测不到它标题所说的那条保护** — major

- primary_location：`tests/delete-discipline-guard.test.mjs:361-363`
- related_locations：`scripts/delete-discipline-guard.mjs:327-334`（`tempAtStart`）

旧版替换法（`cwd=/home/xp/.claude`）：

```
# tests 38 / # pass 28 / # fail 10
not ok 28 K: 同一条命令里用字面量赋的变量参与解析
ok    29 K: 变量必须位于路径开头，否则包含关系不成立      ← 旧版也通过
not ok 30..38 （L M N O Q R S P P 全部失败）
```

**38 项里只有第 29 项在旧版护栏下照样通过。** 它的全部内容是一条断言：

```js
assertBlocked('W=/tmp/scratch-k; rm -rf "/srv/$W"', { cwd: SESSION_CWD });
```

更严重的是受控变异的结果。这条用例的标题指向 `expandToken` 里的 `tempAtStart` 保护：

```js
if (tempBase !== null) return tempAtStart ? { kind: 'temp', base: tempBase } : { kind: 'unknown' };
```

把它整条删掉（变异体 `M3_tempAtStart_removed`）：

```
# tests 38 / # pass 38 / # fail 0        ← 全套仍然全绿
```

而这个删除**开的是真洞**（`/tmp/dgreview/holes.mjs`）：

```
W=$(mktemp -d); rm -rf "/srv/$W"                  未变异=BLOCK  变异后=ALLOW
W=$(mktemp -d); rm -rf "/home/xp/.claude/$W"      未变异=BLOCK  变异后=ALLOW
```

原因很直接：`tempAtStart` 只在变量是 **temp 种**（`$(mktemp -d)` 的产物）时才起作用；而用例里的 `W=/tmp/scratch-k` 是 **literal 种**，走的是另一条分支，`tempAtStart` 那行代码根本执行不到有意义的路径。用例名与它实际执行的代码对不上。

**这条比普通的空跑更值得单列**：一条命名为某项保护、放在该保护旁边、并被 README 的「Every clause above has a paired allow/block test」背书的用例，实际上对该保护零覆盖——读者据此会认为它有防线。

**修法（建议）**：把用例改成 `assertBlocked('W=$(mktemp -d); rm -rf "/srv/$W"')`，并配一条 `assertAllowed('W=$(mktemp -d); rm -rf "$W/sub"')` 作为成对样例。改完之后它对旧版必然失败（旧版根本不解析 `$(mktemp -d)`），空跑与零覆盖同时消掉。

### T-02 N/A4 的安全论证「按 token 判定，不按字符串包含」没有测试 — major

- primary_location：`scripts/delete-discipline-guard.mjs:383`
- related_locations：`docs/2026-08-31-delete-guard-model-friction.md:108`（A4 的安全性论证）

文档 A4 明确写着：「判据是 argv 里真实出现 `--cached` 标志（**按 token 判定，不按字符串包含**）」。把它改成字符串包含（变异体 `M6_git_cached_by_string_contains`）：

```
# tests 38 / # pass 38 / # fail 0        ← 全套仍然全绿
git rm -r /srv/cached-artifacts            未变异=BLOCK  变异后=ALLOW
git rm -r --cached=no /srv/build-output    未变异=BLOCK  变异后=ALLOW
```

N 组有一条看起来在测这件事的负控：

```js
// 普通 rm 不因为命令里出现 --cached 字样就放行
assertBlocked(`rm -rf ${VICTIM} --cached`, { cwd: SESSION_CWD });
```

但它测的是**另一个机制**——`gitRmShape` 要求 `rm` 之前出现过 `git`，这条命令没有 `git`，所以无论 `--cached` 怎么判都会被拦。token 精确性本身没有任何用例覆盖。

**修法（建议）**：加 `assertBlocked('git rm -r /srv/cached-artifacts')`（路径里含 `cached` 子串）与 `assertBlocked('git rm -r --cached=no /srv/build-output')`。

### T-03 「K–S 每组都是一个放行样例 + 一个只差一个字的拦截样例」对 K2 组不成立 — minor

- primary_location：`tests/delete-discipline-guard.test.mjs:342`（成对纪律的声称）、`:361-363`（K2）
- related_locations：`docs/2026-08-31-delete-guard-model-friction.md:140`、`my/guards/README.md:88`（「Every clause above has a paired allow/block test」）

逐组核实配对（`/tmp/dgreview/assertmatrix.mjs`，38 条断言）：

| 组 | 放行样例 | 拦截样例 | 成对 |
|---|---|---|---|
| K1 | 3 | 3 | ✓ |
| **K2** | **0** | **1** | **✗** |
| L | 3 | 2 | ✓ |
| M | 1 | 2 | ✓ |
| N | 3 | 3 | ✓ |
| O | 2 | 3 | ✓ |
| Q | 1 | 1 | ✓ |
| R | 2 | 3 | ✓ |
| S | 2 | 3 | ✓ |

只有 K2 是孤立的拦截样例。把 K1+K2 当成同一「K 组」看，配对形式上成立——但那样 K2 就退化为 K1 的重复负控，而由 T-01 它连负控作用也没有。**其余八组的成对声称核实为真。**

### T-04 38 条断言里 19 条在旧版下也通过；但这不等于它们没用，真正的判据是变异 — minor（信息性）

任务问的是「有没有哪条拦截样例即使把改动全部回退也照样通过」。逐条答案（`/tmp/dgreview/assertmatrix.mjs` 完整矩阵）：**有，19/38**，全部是拦截样例（`want=BLOCK` 但旧版也拦，或 `want=ALLOW` 且旧版也放）。

但把这 19 条都判成缺陷是错的。它们绝大多数是负控：`W=/srv/build-output; rm -rf "$W"` 在两版下都该被拦，这正说明放行是精确的。所以我又跑了 9 个受控变异来测它们的真实防线：

| 变异 | 结果 | 抓到它的用例 |
|---|---|---|
| M1 去掉 `cd` 的目录存在性检查 | CAUGHT | `M: 命令内的字面量 cd…` |
| M2 glob 判据改成与 mktemp 相同 | CAUGHT | `H: the temp allowance stops exactly at the boundary`、`O:…` |
| **M3 去掉 `tempAtStart`** | **SURVIVED** | —（见 T-01） |
| M4 去掉替换体扫描的引号语义 | CAUGHT | `S:…` |
| M5 去掉长选项跳过 | CAUGHT | `Q: 长选项不再被当成删除目标` |
| **M6 `--cached` 改成字符串包含** | **SURVIVED** | —（见 T-02） |
| M7 去掉「值必须完全是字面量」前提 | SURVIVED | —（**但我试的 4 种形态下行为未变，未能证明它是洞，按等价变异记，不计为缺陷**） |
| M8 `\`+换行 不再断词 | CAUGHT | `R: 反斜杠续行…` |
| M9 不扫描替换体 | CAUGHT | `S:…` |

**结论：9 个变异里 7 个被抓、2 个确证为无覆盖的洞、1 个未证。这套测试的整体分辨力是好的**，问题集中在 T-01 与 T-02 两处。

M7 的记法说明：我用 `W=$X`、`W=$HOME/build`、`` W=`echo /srv/build-output` ``、`W=/tmp/a$Y` 四种形态试过，去掉那行检查后判定全部未变（都仍被拦，因为 `UNRESOLVABLE` 在下游又拦了一道）。所以我**不能**断言 A1 的安全前提无覆盖，只能说我没找到反例。按 `state-decisiveness`：这条是「未证实，不足以据以行动」。

### T-05 测试对运行目录敏感：从 `/tmp` 下任一目录运行会有两项转红 — minor

- primary_location：`tests/delete-discipline-guard.test.mjs:31-42`（`assertBlocked` / `assertAllowed` 的 `extra` 可省略 `cwd`）
- related_locations：`scripts/delete-discipline-guard.mjs:341`（`cwd || process.cwd()`）

我第一次跑旧版沙箱时（沙箱目录 `/tmp/dgreview/oldsandbox`，测试进程 cwd 就在那里）拿到：

```
not ok 1 - blocks recursive and forceful rm operations
  expected BLOCK for: command rm -r ./cache
not ok 2 - blocks bulk deletion pipelines and find-delete
  expected BLOCK for: find ./cache -type f -delete
```

换到 `cwd=/home/xp/.claude` 下跑同一份文件同一个护栏，两项恢复绿。原因：这些用例不传 `cwd`，护栏于是取 `process.cwd()`；进程 cwd 落在 `/tmp` 之下时，`./cache` 解析成 `/tmp/…/cache`，正好落进放行面，于是**该拦的没拦**。

后果是双向的：既可能在临时目录里跑测试时无端转红，也意味着这两条用例的判定依赖运行环境而不是被测逻辑。既有缺陷，非本轮引入（旧测试同样如此），但 K–S 组新加的用例全部显式传了 `SESSION_CWD`，说明作者已经意识到这个坑，只是没回头修既有的那几条。

**修法（建议）**：给 `run()` 一个默认 `cwd`（比如 `'/home/xp'`），或者给这几条补上显式 `cwd`。

### T-06 替换体递归深度上限 2 无用例、无反例，且注释里的理由是断言 — minor

- primary_location：`scripts/delete-discipline-guard.mjs:502`（`if (depth >= 2) return []`）、`:499`（「深度限制到 2 层，够覆盖现实写法」）

S 组测到深度 2（`x=$(echo $(rm -rf ${VICTIM}))`，旧版放行、新版拦截，有分辨力）。深度 3 无人测：

```
a=$(echo $(echo $(rm -rf /srv/build-output)))     旧 ALLOW / 新 ALLOW
```

按护栏自己的定位（头注释第 3 行：「不是安全边界」），一个需要刻意三层嵌套才能钻的洞不算严重问题。列为 minor 的理由只有一条：**注释里「够覆盖现实写法」是个没有证据的断言**，而这一轮的方法论恰恰是「从语料里拿证据，不靠推演」。语料里替换嵌套的最大深度是多少，`firings.jsonl` 是可以查的；查一次，把数字写进注释，这个断言就变成事实。

## 搜索面说明

**读过**：`scripts/delete-discipline-guard.mjs` 全文（853 行）、`tests/delete-discipline-guard.test.mjs` 全文（476 行）、`docs/2026-08-31-delete-guard-model-friction.md` 全文、`README.md` 的本轮 diff、`jobs/840f1e40/tmp/{extract.mjs,bench.mjs,guard-old.mjs}`、`firings.jsonl` 的全部 98 条（命令与时间戳全读，`after` 字段抽读约 25 条）。

**跑过**（脚本都在 `/tmp/dgreview/`）：

- `replay.mjs`：95 条语料命令 × 新旧两版，四格判定表。
- `still.mjs` / `routes.mjs`：仍被拦的 42 条，出路条数、信息长度、文本差异度。
- `probe.mjs` / `probe2.mjs` + `cases1-4.json`：22 个按形态构造的边界样例。
- `counts.mjs` / `afteracts.mjs` / `firstcontact.mjs` / `late.mjs` / `jobtmp.mjs` / `class35.mjs`：文档各断言的复算。
- `assertmatrix.mjs`：K–S 组 38 条断言的新旧分辨力矩阵。
- `mutate.py` + `holes.mjs`：9 个受控变异体 × 全套测试，加洞的存在性验证。
- `bench.mjs`：开销复跑三次。
- 沙箱：`/tmp/dgreview/{oldsandbox,newsandbox,mutsandbox,mutants/*}`，全部在 `/tmp` 下，**工作树未被修改**。

**没看的面**（明确排除）：

- `bash-guard-dispatcher.mjs`、`find-root-guard.mjs`、`git-discipline-guard.mjs` 及它们的测试——本轮未改，只在核 D-06 的 145 项计数时统计了用例数。
- 护栏在真实 Claude Code 钩子链里的端到端行为（我只调用了 `evaluateDeleteDiscipline` 与直接 `node <script>`，没有走 `run-js.sh` → dispatcher 这条完整路径）。
- **改造后的信息对模型行为的实际影响。** 这需要新的语料，而语料只能在改造生效之后累积。本报告第一节回答的是「站在被拦模型的位置，这段话读起来够不够用」，**不是**「绕道率会不会下降」。后者目前无人能答，包括分析文档——它第六节的三条验证也都不覆盖这个问题。这是本轮**最大的未验证面**，建议在文档里写明。

**没做的检查**：

- 我没有核实分析文档「4412 个会话文件」这个数（语料是从 `~/.claude/projects` 全量抽的，今天再跑 `rg -l` 得 60 个命中文件，而文档记 57——差额来自今天讨论这件事的新会话本身，无法回溯到抽取时刻的真值）。
- 我没有核实 35 条转放行的逐条合法性判断（见 D-10）。

## 发现汇总

| ID | 严重度 | 一句话 |
|---|---|---|
| F-01 | major | `cd` 不可解析时，信息给出模型从未写过、磁盘上也不存在的绝对路径 |
| F-02 | major | 变量形态断言「不是路径本身有问题」，对 job tmp 类目标是假的；照做第一条出路仍被拦 |
| F-03 | major | `rm -rf /tmp/*` 的判定依据与同一条信息末尾自相矛盾，出路 1 不可执行 |
| F-04 | major | 已走纪律者的唯一有效信息从 ~7% 处后退到 51%–87% 处 |
| F-05 | minor | 同一 glob 目标被两个桶各描述一遍，措辞互相打架 |
| F-06 | minor | `outside` / `nearMiss` 不推出路，57% 的仍被拦案例只看到最贵那条（含主观建议） |
| F-07 | major | 引号内**提及** `xargs rm` / `find … -delete` 被当成执行（既有缺陷，本轮同类修复未覆盖） |
| F-08 | minor | 全部信息拼成一行，四段结构无换行分隔 |
| F-09 | nit | 首次接触时「本次未通过的前置条件」是三条冗余噪声，且排在出路之后 |
| D-01 | major | 「可解析出被拦命令 98」口径错（实为 95）；98 与 71 混用两套口径 |
| D-02 | major | 「82% 的目标语义上就落在临时面内，护栏本就打算放行」被证否（实测 45%）；README 还把 82% 套到 98 上 |
| D-03 | minor | 第二节表格合计 94 ≠ 98；「23/98」与表内 20 口径不同未说明 |
| D-04 | minor | 「63/98 是首次接触」三种口径都复现不出（最接近 65/98） |
| D-05 | — | 回放四格表 35/42/18/0 逐格复现，**未发现问题**；需补两条口径说明 |
| D-06 | — | 「134 → 145 项（新增 11）」成立，**未发现问题**（145 = `tests/*.test.mjs` 全部 6 个文件） |
| D-07 | minor | 「19.9 → 21.0 µs」是单次未重复测量，抖动大于差值；结论成立、精度虚高 |
| D-08 | major | D 节「一律……没有保护到任何东西」被证否（14 条里 2 条走完了纪律流程）；而它是上交用户裁决的唯一依据 |
| D-09 | minor | 援引 `dont-manufacture-user-authority` 论证「推翻 J 需用户裁决」属误用；上交动作本身正确 |
| D-10 | minor | 35 条转放行的分桶 17/12/5/1 无法机械复核，应标明是人工判断 |
| D-11 | major | README 在本次改动里删掉两段无关内容，全库不再存在；其中一段正是本轮重新发现的论点（需作者确认归属） |
| D-12 | minor | 「源码扫描维持拦截」的理由基本站得住，但漏掉「只扫内联脚本」这个选项，且「收紧会让误拦面更大」是无量的断言 |
| T-01 | major | `K: 变量必须位于路径开头` 既是唯一的空跑用例，又对它标题所指的保护零覆盖（变异后 38/38 全绿而洞是真的） |
| T-02 | major | A4「按 token 判定不按字符串包含」的安全论证无测试；变异后全绿而 `git rm -r /srv/cached-artifacts` 转放行 |
| T-03 | minor | 「每组成对」对 K2 组不成立（0 放行样例）；其余八组核实为真 |
| T-04 | minor | 38 条断言里 19 条旧版也通过——多数是合理的负控；9 个变异 7 抓 2 存活 1 未证 |
| T-05 | minor | 测试对运行目录敏感：从 `/tmp` 下运行时两项既有用例转红 |
| T-06 | minor | 替换体递归深度上限 2 无用例、无反例，注释里的理由是无证据的断言 |

计：共 27 条 —— major 11、minor 13、nit 1，另有 2 条正面结论（D-05、D-06）。blocker 0。

## 给调用方的处置建议（取舍由你定，我不代做）

按我判断的优先级（理由：先修会让模型读到**错话**的，再修让模型**读不到关键话**的，最后修记录性问题）：

1. **F-01 / F-02 / F-03** —— 三处信息给出的判定依据是错的或自相矛盾的。这是本轮改造的核心交付面，错在这里比错在别处更贵。
2. **T-01 / T-02** —— 两处保护零覆盖，其中一处还挂着一个名字对得上、内容对不上的用例。
3. **F-04** —— 排序对已走纪律者的反向代价，改动量很小（挪一行）。
4. **D-08 / D-02 / D-01** —— 三条会误导后续决策的数字与断言，尤其 D-08 是请用户裁决的依据。
5. **D-11** —— 需要你确认归属，我判不了。
6. 其余按方便处理。

有两条我明确**不建议**你按我的话直接改，而应自己裁：

- **F-06**（在放行面之外也给「换个地方写」的便宜出路）：这等于让护栏引导模型绕开自己，是产品判断不是缺陷修复。
- **D-12 的第 1 点**（只扫内联脚本、不读磁盘脚本文件）：这会改变放行面，属于需要你或用户裁决的策略变更，不是我可以认定的。
