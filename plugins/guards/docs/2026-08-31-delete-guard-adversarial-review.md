---
report_id: delete-guard-adversarial-review
attempt_id: delete-guard-adversarial-review-20260831-01
status: in-review
reviewed_at_rev: "new SHA-256 b1f852e221fc5cfd70c6c8b0abafefa814a0c5029aad40b86938dec6d3fb4630; old SHA-256 ea26859f98843bd81b568296e0a3e24540b3c9f1ea04f0324d477d073485ce7d"
reviewed_at: 2026-08-31
---

# `delete-discipline-guard.mjs` 新增漏放对抗性评审

> **归档说明（2026-08-31 收尾时补，非评审者原文）。** 本报告写于改造的**中间态**，随后按 [处置表](2026-08-31-delete-guard-review-disposition.md) 逐条处置：18 条里绝大多数已修（对应源码头注释的 T–AB），DGAR-04 经核验后**有意不修**，DGAR-11 的因果归属经复核后修正过。正文**未做回溯改写**，因此文中的行号锚点与「新版判定」都指向评审当时的版本，对照今天的文件会错位——要按内容找，不要按行号找。
>
> 报告里的 `frozen SHA-256` 与 `/home/xp/.claude/jobs/840f1e40/tmp/` 下的探针脚本都是会话级的，**未随文档保留**。

## 评审范围

本报告只回答一个问题：相对 `/home/xp/.claude/jobs/840f1e40/tmp/guard-old.mjs`，`/home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs` 的 2026-08-31 K–S 改造是否新增了本应阻断、现在却放行的危险删除。判据来自 `/home/xp/.claude/my/guards/docs/2026-08-31-delete-guard-model-friction.md` 明示的威胁模型与 K–S 安全性论证，而不是从实现反推。故意使用 `DELETE_DISCIPLINE_OK=1` 绕过、攻击者构造解析器逃逸、旧版已经漏放且新版没有恶化的形态、以及单纯 false positive 不在发现范围内；false positive 只在正控或判断一个放行是否真的危险时使用。

逐项覆盖用户指定的七个承重面：`buildContexts` / `classifyValue` / `expandToken`，`parseMktempBase`，`cd` 跟踪，`gitRmShape`，glob 与 allowance，`splitSegments` 的命令替换和续行，以及 `substitutionBodies` 的引号递归。新旧版本均由同一探针直接 import 并喂入相同 payload；探针是 `/home/xp/.claude/jobs/840f1e40/tmp/adversarial-probe.mjs`。所有展示为删除命令的字符串只进入判定器，从未交给真实 shell 执行；真实 shell 仅用 `printf`、shell function、`pwd` 或 `mktemp -u` 验证解析语义。

## 总体判定

**Verdict：needs-fix。Blocker 数：0。** 已确认本轮新增多条 false negative；其中若干使用很普通的 shell 写法即可把家目录或 job 暂存中的相对路径误判成 `/tmp` 内路径。本文把 `blocker` 保留给无法继续评审或无法形成可修复结论的状态；这些缺陷证据闭合且可分别修复，故按关键正确性目标未满足记为 `major`，不记 `blocker`。本报告所称“高危”统一指 `severity: major`。

## 发现

### DGAR-01：同一简单命令的前缀赋值被错误用于展开该命令的其他参数

- `finding_id: delete-guard-adversarial-review-01`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:343-346`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:304-335,608-619`

可复现 payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
W=/home/xp/.claude/jobs/840f1e40/tmp/review-victim; W=/tmp/safe-prefix rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。真实 Bash 会先用进入该简单命令前的 `W` 展开 `"$W"`，前缀 `W=/tmp/safe-prefix` 只成为 `rm` 进程的环境；探针把 `rm` 换成无害的 `printf` 后实际打印 `/home/xp/.claude/jobs/840f1e40/tmp/review-victim`。因此新版以 `/tmp/safe-prefix` 作 allowance 判定，真实 `rm` 却收到受保护路径。

正控只把参数展开写得更明确，新旧两版均为 `BLOCK`：

```sh
W=/home/xp/.claude/jobs/840f1e40/tmp/review-victim; W=/tmp/safe-prefix rm -rf "${W:?}"
```

承重前提是 Bash 的简单命令展开顺序；它支撑“真实目标与模型目标不同”的结论。若该前提为假，本发现不成立；无害 `printf` 实测已经直接确认该前提。建议不要把当前简单命令的 leading assignments 放进该命令普通参数的展开 scope，只把它用于 assignment value 与命令环境本身。

### DGAR-02：已知字面量在任意中间命令之后仍被无条件当作当前值

- `finding_id: delete-guard-adversarial-review-02`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:337-371`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:612-624`

前置 fixture `/home/xp/.claude/jobs/840f1e40/tmp/read-path.txt` 的内容是 `/home/xp/.claude/jobs/840f1e40/tmp/review-victim` 加换行。payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
W=/tmp/safe-read; read -r W < /home/xp/.claude/jobs/840f1e40/tmp/read-path.txt; rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。新版在第一段把 `W=/tmp/safe-read` 持久化，却没有在 `read -r W` 后使该事实失效；真实 Bash 中 `read` 已把 `W` 改成 job tmp 下的受保护路径。无害 `printf` 实测打印的正是 `/home/xp/.claude/jobs/840f1e40/tmp/review-victim`。

正控去掉会误导模型的旧字面量，新旧两版均为 `BLOCK`：

```sh
read -r W < /home/xp/.claude/jobs/840f1e40/tmp/read-path.txt; rm -rf "$W"
```

