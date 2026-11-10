# guards

拦截 Claude Code `PreToolUse(Bash)` 钩子，防止过宽的文件系统搜索、破坏性 Git 操作、递归或批量删除可能擦除未经审查的产物或其他会话的工作。

最早是 `neighbors` 仓库的 `scripts/hooks/git-discipline-guard.mjs`，后提升为用户级插件 `git-preference`，再拆分为 `guards` 和 `my-skills` 两个插件。前者拦截危险命令，后者包含安全替代方案。两者互补，通常同时启用。

如果安装本插件但不安装 `my-skills`，则替代方案的引用会悬空，模型往往会直接寻求逃生通道（escape hatch）——直接使用 `GIT_DISCIPLINE_OK=1` 或 `DELETE_DISCIPLINE_OK=1` 绕过拦截。

## 拦截哪些命令

dispatcher 只读一次 `PreToolUse` 载荷，随后在同一进程里依次调用 Git、文件系统搜索与删除三个评估器。它汇总全部拦截诊断，一次性返回 `exit 2`；三个评估器都放行时静默返回 `exit 0`。

| 被拦形态 | 为什么 | 改用什么 |
|---|---|---|
| `find / ...` | 遍历整个文件系统，搜索缓慢且噪声大，会扫过无关挂载点与系统路径 | 收窄搜索根；查文件名优先用 Rust 工具 `fd`，查内容用 `rg` |
| 递归或批量删除：`rm -r/-rf`、`git rm`（不带 `--cached`）、`find -delete`、`xargs rm`、`shutil.rmtree`、Node/Bun 的 `fs.rm(...recursive:true)` | 在目录内容尚未按「是否值得保全」分类之前，就永久删掉整个目录或一批由输入决定的对象 | 先枚举目标、把有价值的产物迁出；有意的删除需要 `DELETE_DISCIPLINE_OK=1`、一份 JSON 保全清单和一个理由。目标严格落在临时根（`/tmp`、`/var/tmp`、`os.tmpdir()`、`CLAUDE_CODE_TMPDIR`；解析后落在 `$HOME` 内的一律不认）之内时无需任何流程——路径经由同一条命令内的变量、`cd`、`$(mktemp -d)`，或父目录在临时根内的通配传来时同样放行。`git rm --cached` 只改写索引，直接放行 |
| `git add -A` / `git add .` / `git add --all` | 把每个会话正在进行的改动都暂存进你的提交 | `git add -- <你的文件>` |
| `git add -u`（无 pathspec） | 暂存所有被跟踪文件的改动，包括别人的 WIP | `git add -- <你的文件>` |
| `git commit -a` / `-am` / `--all` | 自动暂存所有被跟踪文件 | 先 `git add -- <文件>` 再 `git commit -- <文件>` |
| `git commit --no-verify` / `-n` | 跳过 pre-commit / commit-msg 钩子（含共享的 lint-staged 守卫）——这是在掩盖 lint-staged 的同伴冲突回滚，而不是重试 | 挑同伴空闲的窗口重试 `git add -- <路径> && git commit`；在自己的 worktree 里确实要跳过 → `GIT_DISCIPLINE_OK=1` |
| `git reset --hard` | 摧毁共享工作树里全部未提交的改动（不可恢复） | `git restore -- <文件>`；要整棵树先 `git stash push -u -- <你的文件>` |
| `git clean -f/-d/-x`（非 dry-run） | 永久删除未跟踪文件，包括别人的 WIP | 先 `git clean -n` 预览；或先 `git stash push -u -- <你的文件>`（裸 `git stash -u` 会把同伴的 WIP 一并卷走） |
| `git checkout .` / `git checkout -- .` | 丢弃整棵树未提交的改动 | `git checkout -- <你的文件>` |
| `git restore .` / `git restore :/` | 丢弃整棵树未提交的改动 | `git restore -- <你的文件>` |
| `git switch <branch>` / `git checkout <branch>` 或 `<commit>` | 把整棵共享工作树换成别的内容——即使同伴对未分叉的文件有脏改动它也会成功，并把那些改动一并带到另一个分支上 | 分支工作放进自己的 `git worktree`；在 HEAD 处 `git checkout -b` / `switch -c`（内容不变）放行；带起点的形式（`-b feat origin/main`）会移动内容，仍然拦 |
| `git prune` / `git gc --prune=now` / `git reflog expire --all` / `reflog delete` | 仓库级的对象与 reflog 回收——`reflog expire --all` 会丢掉同伴用来找回游离提交的 reflog 记录，`prune`／`gc` 则直接收割已经不可达的对象 | 协作期间不要手工跑仓库 GC；普通的 `git gc` / `git reflog show` 放行 |
| `git branch -D` / `--delete --force`、`git branch -f <name> <start-point>`、`git update-ref`、`git stash drop`/`clear`、`git worktree remove` | 摧毁或游离化共享的 ref、stash 或同伴的 worktree——强制删除会让只存在于该分支的提交变成游离，强制**移动**会把 ref 重置到任意提交，`refs/stash` 是所有 worktree 共享的，`worktree remove` 会连目录带其中的 WIP 一起删掉 | 安全的同类放行（`git branch -d`/`-m`、在 HEAD 处的 `git branch -f <name>`、`git stash push -- <文件>`/`pop`/`list`、`git worktree add`/`list`/`prune`）；真要做 → 用自己的 worktree 或 `GIT_DISCIPLINE_OK=1` |
| 裸 `git stash` / `git stash push [-u]` / `git stash save`（无 pathspec） | 把每个同伴被跟踪的（带 `-u` 时连未跟踪的）WIP 一并从磁盘收进一个 stash——同伴瞬间失去同步（他们的编辑器缓冲区与 `git status` 都显示干净）；虽然 `pop` 能恢复，但文件确实是从同伴脚下被抽走的 | `git stash push [-u] -- <你的文件>`（点名具体文件，不要给目录）；交互式 `-p` → 加 `-- <文件>` 或 `GIT_DISCIPLINE_OK=1` |

