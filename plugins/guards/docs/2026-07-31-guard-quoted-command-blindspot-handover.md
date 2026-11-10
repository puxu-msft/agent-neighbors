# 交接：git 护栏的两处缺陷（引号内命令完全不可见 / 文档声称拦截但实际放行）

> 日期：2026-07-31 · 报告者：另一会话的协调者（在 `/home/xp/src/zipfs` 做 harness 工作时顺带发现）
> 被测对象：`~/.claude/my/git-preference/`，`scripts/bash-guard-dispatcher.mjs` → `scripts/git-discipline-guard.mjs` + `scripts/git-argv.mjs`
> 状态：**未修**。报告者只做了只读探测，**没有改动本插件的任何文件**，也没有提交。

## 怎么复现（离线，零副作用）

护栏是 `PreToolUse` hook，可以直接喂 payload、不必真的执行命令：

```bash
cd ~/.claude/my/git-preference
probe() {
  python3 -c "
import json,sys
print(json.dumps({'tool_name':'Bash','tool_input':{'command':sys.argv[1]}}))" "$1" \
  | bash scripts/run-js.sh scripts/bash-guard-dispatcher.mjs >/dev/null 2>/dev/null
  [ $? -eq 2 ] && echo "BLOCK  | $1" || echo "allow  | $1"
}
```

退出码 2 = 拦截，0 = 放行。下面每条结论都可以用这个函数当场重放。

---

## 缺陷 1（严重）· 引号内的 git 命令对护栏完全不可见

### 现象

```
BLOCK  | git checkout .
allow  | bash -c "git checkout ."
allow  | bash -c 'git reset --hard'
allow  | sh -c "git clean -fdx"
allow  | eval "git add -A"
allow  | ssh host "git reset --hard"
```

**同一条破坏性命令，裸写被拦，套一层引号就完全放行。**

### 这不是「命令前缀没覆盖到」

对照组证明前缀处理是好的：

```
BLOCK  | timeout 60 git reset --hard
BLOCK  | nice git clean -fd
BLOCK  | (cd /tmp && git clean -fdx)
BLOCK  | while true; do git reset --hard; done
BLOCK  | bash <<EOF
git reset --hard
EOF
```

heredoc 也拦得住（正文没有被引号包裹）。所以失效点**精确地**落在引号上。

### 根因（读代码得出，未改代码验证）

`scripts/git-argv.mjs` 文件头的输入契约写着：

> 传入的命令字符串**应已经过上游两层规范化**——引号剥离(quoteScrubbed)与 git 全局选项前缀剥离

`segments()` 的注释也说：

> 引号已被上游 scrub 成空串，故这里直接按分隔符切是安全的(不会切进引号内)

**引号内容被 scrub 成空串**这一步，对「引号内是普通字符串」的场景是正确的（它正是提交消息里含 `&&`/`|`/`;` 不会误伤的原因——这一点实测确认有效：`git commit -m "fix: handle a && b" -- foo.py` 正确放行）。但当引号内**本身是一条要执行的命令**时，这一步把要检查的对象整个抹掉了。

### 为什么值得修，尽管威胁模型是「合作但会犯错的 agent，非对手」

我同意这不是「对手绕过护栏」的问题。但它对**合作方**同样有害，理由是：

1. `bash -c "…"` / `sh -c "…"` 是 agent 出于完全无辜的理由会写的形态（复合命令、引用方便、换 shell 语义）。
2. `ssh host "git reset --hard"` 是真实的运维动作，且远端可能同样是共享工作树。
3. **最关键的一条**：护栏在相差一个字符的两种写法上，一个给满覆盖、一个给零覆盖，而调用方**没有任何办法知道自己落在哪一侧**。这比「统一不覆盖」更危险——它会让人以为已经被保护了。

### 修法方向（供参考，未验证）

- 最小：在 scrub 之前，识别 `bash -c` / `sh -c` / `eval` 这类**已知会把参数当命令执行**的形态，把其引号内容取出来递归送进同一套规则。范围可控，且不必解通用 shell 语法。
- 或者：在 scrub 时不要直接置空，而是保留一个标记，让规则层至少能对「引号内出现了 `git` 后跟子命令」发出**提醒**（不必硬拦），把「零覆盖」变成「有信号」。
- **不建议**：试图完整解析 shell。护栏文档自己写了「非目标：不解 shell 别名、变量展开、复杂 shell 语法」，这条定位是对的，不要因为这个缺陷推翻它。