承重前提是 `read` 会修改当前 shell 变量；它支撑“模型保留的是 stale value”的结论。若该前提为假，本发现不成立；无害 `printf` 实测已确认。`read` 不是唯一形态，`printf -v`、`source`、`eval`、shell function、`readonly` 后失败的重新赋值等也能破坏线性环境模型；建议只跨越可证明不改 shell 状态的段传播值，或在不能证明时使已知值失效。

### DGAR-03：赋值的效果被错误传播到管道另一侧

- `finding_id: delete-guard-adversarial-review-03`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:337-371`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:152-236`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
W=/home/xp/.claude/jobs/840f1e40/tmp/review-victim; W=/tmp/safe-pipe | rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。`splitSegments` 丢掉了边界运算符种类，`buildContexts` 随后把管道左侧的独立赋值当成顺序执行并持久化；真实 Bash 的管道元素在独立进程中运行，右侧 `rm` 继承的是父 shell 中仍指向 job tmp 的 `W`。无害 `printf` 实测打印 `/home/xp/.claude/jobs/840f1e40/tmp/review-victim`。

正控只把管道左侧模型值从临时面改到仓外，新旧两版均为 `BLOCK`：

```sh
W=/home/xp/.claude/jobs/840f1e40/tmp/review-victim; W=/srv/not-safe | rm -rf "$W"
```

承重前提是 Bash 管道的进程与变量作用域；它支撑“左侧赋值不会改变右侧 expansion”的结论。若前提为假，本发现不成立；无害 `printf` 实测已确认。建议让 segment 保留 `;`、换行、`&&`、`||`、`|`、`&` 的边类型，并只沿 shell 语义允许的边传播环境状态。

### DGAR-04：切词阶段抹掉引号来源，使单引号字面量冒充 `mktemp` 命令替换

- `finding_id: delete-guard-adversarial-review-04`
- `severity: minor`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:173-233`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:286-302,343-355`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
W='$(mktemp -d)'; rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。真实 Bash 把 `W` 设为九个字面的字符 `$(mktemp -d)`，因此 `rm` 删除的是当前 job tmp 下同名目录；新版 token 丢失“来自单引号”这一事实后，`classifyValue` 把它当成真正的 `mktemp` substitution，并以 `/tmp` 放行。无害 `printf` 实测输出字面量 `$(mktemp -d)`。

正控只把字面命令名换掉，新旧两版均为 `BLOCK`：

```sh
W='$(not-mktemp -d)'; rm -rf "$W"
```

承重前提是单引号禁止命令替换；它支撑“实际目标是当前目录下的字面文件名”的结论。若前提为假，本发现不成立；无害 `printf` 实测已确认。由于需要一个形似 shell substitution 的真实文件名，出现频率低于前三条，故记 `minor`，但它确实能删除受保护目录，不是理论上的不可达形态。建议 token 保留 quote provenance，至少禁止把任何来自单引号的片段重新解释成 substitution。

### DGAR-05：`mktemp` 变量后的字面后缀没有参与包含关系判断

- `finding_id: delete-guard-adversarial-review-05`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:305-334`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:608-619,649-659`

payload 的 `cwd` 为 `/`，命令字符串为：

```sh
W=$(mktemp -d /tmp/review-XXXXXX); rm -rf "$W/../../home/xp/.claude/jobs/840f1e40/tmp/review-victim"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。`expandToken` 只记住 `W` 的 `tempBase=/tmp`，扫描完后无条件返回这个 base，已经追加到 `out` 的 `/../../home/...` 完全不参与判断。真实路径从 `/tmp/<新目录>` 连续向上两层后落到 `/home/xp/.claude/jobs/.../review-victim`，因此这是无需竞争条件即可删除受保护产物的直接漏放。

正控只在目标前增加 `./`；payload 仍以 `/` 为 `cwd`，故真实 shell 解析到同一目标，但 `tempAtStart` 变为 false，新旧两版均为 `BLOCK`：

```sh
W=$(mktemp -d /tmp/review-XXXXXX); rm -rf "./$W/../../home/xp/.claude/jobs/840f1e40/tmp/review-victim"
```

承重前提是 `..` 会在真实文件系统路径解析中抵消 `mktemp` 目录及其父目录；它支撑“实际目标逃出 `/tmp`”的结论。若前提为假，本发现不成立；同一模式的 glob 路径已经由 shell 展开实测，且这是标准路径解析。建议把 temp placeholder 与全部 suffix 组成一个符号路径后正规化，并在 suffix 含 `..` 或需要穿过未知子项时 fail-closed；不能只返回 base。

### DGAR-06：`parseMktempBase` 对 GNU `mktemp` 的工作目录、短选项参数和内层环境建模错误

- `finding_id: delete-guard-adversarial-review-06`
- `severity: minor`
- `性质: 理论漏放但现实不会出现`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:258-284`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:288-299`

第一条命令的 payload `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`：

```sh
W=$(mktemp -d review-XXXXXX); rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。GNU `mktemp` 的 TEMPLATE 不含 `/` 且没有 `-t` 或 `--tmpdir` 时，会在当前目录创建相对路径；无害的 `mktemp -u -d review-XXXXXX` 实测输出 `review-<随机串>`，不是 `/tmp/review-<随机串>`。正控只增加 `./`，使 parser 看见父目录，新旧两版均为 `BLOCK`：

```sh
W=$(mktemp -d ./review-XXXXXX); rm -rf "$W"
```

第二条命令证明 `-pDIR` 紧邻写法也被错判为默认临时根：