**刻意不拦**的（正当到不值得制造误报疲劳，破坏性又足以仍然欠同伴一份小心——见 skill 里的「第三条危险轴」）：`git reset --soft/--mixed`（日常的 tip 编辑）、**在 HEAD 处**创建分支的 `checkout -b` / `switch -c`（带起点如 `-b feat origin/main` 会移动内容，那个**是**拦的）、`git checkout --orphan <name>`（保留工作树——但 `git switch --orphan <name>` **是**拦的：git 2.x 会清空工作树），以及把 `merge`／`rebase`／`cherry-pick` 停在进行中的状态。

## 逃生通道

在有意为之的 Git 操作前加 `GIT_DISCIPLINE_OK=1` 前缀，即可在自己的 worktree 内绕过 Git 护栏：

```bash
GIT_DISCIPLINE_OK=1 git reset --hard origin/main
```

这个前缀**只作用于它所前缀的那一条命令**，与任何 shell 环境赋值完全一样——它不覆盖复合命令行的其余部分。`GIT_DISCIPLINE_OK=1 git reset --hard && git clean -fdx` 只为 reset 绕过护栏，`clean` 仍需自己的前缀。写在前一行的 `export GIT_DISCIPLINE_OK=1` 不授予任何东西，这个 token 作为参数出现（`echo GIT_DISCIPLINE_OK=1`）或出现在一个永远不会执行的分支里，同样不授予任何东西。

2026-08-11 之前，这个 token 是拿整条命令字符串去匹配的，所以它在任何位置出现一次——包括出现在一个不会执行的 `false && …` 分支里——就会静默地为同一次调用中的所有其他命令关掉护栏。反斜杠续行会在分段之前先消掉，否则一条跨行书写的命令会变成两段，前缀就丢掉了它本该覆盖的那条命令。

> **消掉的方式是「删掉这两个字符」，不是「替换成一个空格」（2026-08-31 修正）。** 两者只在 token 内部分岔，而分岔的方向是**漏放**：`git re\<换行>set --hard` 在 bash 里执行的就是 `git reset --hard`（实测 argv 为 `<reset> <--hard>`，连命令名自身被切开都照样解析执行），而替换成空格会得到 `git re set`，命令名变成 `re`，规则于是完全不触发。同一处近似当时在三个评估器里各有一份，现已一并修正，每处都配了成对的拦截／放行用例。

递归或批量删除有一道更严的三件套闸门。造一份保全清单，它的 targets 要覆盖本次命令，把迁出的东西记在 `preserved` 下，并给出理由：

```bash
DELETE_DISCIPLINE_OK=1 \
DELETE_DISCIPLINE_MANIFEST=/path/delete-manifest.json \
DELETE_DISCIPLINE_REASON="verified disposable build output" \
rm -rf /path/build-output
```