---

## 缺陷 2（轻）· SKILL.md 声称会拦，实际放行

`skills/coordinating-a-shared-git-worktree/SKILL.md:47` 的替代表里有这一行：

| 不要这样 | 改成这样 |
|---|---|
| `git commit -- <paths> -F msg`（`-F`/`-m` 放在 `--` **之后**） | 把 `-F`/`-m` 放 `--` **之前**：`git commit -F msg -- <paths>` |

实测：

```
allow  | git commit -- f -m "x"
```

### 为什么这条要处理

该表**其余各行都真的被拦**，实测确认：

```
BLOCK  | git add -A
BLOCK  | git commit -am "x"
BLOCK  | git commit --no-verify -m "x" -- f
BLOCK  | git commit -n -m "x" -- f
BLOCK  | git reset --hard
BLOCK  | git clean -fd
BLOCK  | git checkout .
BLOCK  | git restore --staged .
BLOCK  | git checkout -- :/
BLOCK  | git stash
BLOCK  | git stash drop
BLOCK  | git stash clear
BLOCK  | git branch -D topic
BLOCK  | git branch -f main HEAD~3
BLOCK  | git update-ref refs/heads/main HEAD~1
BLOCK  | git worktree remove /tmp/wt
```

一张 16 行全部生效、只有 1 行不生效的表，读者**没有依据区分哪些是 hook 强制、哪些是纪律建议**。这与本项目自己在 `reference.md` 里的做法不一致——那里对 `git rm -r <dir>` 明确标注了「**Not hook-blocked — discipline**」，标注得很好。

### 两种修法都可接受

- 补上规则（`-m`/`-F` 出现在 `afterDashDash` 里即拦）；或
- 在该行加「discipline，非 hook 强制」的标注，与 `reference.md` 的既有做法对齐。

选哪个是维护者的判断，**不选才是问题**。

---

## 明确**不是**缺陷的（报告者查证后排除，避免浪费你的时间）

| 观察 | 为什么不是缺陷 |
|---|---|
| `git rm -rf .` 放行 | `reference.md` 明确写了 `git rm` 系列「**Not hook-blocked — discipline**」，是刻意的范围外，且给了理由（判据是可恢复性，clean tracked 文件可从历史恢复） |
| `git push --force origin main` 放行 | `SKILL.md:36` 把 push / 动 main 归入「stop and confirm」的纪律层，不是 hook 层。护栏定位是本地共享工作树 |
| `git merge` / `git rebase` / `git cherry-pick` 放行 | `SKILL.md:75` 把「stalled merge 会 wedge 整树」写成纪律要求（「在自己的 worktree 里做有风险的 merge」），未声称 hook 拦截 |
| `git checkout --`（裸，无 pathspec）放行 | git 本身对空 pathspec 是空操作，无破坏性 |
| `git restore --staged .` 拦截 | 技术上只动索引、可恢复，但共享工作树里会清掉同伴的暂存，拦得住说得通。**若认为这是误拦，需要维护者裁决**，报告者不下结论 |

### 报告者自己犯过的一个错，一并交代

我最初以为 `reference.md` 里的 `git rm` 被误替换成了 `n`（看到 `` `n -r <dir>` `` 这种文本）。**那是我自己的探针 bug**——我写了 `rg -rn "git rm"`，而 `-r` 是 ripgrep 的**替换**标志，它把匹配项替换成了 `n`。文件本身完好（`rg -c "git rm"` = 5）。

记在这里是为了让你不必再去核这一条。

---

## 交付边界

- 报告者**只做了只读探测**：读 `SKILL.md` / `reference.md` / `git-argv.mjs` / `bash-guard-dispatcher.mjs` / `hooks.json`，以及上面那些 payload 探针。
- **没有修改本插件的任何文件，没有 `git add`，没有提交。** `~/.claude` 是共享工作树，改动应由维护者自己做。
- 缺陷 1 的根因是**读代码得出的**，未通过改代码验证。若要确认，最直接的做法是在 scrub 前后各打一次日志，看 `bash -c "git checkout ."` 到达规则层时剩下什么。
- 上面每条 `BLOCK`/`allow` 都是**实跑输出**，不是推断。复现函数在本文开头。