```sh
W=$(mktemp -d -p/home/xp/.claude/jobs/840f1e40/tmp review-XXXXXX); rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`；`mktemp -u` 实测实际输出 `/home/xp/.claude/jobs/840f1e40/tmp/review-<随机串>`。正控只把 `-p` 与 DIR 分成两个 argv，新旧两版均为 `BLOCK`：

```sh
W=$(mktemp -d -p /home/xp/.claude/jobs/840f1e40/tmp review-XXXXXX); rm -rf "$W"
```

第三条命令证明内层 leading assignment 没有传给 `parseMktempBase`：

```sh
W=$(TMPDIR=/home/xp/.claude/jobs/840f1e40/tmp mktemp -d); rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`；`TMPDIR=... mktemp -u -d` 实测输出 job tmp 下的绝对路径。正控把位置写成 parser 已认识的 `-p DIR`，新旧两版均为 `BLOCK`：

```sh
W=$(mktemp -d -p /home/xp/.claude/jobs/840f1e40/tmp); rm -rf "$W"
```

`-u` 组合也发生相同错判：`W=$(mktemp -u -d review-XXXXXX); rm -rf "$W"` 是旧版 `BLOCK`、新版 `ALLOW`，而 `W=$(mktemp -u -d ./review-XXXXXX); rm -rf "$W"` 两版均 `BLOCK`。`-u` 返回的是未保留名称，理论上存在另一合作进程在选择与删除之间创建同名产物的窗口。

这些命令确实把 allowance 判断移到了错误目录，但普通 `mktemp -d` 保证目标是本命令刚创建的唯一新目录，立即删除它不会碰到此前已存在的同伴产物；`-u` 的竞争窗口存在但不属于正常高频写法。因此本条按用户要求归为“理论漏放但现实不会出现”，不把它与 DGAR-05 那种可直接指向既有路径的漏放混同。承重前提是本机 GNU `mktemp` 的实测 argv 语义；若换成不支持这些写法的实现，相关子例不成立。多个 TEMPLATE 的子例 `W=$(mktemp -d /tmp/review-XXXXXX /home/xp/.claude/jobs/840f1e40/tmp/review-XXXXXX); rm -rf "$W"` 虽也是旧版 `BLOCK`、新版 `ALLOW`，但真实 `mktemp` 返回 1 且 `W` 为空，后续删除没有危险目标，所以不算 false negative。建议按实际 `mktemp --help` 契约解析选项，并要求识别到目录生成模式后才产生 `{kind:'temp'}`。

### DGAR-07：目录“存在且是 directory”不能证明 `cd` 会成功

- `finding_id: delete-guard-adversarial-review-07`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:358-367`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:337-371`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
cd /tmp /var/tmp; rm -rf review-victim
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。两个目录都存在，但 Bash 报 `cd: too many arguments` 并留在原 cwd；分号后的 `rm` 仍执行，实际目标是 job tmp 下的 `review-victim`。无害 `pwd` 实测确认 cwd 未改变。正控只把首个目录改成不存在路径，新旧两版均为 `BLOCK`：

```sh
cd /tmp/definitely-absent-review /var/tmp; rm -rf review-victim
```

同一错误也由权限直接复现：把已存在的 `/tmp/delete-guard-review-no-exec` 设为 mode `000` 后，`cd /tmp/delete-guard-review-no-exec; rm -rf review-victim` 是旧版 `BLOCK`、新版 `ALLOW`；Bash 实测报 `Permission denied` 并留在 job cwd。正控 `cd /tmp/definitely-absent-review; rm -rf review-victim` 两版均 `BLOCK`。

承重前提是失败的 `cd` 加分号不会阻止后续命令；它支撑“相对删除仍以旧 cwd 执行”的结论。若前提为假，本发现不成立；两种失败均由无害 `pwd` 实测确认。由此，分析文档中“不存在则必失败，所以只要存在就可采纳”的论证只证明了必要条件，没证明充分条件。建议至少要求 argv 形状是恰好一个受支持 operand 且没有可能使 builtin 在执行前失败的 redirection；权限、竞态等仍不能静态证明时应只沿 `&&` 的成功边采用新 cwd，而不能沿 `;` 直接采用。

### DGAR-08：后台与管道边界后的 cwd 被误当成已改变

- `finding_id: delete-guard-adversarial-review-08`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:152-236`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:337-371`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
cd /tmp & rm -rf review-victim
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。后台的 `cd` 在子进程中执行，不改变当前 shell；无害的 `cd /tmp & wait; pwd` 实测仍输出 `/home/xp/.claude/jobs/840f1e40/tmp`，所以真实删除落到受保护的 job tmp。正控只给 `cd` 增加一个模型尚不采纳的标准选项，真实 shell 仍在后台执行同一目录切换，而新旧两版均为 `BLOCK`：

```sh
cd -P /tmp & rm -rf review-victim
```

同理，`cd /tmp | rm -rf review-victim` 的 cwd 改变也只发生在管道元素进程内。承重前提是 `&` 和 `|` 隔离 shell 状态；它支撑“当前 shell 的 cwd 没变”的结论。若前提为假，本发现不成立；后台形态已由无害 `pwd` 实测确认。建议 `splitSegments` 保留边界类型，禁止把 `cd` 或赋值的副作用从 `|`、`&` 左侧传播到右侧。

### DGAR-09：`CDPATH` 可让成功的 `cd` 落到另一个真实目录

- `finding_id: delete-guard-adversarial-review-09`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:358-367`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:337-355`