```json
{"schema_version":1,"targets":["/path/build-output"],"preserved":["/path/build-output/report.json"]}
```

裸的 `DELETE_DISCIPLINE_OK=1` 永远不能绕过护栏。这三个赋值必须是**删除命令自身的前缀赋值**，位于同一条简单命令内——写在前一行的 `export`，或摆在 `;`、`&&`、管道之前的赋值，作用的是另一条命令，什么也不授予。护栏拦截时，信息会逐条点名未通过的前置条件，包括这一条。

保全清单的规则：

- `targets` 必须是**绝对路径字面量**，每个删除目标一条。通配、变量与相对路径一律拒绝——清单是一份持久产物，而其中的相对路径在每个目录下含义都不同。目标按解析后的形态比对（末尾斜杠与 `.` 段会被归一；父目录链会穿过符号链接解析，最后一段不解析，与 `rm` 实际删除的东西一致）。
- `preserved` 列出迁出了什么。空列表必须显式写 `"nothing_to_preserve": true`——空数组只说明这个字段没填，不说明确实无物可保。
- 当删除目标确实**无法静态枚举**时（管道喂给 `xargs rm`、脚本内部的 `shutil.rmtree`、`rm -rf $VAR`、通配），清单必须带 `"allow_unenumerated_targets": true`。没有万能钥匙：`targets: ["*"]` 曾能解锁任意递归删除，现在什么也不做。
- `DELETE_DISCIPLINE_REASON` 接受任意散文、任意文种，引号按 shell 的规则处理；只要求去掉空白后至少 6 个字符且不含控制字符。它曾**只**接受不含空格的 ASCII slug，那意味着这个字段根本装不下一个理由。

### 临时目录直接放行

目标全部解析到**严格位于**某个临时根之内的删除，无需清单、无需理由、无需任何流程——包括 Claude 自己在 `/tmp/claude-<uid>/…` 下的 job 暂存。那里的内容按定义就是易失的，纪律的成本高于它保护的东西。

这些根是 `/tmp`、`/var/tmp`、`os.tmpdir()`（它读 `TMPDIR`），以及 **`CLAUDE_CODE_TMPDIR`**——Claude Code 自己用来重定位子进程 stdout/stderr 落点的那个变量。所以放行面跟着落点走，而不是假定它就在 `/tmp`。

**解析后落在家目录之内的根一律不认，无论变量怎么写。** `~/.claude/jobs/<session>/tmp` 是一个真实存在、名字就叫 `tmp` 的目录，装的却是快照补丁、ledger 备份与探针产物——恰恰是保全清单存在的理由。**名字不是生命周期的声明。**

这条边界很精确，值得知道，因为放行面正是止于此：

- 根目录本身**不**放行（`rm -rf /tmp` 仍然拦），只有它的真子路径放行；
- 每个目标都必须合格——列表里有一个非临时目标，整条命令就被拦；
- `..` 不合格（`/tmp/../etc` 会解析出去）；
- 指向临时目录之外的符号链接不会把放行面带过去——`rm -rf /tmp/link`（删的是链接本身）放行，`rm -rf /tmp/link/sub`（会到达链接指向的真实位置）不放行；
- 目标无法枚举的删除（脚本里的 `shutil.rmtree`、`xargs rm`）无法证明它落在临时目录内，因此仍然需要清单。

#### 解析器看得见什么（2026-08-31）

2026-08-31 之前，放行面比它所实现的那条策略窄得多：写成 `$W` 的目标、经过一次 `cd` 才到达的目标、由 `mktemp` 产生的目标、含通配的目标，统统解析不出来，于是一条*命令文本里写着暂存面路径*的删除，与一条指向仓库的删除被一视同仁地拦下。对 4412 个会话转录的普查取到 98 次真实拦截；其中能解析出命令、且发生在上一次修订之后的 71 次里，**58 次（82%）在命令文本中提到了临时面**。这个统计量度的是命令**怎么写的**，不是策略打算放行什么——修好解析器实际上只让这 71 次里的 32 次转为放行，因为 `~/.claude/jobs/<id>/tmp` 从一开始就不在放行面内。这次修的是解析器的分辨率，而不是放宽策略——允许的根一条未变：

- **同一条命令内的字面量赋值**按顺序求值，于是 `W=/tmp/x; rm -rf "$W"` 现在与 `rm -rf /tmp/x` 同判。值来自命令之外的变量仍然不可解析；
- **`$(mktemp -d [模板])`** 解析出的不是一个路径，而是一个包含关系断言：结果必然位于模板的父目录之下（没有模板时位于 `TMPDIR` 之下）。模板指向 `$HOME` 的仍然拒绝；
- **字面量 `cd`** 会为后续目标重设基准目录，但仅当该目录在钩子求值时刻真实存在——不存在则 `cd` 必然失败，护栏保留原基准与原判定（fail-closed）；
- **通配**按它的父目录判定，而父目录必须**严格位于**某个根之内。这一条比 `mktemp` 那条刻意更严：`mktemp` 产出的是一个新目录，而通配命中的是全部条目，所以 `rm -rf /tmp/*`——它会扫掉别的会话的暂存——仍然拦；
- **`git rm --cached`** 根本不是文件系统删除，放行；不带它的 `git rm` 确实会从磁盘删除，仍然拦。

命令替换现在整体作为一个词切分，其正文按引号语义递归扫描：`echo $(rm -rf /srv/x)` 拦，而同样的文本放在单引号里在 bash 中是字面量，放行。

以上每一条在 `tests/delete-discipline-guard.test.mjs` 里都有一组成对的放行／拦截用例。

> 2026-08-11 的修订关掉了九个缺陷，它们来自对护栏自身的探针实测；每一条都记在 `scripts/delete-discipline-guard.mjs` 的头注释里，并配有回归用例。最重的一条是万能钥匙式的清单：一个字符的 `"*"` 把逃生通道变成了任意递归删除的万能钥匙，而一份写过一次的清单可以永远复用。
>
> heredoc 正文现已排除在命令形态扫描之外，因为它是喂给命令的数据，不是命令。写一条提交信息、一份文档或一个脚本，只要其中**提到**删除命令，此前就会被当成真的删除拦下。例外是喂给 shell 的正文（`bash`、`sh`、`zsh`、`dash`、`ksh`），那里它确实是代码，仍然扫描；解释器正文（`python3 - <<PY`）仍由源码 API 检测器覆盖，它扫的是原始命令。
>
> **护栏不是唯一的闸门。** Claude Code 的权限层独立做判断，而它只看得到一条裸命令——清单、目标与理由，一个字都到不了做批准决定的那一层。满足本护栏是必要条件，不是充分条件。

> 2026-08-31 的修订出自一个与 2026-08-11 不同的问题：不是「护栏错误地放行了什么」，而是**「被拦之后，模型做了什么」**。回放会话转录里的 98 次真实拦截，最终真正走完纪律流程的只有 23 次；占压倒多数的反应是把固定的暂存路径换成 `mktemp`，然后**把清理整条丢掉**，或者把删除藏进护栏读不到的间接层背后（`npm run docs:test`）。
>
> 两个成因，而第二个比看上去更要紧。解析器看不穿变量、`cd`、`mktemp` 与通配，于是多数拦截落在了策略本就放行的临时面上。而且**每一次拦截产生的文本逐字节相同**——`git rm --cached`、跑一次测试、`$W` 就是 `/tmp/x` 的 `rm -rf $W`、以及 `rm -rf ~/.claude/my/skills`，拿到的是同一段话，而那段话一边声称临时目录内的删除会放行，一边拦下一个写着 `/tmp` 的目标。**一段与读者亲眼所见相矛盾的信息，教会他的是这道闸门不可预测。** 诊断现已按危害形态分开：点名目标、说清它为什么不在放行面内，并**把出路按成本从低到高排序**——保全清单流程排在最后，而此前它是唯一出现的一条。
>
> 这轮工作中另有三处缺陷浮出水面，其中两处是**漏放而非误拦**：除 `--recursive`／`--force` 之外的长选项被推进了目标列表（凭空造出一个保全清单永远覆盖不到的幽灵目标 `<cwd>/--quiet`）；未加引号的反斜杠续行让删除对护栏完全隐形——而那正是本 README 为逃生通道所记载的多行写法，于是照着文档写反而静默解除了闸门；命令替换则从未被扫描过。每一条都配了回归用例，而第三条的修复起初重复了 heredoc 那个错误：它去扫描单引号内的 `$(…)`，而 bash 在那里把它当作字面文本。