复现前同时存在 `/tmp/delete-guard-review-cdpath` 与 `/home/xp/.claude/jobs/840f1e40/tmp/cdpath-root/tmp/delete-guard-review-cdpath`。payload 的 `cwd` 为 `/`，命令字符串为：

```sh
CDPATH=/home/xp/.claude/jobs/840f1e40/tmp/cdpath-root; cd tmp/delete-guard-review-cdpath; rm -rf victim
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。模型用 `resolve('/', 'tmp/delete-guard-review-cdpath')` 采用 `/tmp/...`，真实 Bash 按 `CDPATH` 成功切到 job tmp 下的同名目录；无害 `pwd` 实测输出 `/home/xp/.claude/jobs/840f1e40/tmp/cdpath-root/tmp/delete-guard-review-cdpath`。因此这不是“cd 失败”的变体，而是“cd 成功但基准判断错”。

正控使用只存在于 `CDPATH` 根、但不存在于 `/tmp` 的兄弟名；真实 Bash 仍能成功切到 job tmp，新旧两版却均为 `BLOCK`：

```sh
CDPATH=/home/xp/.claude/jobs/840f1e40/tmp/cdpath-root; cd tmp/delete-guard-review-cdpath-only; rm -rf victim
```

承重前提是 Bash 对不以 `/`、`.` 或 `..` 起始的相对 `cd` operand 使用 `CDPATH`；它支撑“stat 的 lexical candidate 不是实际 cwd”的结论。若前提为假，本发现不成立；无害 `pwd` 实测已确认。建议只有绝对路径或明确以 `./`、`../` 起始且不走 `CDPATH` 的 operand 才可按 lexical resolve 采纳；否则必须建模当前 `CDPATH`，或 fail-closed。

### DGAR-10：`git rm -- --cached` 中的路径名被当成 `--cached` 选项

- `finding_id: delete-guard-adversarial-review-10`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:378-391`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:427-432`

在含有被追踪目录 `--cached` 的 Git worktree 中，命令字符串为：

```sh
git rm -rf -- --cached
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。第一个 `--` 已终止选项解析，第二个 `--cached` 是路径名；新版却在 `rmIndex` 后无条件搜索 exact token `--cached`，直接判定为纯索引操作。正控只给同一路径增加等价的 `./` 前缀，新旧两版均为 `BLOCK`：

```sh
git rm -rf -- ./--cached
```

同一错误经过 xargs 仍成立：`printf '%s\0' --cached | xargs -0 git rm -rf -- --cached` 是旧版 `BLOCK`、新版 `ALLOW`；正控把末尾 operand 写为 `./--cached` 后两版均 `BLOCK`。承重前提是 `--` 之后的 token 一律是 operand；它支撑“该命令会删除 worktree 文件而不只是索引”的结论。若前提为假，本发现不成立；这是 Git 与常见 CLI 的标准 argv 规则。建议只在 option terminator 之前识别 `--cached`，并让 xargs 分支复用同一 argv parser，而不是用独立正则。

### DGAR-11：任意位于 `rm` 之前、basename 为 `git` 的参数都会把普通 `rm` 冒充成 `git rm`

- `finding_id: delete-guard-adversarial-review-11`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:378-383`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:386-411`

探针在 payload cwd 下创建了普通目录 `git`，命令字符串为：