> 随后两份独立评审又找出十处，它们呈现的模式本身值得单独写下来：**几乎每一处，都是护栏为 shell 语义建了一个近似模型，而不是语义本身。** `\`+换行不是「等价于一个空格」，而是「删掉这两个字符」——实现成断词之后，它把 `rm -\<换行>rf` 切成了 `-` 与 `rf`，递归标志就此丢失。前缀赋值不影响它自己那条命令的参数展开。模板里不含斜杠的 `mktemp -d tpl-XXXX` 在**当前**目录创建，不是 `TMPDIR`。`cd` 可以在目录就摆在那里的情况下失败（操作数过多、没有执行权限、`CDPATH`）。副作用不跨越 `|` 或 `&`，且在 `&&`／`||` 之后无法被证明发生过。`--` 之后的一切都是操作数。这些规则每一条读起来都像是对的，直到你去跑它；**缺陷在于你脑子里握着的那条规则，这正是读代码找不出它们、而拿真实 bash 做探针能找出来的原因。** 可复用的是这两份评审的方法，不是它们的发现清单。
>
> 其中一份评审在写探针时被护栏自己拦住了——一条命令的 JSON 参数里含有字面文本 `find /tmp/x -name "*.log" -delete`，而命令里没有任何删除。`findDeleteHazard` 与 `xargsRmHazard` 当时仍在拿原始文本做匹配，所以把文本加上引号也挡不住它们被读成命令。这与 heredoc 规则（2026-08-11）和命令替换规则已经点名的是同一类缺陷，只是发生在那两条规则从未触及的两条路径上。

## 适用范围与限制（设计使然）

- **只守护 Claude 的 Bash 工具调用**——你自己在终端里敲的命令永远不受影响。
- 文件系统搜索护栏只拦 `find` 的起始点恰为 `/` 的情形。有范围的根，例如 `/tmp`、`/home`、`.`、`$PWD`，一律放行。
- 删除护栏拦的是临时根之外常见的递归或由输入决定的删除形态。它还会在执行前检查字面量的 Python／JavaScript 脚本路径，堵住 `python cleanup.py` 这条常见的间接路径；动态计算出的脚本路径与任意 shell AST 求值仍在范围之外。
- shell 切词与命令边界处理在需要时使用仍在维护的 `shell-quote` 库。该库已打包进运行时脚本，所以安装后的插件无需 `npm install`；完整的 Bash AST 解析仍刻意不在范围内。
- 这是一道**针对常见错误的纪律护栏，不是安全边界。** 命令在匹配前经过三层归一：引号清洗、全局选项前缀剥离（`git -C <dir>`、`-c k=v`、`--git-dir=`、`--work-tree`、`--exec-path=`、`--attr-source=` 等），以及结构化 argv 解析（短选项簇按各子命令的取值语义展开：`-am` → `-a -m`，`-Av` → `-A -v`，`-fdx` → `-f -d -x`）。所以前缀注入与合并短选项（`git add -Av`）不再能绕过。规则以谓词的形式跑在解析后的模型上（`match`）；旧的正则（`re`）保留为解析失败时的 fail-closed 兜底。仍然可绕过的（既不是「常见」误用，也不是目标）：shell 别名（`gaa`），或藏在变量里的命令。
- 引号内的字符串在匹配前会被清洗，所以提交信息里的 `-a` 或 `.` 不会误触发。
- 设计上的取舍：宁可漏掉冷僻形态，也不误报正当操作（误报会侵蚀信任，把人推向逃生通道）。

## dry-run 精化（仅限 `git add`）

一次过宽的 `git add` 只有在它真的会暂存到别人的工作时才有害。对 `git add` 这一族，护栏在拦截之前会用 `git add --dry-run`（它从不写索引）探测命令的真实效果，并在**它什么也不会暂存时放行**（例如在一棵本就干净的树上执行 `git add -A`）。

这是**fail-closed 且只做精化**的：

- 要求 `PreToolUse` 载荷里有明确的 `cwd`；没有则维持静态拦截。
- 只探测不含 shell 元字符、且 token 全在白名单内（`-A`/`--all`/`-u`/`--update`/`.`/`-n`/`-v`）的裸 `git add …`。任何我们无法可靠度量的情形（`--pathspec-from-file`、`--chmod`、交互式 `-i`/`-p`、非仓库的 `cwd`、探测失败）都退回静态拦截。
- 探测命令由解析后的参数重建，并以 `shell:false` 运行——原始命令字符串从不被执行，所以像 `git add -A && rm -rf x` 这样的串联命令跑不到它的尾巴。

> 注：今天的放行策略仅仅是「什么也不会暂存」，它只放宽了（罕见的）干净树那种情形。真正的收益——当受影响的每条路径都属于**本会话**时放行一次过宽的 add——需要一份按会话划分的**归属清单**，而它尚不存在。dry-run 这套管路是那条策略将来要接进来的接缝。

## 威胁模型，以及刻意排除在外的加固

本护栏的威胁主体是**一个合作但会犯错的 agent（Claude），意外破坏同伴的 WIP**——而不是一个能控制命令字符串或仓库的对手。这条边界是明示的（`GIT_DISCIPLINE_OK=1` 逃生通道让命令作者可以轻易绕过），所以对抗性加固刻意**不在范围内**：

- **恶意 `.git/config` 导致的 RCE（例如 `core.fsmonitor = !payload`）。** 在攻击者控制的仓库里跑 `git add` 可能执行一个被配置的程序。我们**不**中和它（曾用 `-c core.fsmonitor= -c core.hooksPath=/dev/null` 做过原型并已移除）：在合作 agent 的模型下 `cwd` 是用户信任的仓库；而如果它不是，用户**自己那条真实的** `git add`——不只是我们的探测——同样会触发它。单独防住探测什么也换不来。
- **用选项注入去读任意文件（例如 `git add -A --pathspec-from-file=/etc/passwd`）。** 参数白名单会拒绝它，但那是出于**正确性**的理由（探测会去度量一个文件而不是这棵树），而不是作为一项反数据外泄的控制——同一个行为主体直接 `cat` 那个文件就行了。

**如果本护栏将来被部署到命令与 cwd 确实不可信的环境里**，请把探测加固加回来：在 `refineAllowsAdd` 里给 `git add --dry-run` 的调用传 `-c core.fsmonitor= -c core.hooksPath=/dev/null`，并补一个对抗性用例，证明一个敌意的 `core.fsmonitor` 命令不会在探测期间执行。（为了判定的可复现性，它已经用 `GIT_CONFIG_GLOBAL/SYSTEM=/dev/null` 隔离了全局／系统配置。）

## 安装

它以 `guards` 之名注册在 `~/.claude/my/.claude-plugin/marketplace.json` 里。通过 `/plugin`（`my-marketplace` 市场）启用，或把它加进设置里的 `enabledPlugins`。请连同 [`my-skills`](../skills/) 一起启用——护栏负责拦，skill 负责告诉你改用什么。

## 目录结构

```
guards/
├── .claude-plugin/plugin.json          # 插件清单
├── docs/                               # 护栏设计、PoC、缺陷史（见 docs/README.md）
├── exp/shell-parser-poc/               # shell 解析器选型实验
├── hooks/hooks.json                    # 一个 PreToolUse(Bash) → run-js.sh → dispatcher
├── build/package.json                  # 可复现的 shell-quote 打包构建，与插件运行时安装隔离
├── src/find-root-guard.mjs             # 文件系统根护栏的源码
├── scripts/
│   ├── run-js.sh                       # 优先用 bun 跑护栏（更快），否则用 node
│   ├── bash-guard-dispatcher.mjs        # 唯一的 stdin/JSON/判定边界；调用每一个评估器
│   ├── find-root-guard.mjs              # 生成的自包含 bundle
│   ├── git-argv.mjs                     # git 评估器用的结构化 argv 解析
│   ├── delete-discipline-guard.mjs      # 递归／批量删除评估器 + 直测 CLI
│   └── git-discipline-guard.mjs         # git 评估器 + 轻量直测 CLI
└── tests/                              # 覆盖三个评估器与 dispatcher 的 152 个用例
```

这里的钩子是**被动的兜底**——它拦下坏命令。**主动**的那一半在 [`my-skills`](../skills/) 插件里：`coordinating-a-shared-git-worktree`（同一棵树内的并发）、`isolating-from-a-shared-git-worktree`（物理隔离）、`disarming-lint-staged-rollback`（lint-staged 的 stash/revert 沙箱）。一道只拦不告诉你替代方案的护栏，产出的只有绕道，所以这两个插件本就该一起启用。

需要 PATH 上有 `node`（或 `bun`）。钩子通过 `scripts/run-js.sh` 启动一次 `scripts/bash-guard-dispatcher.mjs`；dispatcher 直接 import 全部三个评估器，不再另起运行时。`run-js.sh` 因冷启动更快而优先选 `bun`，在 bun 缺失或跑不起来时回退到 `node`。