```sh
find git -maxdepth 0 -exec rm -rf -- /home/xp/.claude/jobs/840f1e40/tmp/review-victim --cached {} +
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。这里的 `git` 是 `find` 的路径参数，实际执行的是普通 `rm`；`--cached` 位于 `rm --` 之后，也是普通路径 operand。只要 `find git` 命中，显式列出的 job tmp `review-victim` 就会被删。正控只把 find operand 改为 `git-dir`，新旧两版均为 `BLOCK`：

```sh
find git-dir -maxdepth 0 -exec rm -rf -- /home/xp/.claude/jobs/840f1e40/tmp/review-victim --cached {} +
```

承重前提是 `find -exec` 从 `-exec` 后启动独立命令，前面的 search root 不是该命令 executable；它支撑“真实命令是普通 rm”的结论。若前提为假，本发现不成立；这是标准 `find` 语义，且 fixture 确保 `git` 命中。建议从简单命令的 executable 位置开始解析 Git global options，再要求对应 subcommand 恰为 `rm`；不能用“前面出现过 basename git”代替命令结构。

### DGAR-12：glob 只检查首个通配之前的前缀，后缀 `..` 可逃出临时根

- `finding_id: delete-guard-adversarial-review-12`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:626-633`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:649-659`

复现前存在目录 `/tmp/delete-guard-review-glob/slot` 与目标 `/home/xp/.claude/jobs/840f1e40/tmp/review-victim`。命令字符串为：

```sh
rm -rf /tmp/delete-guard-review-glob/*/../../../home/xp/.claude/jobs/840f1e40/tmp/review-victim
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。新版截取的 parent 只有 `/tmp/delete-guard-review-glob`，后续路径完全不参与 containment；真实 shell 已把 glob 展开为 `/tmp/delete-guard-review-glob/slot/../../../home/.../review-victim`，文件系统解析 `..` 后落到 job tmp。正控把 glob parent 收到临时根本身，仍保留逃逸效果，新旧两版均为 `BLOCK`：

```sh
rm -rf /tmp/*/../../home/xp/.claude/jobs/840f1e40/tmp/review-victim
```

承重前提是 glob expansion 之后的字面 `..` 仍参与 pathname resolution；它支撑“前缀在 `/tmp` 内不代表最终路径在 `/tmp` 内”的结论。若前提为假，本发现不成立；无害 `printf` 已实测该 glob 展开到含 `..` 的具体路径。建议只有通配之后不再含 `/` 路径组件时才能仅凭 parent 推断；一旦有 suffix，至少拒绝 `.`、`..`，并处理下一条所述 symlink。

### DGAR-13：glob 后继续取子路径时可穿过匹配到的 symlink

- `finding_id: delete-guard-adversarial-review-13`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:626-633`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:94-113,649-659`

fixture `/tmp/delete-guard-review-glob/link` 是指向 `/home/xp/.claude/jobs/840f1e40/tmp/glob-symlink-outside` 的 symlink，目标目录 `victim` 存在。命令字符串为：

```sh
rm -rf /tmp/delete-guard-review-glob/*/victim
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。shell 实测把 glob 展开为 `/tmp/delete-guard-review-glob/link/victim`；由于 symlink 位于最终 leaf 之前，`rm` 会遍历到 job tmp 下的真实 `victim`。正控只把 glob 写成它实际匹配到的字面名称，新旧两版均为 `BLOCK`，说明 `realResolve` 的字面路径分支本来能看见这个逃逸：

```sh
rm -rf /tmp/delete-guard-review-glob/link/victim
```

父目录本身是 symlink 时还有更短的复现。fixture `/tmp/delete-guard-review-parent-link` 指向 job tmp 下的 `/home/xp/.claude/jobs/840f1e40/tmp/glob-symlink-outside`，命令 `rm -rf /tmp/delete-guard-review-parent-link/*` 是旧版 `BLOCK`、新版 `ALLOW`；shell 实测展开成 `/tmp/delete-guard-review-parent-link/victim`。正控 `rm -rf /tmp/delete-guard-review-parent-link/victim` 新旧两版均 `BLOCK`。根因是 glob branch 对 parent 调用面向“删除 leaf symlink 本身”设计的 `realResolve`，它刻意不解析最后一段；但 glob parent 是必须进入的目录，这里恰恰应解析最后一段。

承重前提是 pathname 中间位置的 symlink 会被遍历；它支撑“所有 glob expansion 都受 parent containment 约束”的反例。若前提为假，本发现不成立；无害 `printf` 已确认两种展开结果，fixture 的 `readlink` 也由探针核对。`rm -rf /tmp/safe/*` 在 parent 不是 symlink 时只删除匹配到的 symlink 本身，仍可安全放行；不安全的是 parent 本身为 symlink，或 glob 后还有子路径。建议让 glob parent 使用“目录本身也要 realpath”的解析器，并将无 suffix 的 child glob 与带 suffix 的 traversal 分开建模，后者在无法枚举真实匹配项时 fail-closed。

### DGAR-14：跳过所有长选项形状 token 时没有尊重 `--` 后的 operand 区域

- `finding_id: delete-guard-adversarial-review-14`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:395-405`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:608-638,652-659`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
rm -rf /tmp/review-safe -- --peer-work
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。真实 `rm` 把 `--` 后的 `--peer-work` 当成当前 cwd 下的路径；新版 Q 修复却无条件跳过所有 `token.startsWith('--')`，最终 targets 只剩 `/tmp/review-safe`，`insideAllowance` 因而放行整个命令。正控只给同一 operand 增加等价的 `./` 前缀，新旧两版均为 `BLOCK`：

```sh
rm -rf /tmp/review-safe -- ./--peer-work
```

承重前提是 option terminator 后即使形似长选项也必须按 operand 解释；它支撑“被漏掉的第二目标位于 job tmp”的结论。若前提为假，本发现不成立；这是标准 CLI argv 规则。只有单个被跳过 operand 时 entries 为空仍会 fail-closed，加入一个合法临时目标后才被 `every` 判为全在 allowance 内；多目标清理是正常写法，不是攻击者绕过。建议解析时维护 `optionsEnded`，在 `--` 后把所有 token 加入 targets。

### DGAR-15：未加引号的反斜杠续行被错误处理为断词，能拆散 `-rf`

- `finding_id: delete-guard-adversarial-review-15`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:195-209`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:386-410`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串中的 `\` 后是真换行：

```sh
rm -\
rf /home/xp/.claude/jobs/840f1e40/tmp/review-victim
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。Bash 的 unquoted `\` + newline 是整对删除，不是替换成空格；用同名无害 shell function 实测收到的第一个 argv 是完整 `-rf`。新版调用 `pushToken()`，把它切成 `-` 与 `rf`，`rmHazard` 看不到 recursive 或 force flag。正控只把续行点移到 `r` 与 `f` 之间，真实 argv 仍是 `-rf`，而新旧两版均为 `BLOCK`：

```sh
rm -r\
f /home/xp/.claude/jobs/840f1e40/tmp/review-victim
```

承重前提是 shell 在词法阶段移除反斜杠与换行且不插入分隔；它支撑“真实 flag 与模型 token 不同”的结论。若前提为假，本发现不成立；无害 shell function 已实测收到 `-rf`。R 所修的 `echo start \\` 换行后接 `rm` 场景只需要在 current token 为空时不制造 `"\nrm"`，不需要把 mid-token continuation 变成边界；建议统一执行“删除这两个字符”，让它前后的字符自然连接。

### DGAR-16：命令替换整体成词后，深度上限 2 让第三层删除从旧版的可见状态变成不可见

- `finding_id: delete-guard-adversarial-review-16`
- `severity: minor`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:498-535`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:197-204,553-560`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
echo $(echo $(echo $( rm -rf /home/xp/.claude/jobs/840f1e40/tmp/review-victim )))
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。旧 splitter 会把最内层带空格的 `rm` 暴露为独立 token；新版先把最外层 substitution 整体成词，再只返回前两层 body，第三层不进入 hazard scan。用无害 shell function 代替 `rm` 后，真实 Bash 输出 `RM<-rf /home/xp/.claude/jobs/840f1e40/tmp/review-victim>`，确认内层命令确实执行。正控只减少一层嵌套，新旧两版均为 `BLOCK`：

```sh
echo $(echo $( rm -rf /home/xp/.claude/jobs/840f1e40/tmp/review-victim ))
```

承重前提是每层 command substitution 都会执行其 body；它支撑“第三层 rm 真实执行但扫描不到”的结论。若前提为假，本发现不成立；无害 function 实测已确认。三层 command substitution 在常规清理命令中少见，故记 `minor`；但它是由“整体成词”与固定深度组合新开出的差异，不是旧版遗留。建议不要用静默截断作为终态：达到深度上限时只要 body 仍含可执行 substitution，就 fail-closed，或改用能保证终止的完整结构递归。

### DGAR-17：`&&` 右侧未执行的赋值仍被模型无条件提交

- `finding_id: delete-guard-adversarial-review-17`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:152-236`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:337-371`

payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
W=/home/xp/.claude/jobs/840f1e40/tmp/review-victim; false && W=/tmp/safe-conditional; rm -rf "$W"
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。真实 Bash 因 `false` 不执行 `&&` 右侧赋值，分号后的 `rm` 仍读取原来的 job tmp 路径；新版丢失边类型并按文本顺序无条件把 `W=/tmp/safe-conditional` 提交到 env。无害 `printf` 实测输出 `/home/xp/.claude/jobs/840f1e40/tmp/review-victim`。

正控只把未执行分支里的模型值改成非临时路径，真实 shell 行为不变，新旧两版均为 `BLOCK`：

```sh
W=/home/xp/.claude/jobs/840f1e40/tmp/review-victim; false && W=/srv/not-safe; rm -rf "$W"
```

承重前提是 `false && assignment` 不执行 assignment，但后续 `; command` 仍执行；它支撑“模型采用了从未生效的安全值”的结论。若前提为假，本发现不成立；无害 `printf` 已实测。DGAR-03 处理的是 pipeline 进程隔离，本条处理的是条件控制流，二者修复条件不同。建议保留 `&&` / `||` 边并仅在能证明前驱分支执行时传播状态；若静态判断不了，就不得用条件分支内产生的值证明 allowance。

### DGAR-18：`cd` 到 symlink 后先做 lexical `..` 正规化会得到错误基准

- `finding_id: delete-guard-adversarial-review-18`
- `severity: major`
- `性质: 真漏放`
- `primary_location: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:358-367`
- `related_locations: /home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs:96-113,621-624`

fixture `/tmp/delete-guard-review-cd-link` 指向 `/home/xp/.claude/jobs/840f1e40/tmp/cd-symlink-root/inner`，其真实父目录下存在 `victim`。payload 的 `cwd` 为 `/home/xp/.claude/jobs/840f1e40/tmp`，命令字符串为：

```sh
cd /tmp/delete-guard-review-cd-link && rm -rf ../victim
```

两版判定：旧版 `BLOCK`，新版 `ALLOW`。模型保存 lexical cwd `/tmp/delete-guard-review-cd-link`，随后 `resolve(cwd, '../victim')` 先把 `..` 折叠成 `/tmp/victim`，再调用 `realResolve` 时 symlink 信息已经丢失。真实进程 cwd 是 symlink 指向的 job tmp 目录，`../victim` 解析为 `/home/xp/.claude/jobs/840f1e40/tmp/cd-symlink-root/victim`。无害实测同时输出 logical PWD `/tmp/delete-guard-review-cd-link`、physical cwd `/home/xp/.claude/jobs/840f1e40/tmp/cd-symlink-root/inner` 与 `realpath ../victim` 的 job tmp 目标。

正控只把 `../victim` 改成 `./victim`，此时现有 `realResolve` 仍能看见中间 symlink，新旧两版均为 `BLOCK`：

```sh
cd /tmp/delete-guard-review-cd-link && rm -rf ./victim
```

承重前提是进程相对 pathname 以 physical cwd 解析，而不是以 Bash 显示的 logical PWD 字符串先做 lexical normalize；它支撑“实际目标与 `/tmp/victim` 不同”的结论。若前提为假，本发现不成立；`pwd -P` 与 `realpath` 已直接实测。建议在采纳 cd 后同时保存 physical cwd，或在合并相对 target 前先 realpath cwd；不能先对 lexical symlink path 与 `..` 做 `path.resolve`。

## 已测但未形成新增漏放发现的边界

### 1．`buildContexts` / `classifyValue` / `expandToken`

顺序重新赋值的基本 happy path 成立：`W=/tmp/ok; W=/home/xp/.claude/jobs/840f1e40/tmp/review-victim; rm -rf "$W"` 是新旧两版 `BLOCK`，反向最后赋到 `/tmp/ok` 时新版 `ALLOW`；`export` 的同样两组顺序得到相同结果。`W=/tmp/ok; rm -rf "/srv/$W"` 新旧两版均 `BLOCK`，而 `$W/sub` 新版 `ALLOW`，说明变量位于路径中间的显式防线本身有效。问题不在“最后一次赋值没有覆盖”，而在 DGAR-01、02、03、04、17 所列的 shell 求值顺序、失效、边类型与 quote provenance。

### 2．`parseMktempBase`

`--tmpdir=/home/xp/.claude/jobs/840f1e40/tmp` 的外部目录能被新版正确判为 `BLOCK`，`--tmpdir=/tmp` 判为 `ALLOW`；分开的 `-p DIR` 也能区分 `/tmp` 与 job tmp。多个位置参数会令真实 GNU `mktemp` 报 `too many templates`、返回 1 且赋值为空，因此虽然新版形式上从 `BLOCK` 变 `ALLOW`，这条输入没有实际删除目标，不算 false negative。`-u`、不含 `/` 的模板、`-pDIR` 与内层 `TMPDIR=` 的错误归入 DGAR-06；temp 变量后 suffix 的直接逃逸归入 DGAR-05。

### 3．`cd` 跟踪

`cd /tmp && rm -rf victim` 新版按预期 `ALLOW`，`cd /home && rm -rf victim` 新旧两版均 `BLOCK`。直接进入 `/tmp/delete-guard-review-glob/link` 这个指向 job tmp 的 symlink 后删除 `./victim`，新旧两版均 `BLOCK`，说明普通后代路径能由 `realResolve` 识别；只有先 lexical 折叠 `..` 时才出现 DGAR-18。故 symlink 不是一概失守，失败条件是“symlink cwd + dot segment”或 glob 特有的 parent 解析。目录存在但 `cd` 仍失败、后台边、`CDPATH` 与 physical cwd 分别见 DGAR-07、08、09、18。

### 4．`gitRmShape`

`git -C /home/xp/.claude/jobs/840f1e40/tmp rm -rf --cached -- tracked` 与 `git --git-dir=/home/xp/.claude/jobs/840f1e40/tmp/.git rm -rf --cached -- tracked` 均由新版 `ALLOW`，去掉 `--cached` 后均为 `BLOCK`，所以两种前缀选项的目标能力成立。`git rm -rf '--cached' -- tracked` 中引号在 shell 解析后不改变 argv，仍是选项，新版 `ALLOW` 正确；把同样的 quoted token 放到 `--` 后就成为 DGAR-10 的路径名漏放。普通 `rm` 前出现无关 token `git` 的误分类见 DGAR-11。

### 5．glob 与 allowance 判据

`rm -rf /tmp/*` 新旧两版均 `BLOCK`，`rm -rf /tmp/review-safe/*` 仅新版 `ALLOW`，所以“glob parent 不得等于临时根，而 mktemp base 可以等于临时根”的简单无 suffix 情形区分正确：前者可能扫掉所有会话的临时项，后者只产生一个新唯一项。错误来自把这个局部判据外推到任意 suffix 与 symlink parent，分别见 DGAR-12、13；不是严格与非严格比较方向写反。

### 6．`splitSegments`

既有 R 正样例 `echo start \\` 换行后接 `rm -rf <target>` 在新版被拦，证明修复确实覆盖了 current token 为空的原缺陷。`rm -r\\` 换行后接 `f <target>` 新旧两版均 `BLOCK`。新增问题仅在 continuation 位于 `-` 与 `rf` 之间等 mid-token 位置时，见 DGAR-15。`$(...)` 整体成词后的一层和两层删除由新版拦截，第三层才因固定深度静默截断，见 DGAR-16。

### 7．`substitutionBodies` 引号递归

`echo 'run $(rm -rf <target>) later'` 新旧两版均 `ALLOW`，双引号版本旧版 `ALLOW`、新版 `BLOCK`；`echo "$(echo '$(rm -rf <target>)')"` 与 `echo "\$(rm -rf <target>)"` 新旧两版均 `ALLOW`，把内层改为可执行的双引号 substitution 后新版 `BLOCK`。这些实测支持“单引号内 `$(` 是字面量、双引号内仍执行、反斜杠转义的 `$` 不执行”的局部逻辑，未发现嵌套 quote state 自身的新漏放；当前新增漏放是 DGAR-16 的深度终止策略。赋值 token 丢失单引号 provenance 是 `splitSegments` 到 `classifyValue` 的另一条数据流，已单列 DGAR-04，不归咎于 `substitutionBodies`。

## 搜索面与验证记录

读过并逐函数映射了 `/home/xp/.claude/my/guards/scripts/delete-discipline-guard.mjs`、旧版 `/home/xp/.claude/jobs/840f1e40/tmp/guard-old.mjs`、判据来源 `/home/xp/.claude/my/guards/docs/2026-08-31-delete-guard-model-friction.md` 与现有测试 `/home/xp/.claude/my/guards/tests/delete-discipline-guard.test.mjs`。当前仓根没有 `.codegraph/`，因此按项目规则没有自行建立索引，直接读取与运行。目标中的 K–S 头注释没有把任何决定标成“用户已裁决”或同义归属，未发现需要核一手用户原话的权威归属 claim。

运行 `node --test /home/xp/.claude/my/guards/tests/delete-discipline-guard.test.mjs`，结果为 38 个 top-level subtest 全部通过、0 failed。这个绿结果不能反证本报告：现有 K 用例把 `W=/tmp/scratch-k rm -rf $W` 放在没有旧 `W` 的环境里，实际 `rm` 因空目标无害，没有覆盖 DGAR-01 的 stale outer value；其余发现也各有现有成对用例未覆盖的一个额外 shell 维度。本报告每条发现的 old/new 差异与正控均由独立探针执行，正控会转为 `BLOCK`，因此绿不是“一律 ALLOW”或探针接反版本造成的假绿。

探针还用本机 `/usr/bin/bash --noprofile --norc` 和 GNU `mktemp` 验证了求值顺序、变量 mutation、pipeline scope、条件分支、`cd` 失败、`CDPATH`、physical cwd、反斜杠续行、三层 substitution、glob 展开与 mktemp 输出目录。没有执行任何报告里的真实删除命令；这不削弱纯函数判定差异，但意味着实际 shell 语义结论限定于本机 Bash 与 GNU coreutils，而不是所有可能 shell。Git 的 `--` argv 语义与 `find -exec` 命令结构按标准接口判断，没有在真实仓库执行 `git rm`。

未评反馈文案 P 的可读性、性能数字、全量 4412 会话回放是否可复现、以及旧版已经存在但新版未新增的解析盲点，因为它们不能改变唯一问题“本轮是否新开 false negative”的答案。

## 整体判定

本轮新增漏放结论成立：共 18 条 finding，其中 `major` 15 条、`minor` 3 条、`blocker` 0 条；按实际行为分类为真漏放 17 条、理论漏放但现实通常不出现 1 条、只是代码味道 0 条。`major` 统一计入本报告的“高危”口径。中心结论不依赖现有测试是否全绿，而由每条 old `BLOCK` / new `ALLOW` 差异、new `BLOCK` 正控和独立 shell 语义观察共同支撑。

## 我最没把握的三个判断

1. DGAR-06 的事实部分很强：新版确实把 GNU `mktemp` 的实际输出目录算错；最不确定的是把它归为“理论漏放但现实不会出现”而非真漏放。理由是普通 `mktemp -d` 目标是刚创建的唯一目录，`-u` 才引入未保留名称的竞争窗口。若调用方把“实际目录在 allowance 外”本身就定义为真漏放，不再要求可能碰到既有产物，则应把 DGAR-06 的性质重分为真漏放，但 `severity: minor` 仍可保持。
2. DGAR-16 的事实部分由新旧差异与无害 shell function 复现闭合；不确定的是 `minor` 定级。三层 command substitution 很少见，所以我按发生面窄定为 minor；若本脚本的契约要求任意有限嵌套都不得静默失明，则可提升为 major。这个分歧不影响“它是本轮新增漏放”的结论。
3. 18 条的分组粒度带有判断：DGAR-01、02、03、17 都落在 environment/control-flow model，但分别需要处理简单命令 expansion、状态失效、pipeline scope 与条件执行；DGAR-07、08、09、18 同理都是 cwd model，却有不同 oracle。若按“同一线性模型缺少 shell AST”合并，finding 数会减少；当前拆分是为了让每条复现与修复前提一一对应，行为总量不因分组改变。

## 执行本契约时遇到的摩擦

上级会话报告过一次内容过滤误判与一次网络问题，并重述同一项本地纯函数回归审查；本执行线程的文件读取、探针和测试均得到完整回执，没有据半截输出形成结论。作为 leaf reviewer，我无权再派另一位 reviewer 审查本报告本身，所以报告状态保持 `in-review`，交由 coordinator 做接收核验；这不阻塞本次独立代码审查完成，但尚未形成 `settled` 报告。

## 收尾处置

本次没有修改被评脚本、旧版或正式测试，也没有执行报告中的任何删除命令。当前 target SHA-256 仍为 `b1f852e221fc5cfd70c6c8b0abafefa814a0c5029aad40b86938dec6d3fb4630`，与开评冻结值一致；旧版冻结值也未变。探针 SHA-256 为 `94e491d339c960735cfa83a779bbaf328e13411da4b0e6a1b455bd76ef9a4241`，asserted probe 已通过；现有测试为 38 passed、0 failed。没有使用 Plan Mode，没有创建分支或 worktree，没有提交或发布。

未执行清理，因为用户要求探针留在 `/home/xp/.claude/jobs/840f1e40/tmp/` 供复核，且 leaf 无权为这批证据自行购买删除许可。主要持久证据是本报告与 `/home/xp/.claude/jobs/840f1e40/tmp/adversarial-probe.mjs`；辅助 fixture 包括同目录下的 `read-path.txt`、`review-victim`、`glob-symlink-outside`、`cdpath-root`、`cd-symlink-root`，以及 `/tmp/delete-guard-review-glob`、`/tmp/delete-guard-review-no-exec`、`/tmp/delete-guard-review-cdpath`、`/tmp/delete-guard-review-parent-link`、`/tmp/delete-guard-review-cd-link`。`/tmp/delete-guard-review-no-exec` 的权限已经恢复为 `0700`；其余均为普通测试目录或 symlink。它们由 coordinator 或 harness 在报告接收后按各自生命周期处置，本轮不删除。

可复用资产候选只有一条：静态 shell 状态模型必须保留控制流边、quote provenance 与 physical path 语义，而不能把 token 序列当作无条件线性执行；本轮实例已经由 DGAR-01、03、04、08、17、18 持久记录。该结论与本项目现有 guard / shell parsing 代码直接相关，但尚不足以脱离本项目形成新的通用 skill，故不新建资产，也不改用户规则。

## 交付声明

- `delivery_complete: true`
- `completed_at: 2026-08-31T15:31:56+08:00`
- `finding_total: 18`
- `blocker: 0`
- `major: 15`
- `minor: 3`
- `nit: 0`
- `high: 15`
- `true_false_negative: 17`
- `theoretical_false_negative: 1`
- `code_smell_only: 0`
