#!/usr/bin/env node
// git-discipline-guard.mjs — Claude Code PreToolUse(Bash) 守卫。
//
// 适用场景：多会话/多 agent 共享同一 git 工作树。该守卫在命令执行前拦截一组常见的、会危及同伴会话未提交工作的 git add/commit/破坏性命令。
//
// 机制：evaluateGitDiscipline(payload) 只计算 verdict，由 bash-guard-dispatcher 统一读取 stdin 并输出/退出；本文件直接执行时仍保留 CLI 入口供专项测试。逃生舱：命令前缀 GIT_DISCIPLINE_OK=1 即放行（用于自有 worktree 内的有意操作），**作用域是它所前缀的那一段**，与 shell 的 `VAR=1 cmd` 一致——不覆盖复合命令行里的其它段。守卫只约束 Claude 的 Bash 工具调用；用户在终端手敲 git 不受影响。
//
// 范围与局限（有意）：这是拦「常见不合规模式」的纪律护栏，不是安全边界。命令在匹配前经三层规范化:引号剥离、全局选项前缀剥离(`git -C <dir>`/`-c k=v`/`--git-dir=`/`--work-tree`/`--exec-path=`/`--attr-source=` 等)、结构化 argv 解析(短旗标簇按子命令取值语义展开,如 `-am`→`-a -m`、`-Av`→`-A -v`、`-fdx`→`-f -d -x`)。故前缀注入与组合短旗标(`git add -Av`)*不再*绕过。规则对结构化模型跑谓词(match),旧正则(re)保留作解析失败时的 fail-closed fallback。仍可绕过的:shell 别名(`gaa`)、把命令藏进变量等——这些非「常见」误用,不在拦截目标内。设计取舍:宁可漏掉刁钻形式,也不误伤合法操作(误伤会侵蚀信任、逼人用逃生舱)。

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { segments, parseGitInvocation, hasLeadingAssignment } from './git-argv.mjs';

// 逃生舱的赋值形态。作用域是「它作为前导环境赋值的那一段」,与 shell 的 `VAR=1 cmd` 一致。
const ESCAPE_ASSIGNMENT = 'GIT_DISCIPLINE_OK=1';

// 规范化剥离 git 的「全局选项前缀」，避免 `git -C <dir> reset --hard` /
// `git -c core.hooksPath=/dev/null commit -am` 这类前缀注入绕过按子命令匹配的规则。
// git 的全局选项严格位于子命令之前，是有限、有文档的集合。把紧跟 `git` 的一段
// 全局选项吞掉，`git <globals> <subcmd> …` → `git <subcmd> …`，子命令与其参数原样保留，
// 于是现有规则照常命中；不改变任何合法命令的放行/拦截判定（只移除定位/配置前缀）。
//
// 两类：① 取值选项（-C dir / -c k=v / --git-dir=… / --work-tree … / --namespace /
// --config-env / --exec-path= / --attr-source=）——值用 `[^\s&|;<>()]+`（含 scrub 后的 ""）
// 且限定段内（排除 &|;）；② 布尔选项（-p/--paginate/--no-pager/--bare/--no-replace-objects/
// --no-optional-locks/--*-pathspecs）。选项间隔用 `[ \t]`（非 `\s`）不跨行、不越命令段。
// `(?:…)+` 要求至少一个选项，故 `git commit`（子命令非选项）零匹配、原样不动。
// 替换文本用 `'git '`（带尾空格）而非 `'git'`：避免值类在 `&|;<>()` 处停止后，`git` 与紧邻的
// 非空白字符粘连（如 `git -c x=y&&reset` → 若无尾空格会成 `git&&reset`，下游 `git\s+reset` 漏匹配）。
// 取值选项若误吞子命令（如 `git -C reset --hard`，-C 把 reset 当目录、`-c reset` 当无 = 的 config）——
// 这与 git 真实解析一致（那样的命令对 git 本就无效、不产生破坏性执行），非本护栏针对的绕过，可接受。
// 已知局限（有意）：仍不解 shell 别名、`git` 藏进变量、组合短旗标 `git add -Av`（词界破坏）——
// 见脚本头注与 README；那些非「常见误用」，留给逃生舱。
const GIT_GLOBAL_PREFIX =
  /\bgit\b(?:[ \t]+(?:-[cC][ \t]+[^\s&|;<>()]+|--(?:git-dir|work-tree|namespace|config-env|super-prefix|exec-path|attr-source)(?:=[^\s&|;<>()]*|[ \t]+[^\s&|;<>()]+)|-p|-P|--paginate|--no-pager|--bare|--no-replace-objects|--no-optional-locks|--(?:no-)?(?:literal|glob|noglob|icase)-pathspecs))+/g;

// 每条规则在 scrubbed 上匹配；`[^&|;\n]*` 把判定限制在单个命令段内。
const RULES = [
  {
    name: 'git add -A / --all / .',
    family: 'add',
    // 迁移到结构化谓词(Phase 3)。add **不信任 `--`**:`git add -- .` 仍 stage 全 cwd、
    // `git add -- -A` 仍拦(KNOWN LIMITATION)。故谓词覆盖三处:短/长旗标(-A/--all,含新修的
    // -Av/-vA 组合簇)、位置参数 `.`、`--` 之后的 `.` 或危险的 `-A`/`-u`/`--all`。
    // re 保留作 fallback(注:re 用 `.(?:\s|$)` 拦 `.`,但不拦 -Av;match 才是主判定)。
    match: (m) => {
      if (m.sub !== 'add') return false;
      if (m.shorts.has('A') || m.longs.has('all')) return true;
      if (m.positionals.includes('.')) return true;
      // add 忽略 `--`:`.` 或危险旗标形态出现在 `--` 之后仍拦(复现旧行为)。
      if (m.afterDashDash.includes('.')) return true;
      if (m.afterDashDash.some((a) => a === '-A' || a === '--all' || a === '-u' || a === '--update')) return true;
      return false;
    },
    re: /\bgit\s+add\b[^&|;\n]*\s(?:-A\b|--all\b|\.(?:\s|$))/,
    why: '`git add -A` / `.` / `--all` 可能把同伴的 WIP 一并暂存进索引，混进你的提交。',
    safe: '改用精确 pathspec：`git add -- <你的文件>`。',
  },
  {
    name: 'git add -u（无 pathspec）',
    family: 'add',
    // 迁移到结构化谓词(Phase 3):-u/--update 且无 pathspec(无位置参数、无 `--` 后 token)。
    // 有 pathspec(`git add -u -- foo.txt`)则放行。re 保留作 fallback。
    match: (m) =>
      m.sub === 'add' &&
      (m.shorts.has('u') || m.longs.has('update')) &&
      m.positionals.length === 0 && m.afterDashDash.length === 0,
    re: /\bgit\s+add\s+(?:-u|--update)(?![^&|;\n]*\s--\s)(?:\s|$)/,
    why: '`git add -u` 暂存所有已跟踪文件的改动，可能含同伴的 WIP。',
    safe: '改用精确 pathspec：`git add -- <你的文件>`。',
  },
  {
    name: 'git commit -a / -am / --all',
    // 迁移到结构化谓词(Phase 3):-a 短旗标或 --all 长旗标。解析器已按 commit 的取值短旗标
    // 表(mFcCtu 必需 + Su 可选)正确展开簇,故 -am/-va/-aS 命中 a、-mfast/-Sn 不误命中。
    // re 保留作 fail-closed fallback(解析失败时兜底)。
    match: (m) => m.sub === 'commit' && (m.shorts.has('a') || m.longs.has('all')),
    re: /\bgit\s+commit\b[^&|;\n]*\s(?:-[^mFcCStu\s&|;-]*a|--all\b)/,
    why: '`git commit -a` / `-am` 自动暂存所有已跟踪文件，可能夹带同伴的 WIP。',
    safe: '先 `git add -- <你的文件>` 再 `git commit -- <你的文件>`（`-m`/`-F` 等选项放 `--` 之前）。',
  },
  {
    name: 'git commit --no-verify / -n（跳过 pre-commit 钩子）',
    // 迁移到结构化谓词(Phase 3):-n 短旗标或 --no-verify 长旗标,子命令必须是 commit
    // (push -n = --dry-run 安全,天然由 m.sub 隔离)。re 保留作 fallback。
    match: (m) => m.sub === 'commit' && (m.shorts.has('n') || m.longs.has('no-verify')),
    re: /\bgit\s+commit\b[^&|;\n]*\s(?:-[^mFcCStu\s&|;-]*n|--no-verify\b)/,
    why: '`git commit --no-verify` / `-n` 跳过 pre-commit/commit-msg 钩子。若被 lint-staged 之类的护栏回滚：要么你的文件真有问题、该修而非跳；要么是共享树里的时序碰撞（你的文件其实干净）、该重试——两种都不该 `--no-verify`，这样只会把坏状态硬提交或掩盖碰撞。',
    safe: '别用 `--no-verify` 穿透钩子；被回滚就在同伴空闲窗口重试 `git add -- <你的文件> && git commit -m <消息>`。',
  },
  {
    name: 'git reset --hard',
    re: /\bgit\s+reset\b[^&|;\n]*\s--hard\b/,
    why: '`git reset --hard` 摧毁共享工作树里所有未提交改动，可能含同伴的 WIP，不可恢复！',
    safe: '只回退自己的文件用 `git restore -- <你的文件>`；想可逆地清掉自己的改动（含未跟踪）就 `git stash push -u -- <你的文件>`（裸 `git stash -u` 会卷走同伴的 WIP）。',
  },
  {
    name: 'git clean -f / -d / -x（非 dry-run）',
    // 迁移到结构化谓词(Phase 3):clean 且无 dry-run(-n/--dry-run)且有破坏旗标(f/d/x 短
    // 或 --force)。解析器展开 -fdx→{f,d,x}、-nd→{n,d},故 dry-run 判定精确。re 保留作 fallback。
    match: (m) =>
      m.sub === 'clean' &&
      !m.shorts.has('n') && !m.longs.has('dry-run') &&
      (m.shorts.has('f') || m.shorts.has('d') || m.shorts.has('x') || m.longs.has('force')),
    re: /\bgit\s+clean\b(?![^&|;\n]*\s(?:-[a-z]*n[a-z]*|--dry-run)\b)[^&|;\n]*\s(?:-[a-z]*[fdx]|--force)/,
    why: '`git clean -f/-d/-x` 永久删除共享工作树里的未跟踪文件，可能含同伴的 WIP。',
    safe: '先 `git clean -n` 预览；想可逆地清掉自己的未跟踪文件就 `git stash push -u -- <你的文件>`（裸 `git stash -u` 会卷走同伴的 WIP），或只删自己的具体文件。',
  },
  {
    name: 'git checkout . / -- .',
    // 迁移到结构化谓词(Phase 3):checkout 且 `.`/`:/` 作位置参数或在 `--` 之后(整树还原,丢弃全树 WIP)。
    // checkout 不信任 `--`(`checkout -- .` 仍拦)。具名文件放行。re 保留作 fallback。
    match: (m) =>
      m.sub === 'checkout' &&
      (m.positionals.includes('.') || m.positionals.includes(':/') ||
       m.afterDashDash.includes('.') || m.afterDashDash.includes(':/')),
    re: /\bgit\s+checkout\b[^&|;\n]*\s(?:--\s+)?(?:\.|:\/)(?:\s|$)/,
    why: '`git checkout .` 丢弃整棵共享工作树的未提交改动，可能含同伴的 WIP。',
    safe: '只还原自己的文件：`git checkout -- <你的文件>`。',
  },
  {
    name: 'git restore . / :/',
    // 迁移到结构化谓词(Phase 3):restore 且位置参数含 `.` 或 `:/`(整树还原)。
    // 具名文件放行。re 保留作 fallback。
    match: (m) =>
      m.sub === 'restore' &&
      (m.positionals.includes('.') || m.positionals.includes(':/')),
    re: /\bgit\s+restore\b[^&|;\n]*\s(?:\.|:\/)(?:\s|$)/,
    why: '`git restore .` 丢弃整棵共享工作树的未提交改动，可能含同伴的 WIP。',
    safe: '只还原自己的文件：`git restore -- <你的文件>`。',
  },
  // ── 第三轴：搬动共享 HEAD / 全仓破坏 ──────────────────────────────────────
  // 前面各条拦的是「广播式写」；这三条拦的是另一类——切换整棵共享工作树、或破坏全仓共享的 objects/reflog。它们改的不是「你的文件」而是所有同伴脚下的树。
  {
    name: 'git checkout <分支/提交>（切换共享 HEAD）',
    // 迁移到结构化谓词(Phase 3)。拦「切换整树」:有切换目标(位置参数,即分支/提交),但排除:
    // ① 有 pathspec(afterDashDash 非空 → `checkout <ref> -- <file>` 是还原文件,放行);
    // ② 分支新建 -b/-B/--orphan(内容不变,start-point 由第 3 条补拦);
    // ③ `.`/`:/`(交给 checkout . 规则)。裸 `-`(上一分支)由 shorts 不含、positionals 含 `-` 命中。
    // 注:`checkout main --`(空 pathspec=切换)→ dashDash 但 afterDashDash 空 → 不放行、照拦。
    match: (m) => {
      if (m.sub !== 'checkout') return false;
      if (m.afterDashDash.length > 0) return false; // 有 pathspec → 文件还原,放行
      if (m.shorts.has('b') || m.shorts.has('B') || m.longs.has('orphan')) return false; // 分支新建
      const targets = m.positionals.filter((p) => p !== '.' && p !== ':/'); // 排除整树还原符
      return targets.length > 0;
    },
    re: /\bgit\s+checkout\b(?![^&|;\n]*\s--\s+\S)(?![^&|;\n]*\s(?:-[bB]\b|--orphan\b))[^&|;\n]*\s(?:(?!-)(?!\.(?:\s|$))(?!:\/(?:\s|$))\S|-(?:\s|$))/,
    why: '`git checkout <分支/提交>` 把整棵共享工作树切到别的内容，抽走所有同伴脚下的文件（干净路径还静默成功）。',
    safe: '别在共享工作树切分支，改在自己的 `git worktree` 里做；只还原文件用 `git checkout -- <你的文件>`；`git checkout -b <name>`（当前 HEAD 新建、内容不变）不受限。',
  },
  {
    name: 'git switch <分支>（切换共享 HEAD）',
    // 迁移到结构化谓词(Phase 3)。同 checkout 切换,但放行分支新建 -c/-C/--create/--force-create
    // (start-point 由第 3 条补拦)。注意 `--orphan` **不**放行:`git switch --orphan <name>` 会清空
    // 工作树(git 2.x,移除全部已跟踪文件)——不同于 checkout --orphan 保留树,故照常拦。
    // 裸 `switch -`(上一分支)由 positionals 含 `-` 命中。switch 无 pathspec 语义(切文件用 restore)。
    match: (m) => {
      if (m.sub !== 'switch') return false;
      if (m.longs.has('orphan')) return true; // switch --orphan 清空工作树,始终拦(其分支名被当值吃掉,positionals 可能空)
      if (m.shorts.has('c') || m.shorts.has('C') || m.longs.has('create') || m.longs.has('force-create')) return false;
      return m.positionals.length > 0;
    },
    re: /\bgit\s+switch\b(?![^&|;\n]*\s(?:-c\b|-C\b|--create\b|--force-create\b))[^&|;\n]*\s(?:(?!-)\S|-(?:\s|$))/,
    why: '`git switch <分支>` 把整棵共享工作树切到别的内容，抽走所有同伴脚下的文件（干净路径还静默成功）。',
    safe: '改在自己的 `git worktree` 里切；`git switch -c <name>`（当前 HEAD 新建、内容不变）不受限。',
  },
  {
    name: 'git checkout/switch -b <name> <start-point>（在别处新建→内容变）',
    // 迁移到结构化谓词(Phase 3)。-b/-c 新建分支通常在 HEAD、内容不变(上两条放行);但带 start-point
    // (`-b feat origin/main`)会把工作树切到该起点内容→扫同伴。判据:分支新建旗标 ∧ ≥1 位置参数。
    // 解析器把分支名当 -b/-c/--create/--orphan 的值吃掉(不进 positionals),故剩余位置参数即 start-point。
    // fd 重定向已被解析器剔除,`-b feat 2>/dev/null` 位置参数=0 放行;`-b feat main` 位置参数=1 拦。
    match: (m) => {
      if (m.sub !== 'checkout' && m.sub !== 'switch') return false;
      const create =
        m.shorts.has('b') || m.shorts.has('B') || m.shorts.has('c') || m.shorts.has('C') ||
        m.longs.has('create') || m.longs.has('force-create') || m.longs.has('orphan');
      return create && m.positionals.length >= 1;
    },
    re: /\bgit\s+(?:checkout|switch)\s+(?:-[^\s&|;<>\n]+[ \t]+)*(?:-[bBcC]\b|--create\b|--force-create\b|--orphan\b)\s+[^\s&|;<>\n]+[ \t]+(?:-[^\s&|;<>\n]+[ \t]+)*(?!\d*[<>])[^-\s&|;<>\n]/,
    why: '`checkout -b <name> <start-point>` / `switch -c <name> <start-point>` 在指定起点新建分支，把共享工作树切到该起点的内容——和切分支一样抽走同伴脚下的文件。',
    safe: '在当前 HEAD 新建、内容不变（省略 start-point：`git checkout -b <name>`）；要基于别处新建就改在自己的 `git worktree` 里做。',
  },
  {
    name: 'git prune / gc --prune=now / reflog expire（毁共享恢复网）',
    // 全仓共享的 objects/reflog 上的破坏性维护。`reflog expire --all` 才真删同伴 reset 后靠 reflog 找回的提交；`prune`/`gc --prune=now` 单独只清理 reflog 已不可达的对象（刚孤立、reflog 仍 pin 的扛得住）。放行普通 `git gc`（默认 ~2 周过期、基本安全）与 `git reflog` 查看/list。`prune -n`/`--dry-run` 只列不删，照 clean 规则一样放行（否则会自相矛盾：教人 preview，又拦 preview）。
    re: /\bgit\s+(?:prune(?=\s|$)(?![^&|;\n]*\s(?:-n\b|--dry-run\b))|gc\b[^&|;\n]*\s--prune=(?:now|all)\b|reflog\s+expire\b[^&|;\n]*\s(?:--all\b|--expire(?:-unreachable)?=(?:now|all)\b)|reflog\s+delete\b)/,
    why: '`reflog expire --all` 抹掉同伴 reset 后靠 reflog 找回的提交；`prune` / `gc --prune=now` 清理 reflog 已不可达的对象——都作用于全仓共享的 objects/reflog，无法按路径隔离。',
    safe: '协作期别手跑仓库级 GC；确需维护先协调停写、或挑无并发窗口做。',
  },
  // ── A 组：ref 存储 / stash / worktree 的破坏（由 ask 升格为 guard 上位）──────────
  // 这些命令删除的是全仓共享的 ref、stash 或同伴的 worktree——不属「广播式写」也不属「切换共享 HEAD」，而是直接毁掉同伴依赖的引用/暂存/工作树。guard 上位后接管其危险形态（exit 2 抢在权限层之前），对应的 ask 条目随之删除；各自的安全兄弟形态仍放行（部分仍留 ask，如 branch -d/-m、worktree prune）。
  {
    name: 'git worktree remove（删除同伴的关联 worktree）',
    // `git worktree remove <path>` 连同其 `--force` 会删掉一个关联 worktree 的整个目录——若同伴正在其中工作、有未提交 WIP，全没。放行 add/list/move/prune（prune 只清过期管理条目、可恢复，仍留 ask）。
    re: /\bgit\s+worktree\s+remove\b/,
    why: '`git worktree remove` 删除一个关联 worktree 的整个目录；若同伴正在其中工作，其未提交 WIP 会随目录一起消失。',
    safe: '先确认该 worktree 无人在用、无未提交改动；确需移除且已尽调 → 添加前缀 GIT_DISCIPLINE_OK=1 重跑。',
  },
  {
    name: 'git branch 强删（-D / 删除旗标 ∧ 强制旗标 任意拼写）',
    // 迁移到结构化谓词(Phase 3):git 强删触发 = 删除旗标 ∧ 强制旗标 同段并存(任意拼写/顺序)。
    // 解析器展开簇后判定极清晰:shorts.has('D')(自带 delete+force),或 (d 或 --delete) ∧
    // (f 或 --force)。-fd/-df/-rdf 等组合簇经展开后 shorts 均含 d,f,故命中;力改名 -m -f / 复制
    // -c -f 因无 d/delete 而不误命中。re 保留作 fallback。
    match: (m) => {
      if (m.sub !== 'branch') return false;
      if (m.shorts.has('D')) return true;
      const del = m.shorts.has('d') || m.longs.has('delete');
      const force = m.shorts.has('f') || m.longs.has('force');
      return del && force;
    },
    re: /\bgit\s+branch\b(?:[^&|;\n]*[ \t]-[A-Za-z]*D[A-Za-z]*(?:\s|$)|(?=[^&|;\n]*[ \t](?:--delete\b|-[A-Za-z]*d[A-Za-z]*(?:\s|$)))(?=[^&|;\n]*[ \t](?:--force\b|-[A-Za-z]*f[A-Za-z]*(?:\s|$))))/,
    why: '`git branch -D` / `-d --force` 等任意强删拼写把只在该分支上的提交变成孤立提交（仅 reflog 可恢复）；共享仓里可能抹掉同伴的分支工作。',
    safe: '用 `-d`（安全删，遇未合并会拒绝）；确需强删已确认无损 → 添加前缀 GIT_DISCIPLINE_OK=1 重跑。',
  },
  {
    name: 'git branch -f <name> <start-point>（力移分支 ref，孤立提交）',
    // 迁移到结构化谓词(Phase 3)。判据三合一:① 非改名/复制(无 m/M/c/C 短旗标、无 --move/--copy)
    // ——那些是力改名/复制,另放行;② 有强制旗标(f 或 --force);③ ≥2 个位置参数(name + start-point)。
    // 解析器已把 fd 重定向剔出 positionals,故 `-f feat 2>/dev/null` 位置参数=1 不误命中;
    // `-f feat`(1 个)放行、`-f feat main`(2 个)拦。re 保留作 fallback。
    match: (m) => {
      if (m.sub !== 'branch') return false;
      const renameOrCopy =
        m.shorts.has('m') || m.shorts.has('M') || m.shorts.has('c') || m.shorts.has('C') ||
        m.longs.has('move') || m.longs.has('copy');
      if (renameOrCopy) return false;
      const force = m.shorts.has('f') || m.longs.has('force');
      return force && m.positionals.length >= 2;
    },
    re: /\bgit\s+branch\b(?![^&|;\n]*[ \t](?:-[A-Za-z]*[mMcC][A-Za-z]*(?:\s|$)|--move\b|--copy\b))(?=[^&|;\n]*[ \t](?:--force\b|-[A-Za-z]*f[A-Za-z]*(?:\s|$)))(?=(?:[^&|;\n]*?[ \t](?!-)(?!\d+[<>])[^\s&|;<>\n]+){2})/,
    why: '`git branch -f <name> <start-point>` 把已存在的分支 ref 力移到任意提交，原本只在该分支上的提交变成孤立提交（仅 reflog 可恢复）——与 `update-ref` 同类危害。',
    safe: '在 HEAD 力建/力移省略 start-point（`git branch -f <name>`）；要移到别处且已确认无损 → 添加前缀 GIT_DISCIPLINE_OK=1 重跑。',
  },
  {
    name: 'git update-ref（直接改写共享 ref 存储）',
    // update-ref 是管道命令，直接把某个 ref 移到任意提交或 `-d` 删除它，可绕过常规安全网、孤立同伴的提交。无只读形态（读用 rev-parse/symbolic-ref），故全形态拦截。
    re: /\bgit\s+update-ref\b/,
    why: '`git update-ref` 直接改写/删除共享 ref 存储里的引用，可孤立同伴的提交、绕过常规安全网。',
    safe: '一般无需手动 update-ref；确有意图（如脚本化 ref 维护）且已尽调 → 添加前缀 GIT_DISCIPLINE_OK=1 重跑。',
  },
  {
    name: 'git stash（无 pathspec 的清扫形态，卷走同伴 WIP）',
    // 裸 `git stash` / `git stash push` / `git stash save`（不带 `-- <files>`）会把整棵共享工作树里所有已跟踪改动（加 -u 连未跟踪）从磁盘卷进一个 stash——同伴正在编辑的文件瞬间「消失」（其编辑器 buffer / git status 骤然读到 clean），是即时的 peer desync。虽然 WIP 可 `pop` 找回（非删除），但「可恢复」不等于「安全」：它已抽走同伴脚下的文件。与 add/commit 系同理——拦广播式清扫，放行精确 pathspec。
    // 三段负向先行：① 排除非清扫子命令（pop/apply/list/show/branch/create/store 只读或按名操作；drop/clear 交给下一条独立规则，本条不重复拦）——`\s+(?:…)\b` 锚定到 stash 紧邻的下一个 token，故 `push -m store`/`save create`（store/create 作 message 值）不因段内出现该词而被误放行。② `-- <pathspec>` 存在则放行（`push -- foo.txt`）；裸 `push --`（空 pathspec 仍清扫全部）因 `--\s+\S` 需 `--` 后有真参数而不放行、照拦。③ `--pathspec-from-file` 放行（从文件读 pathspec，非全树清扫）。`stash(?=\s|$)` 避免 `git stash-foo` 误触。设计取舍：交互式 `-p`/`--patch`（人挑 hunk）无 pathspec 时会被拦，可接受——本规则边界是「无 pathspec 清扫」；确需交互挑 hunk → 加 `-- <files>` 或 GIT_DISCIPLINE_OK=1。已知局限：`echo git stash && git stash push -- x` 这类前段裸 stash 词会命中主锚而误拦前段（同既有段锚局限），逃生舱覆盖。
    re: /\bgit\s+stash(?=\s|$)(?!\s+(?:pop|apply|list|show|drop|clear|branch|create|store)\b)(?![^&|;\n]*\s--\s+\S)(?![^&|;\n]*\s--pathspec-from-file\b)/,
    why: '裸 `git stash` / `git stash push [-u]` / `git stash save`（无 pathspec）把整棵共享工作树的改动卷进 stash——同伴正在编辑的文件瞬间从磁盘消失，即时 peer desync（虽可 pop 找回，但已抽走同伴脚下的文件）。',
    safe: '只暂存自己的文件：`git stash push -u -- <你的文件>`（点名具体文件，别用目录——目录会再次清扫同伴 WIP）。',
  },
  {
    name: 'git stash drop / clear（销毁跨 worktree 共享的 stash）',
    // refs/stash 存在仓库公共目录、被同仓所有 worktree 共享。`drop` 删一条、`clear` 删全部——可能销毁同伴暂存的 WIP。放行 push/pop/apply/list/show（drop 之外的引号内 "drop" 已被去引号扫除，不误触）。
    re: /\bgit\s+stash\s+(?:drop|clear)\b/,
    why: '`git stash drop`/`clear` 销毁 stash 条目；refs/stash 跨同仓所有 worktree 共享，可能丢掉同伴暂存的 WIP。',
    safe: '先 `git stash list`/`show` 确认归属；确需丢弃自己的 stash → 添加前缀 GIT_DISCIPLINE_OK=1 重跑。',
  },
];

// ── Dry-run refinement (PoC: `git add` family only) ──────────────────────────
// An over-broad `git add` is only harmful if it would actually stage someone else's work. When we can SAFELY identify a bare `git add …`, we probe its real effect with `git add --dry-run` (which never touches the index) and allow the command if it would stage nothing. This is fail-closed: any uncertainty — no cwd, shell metacharacters, a non-repo, or a failing probe — keeps the block.
//
// SAFETY: the probe is rebuilt from parsed args and run with shell:false. The user's raw string is NEVER executed, so a chained `git add -A && rm -rf x` can't run its tail (and it's rejected here anyway for containing `&`).
//
// EXTENSION SEAM: the allow-policy is currently "stages nothing". A future ownership signal (per-session touched-files manifest) would replace the `=== ''` check with "every staged path is owned by this session". Only these over-broad add tokens are safe to PROBE MEANINGFULLY. This is a correctness gate, not an anti-adversary one: the refinement only allows a command when it can soundly measure its effect. A flag we don't model — `--pathspec-from-file` (probe would measure a FILE, not the worktree), `--chmod`, an interactive `-i`/`-p` — makes the verdict unreliable, so we fail closed to the static block. (This guard is a discipline nudge, not a security boundary — its author can always bypass via GIT_DISCIPLINE_OK=1.)
const SAFE_ADD_ARGS = new Set([
  '-A', '--all', '-u', '--update', '-n', '--dry-run', '-v', '--verbose', '.',
]);

function refineAllowsAdd(rawCmd, repoCwd) {
  if (!repoCwd) return false;
  // No shell metacharacters/quotes → safe to tokenize and to run shell-free.
  if (/[&|;<>$`(){}"'\\\n]/.test(rawCmd)) return false;
  const m = /^\s*git\s+add\s+(.+?)\s*$/.exec(rawCmd);
  if (!m) return false;
  const args = m[1].split(/\s+/).filter(Boolean);
  if (!args.every((a) => SAFE_ADD_ARGS.has(a))) return false; // unknown flag → block
  // GIT_CONFIG_GLOBAL/SYSTEM=/dev/null make the verdict depend only on the working tree, not on host config (e.g. add.ignoreErrors), so it's the same on any machine. `--dry-run` never writes the index; `shell:false` never spawns a shell.
  const probe = spawnSync(
    'git',
    ['-C', repoCwd, 'add', '--dry-run', ...args],
    {
      encoding: 'utf8',
      timeout: 5000,
      shell: false,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    },
  );
  if (probe.status !== 0) return false; // non-repo / bad pathspec / error → block
  // `git add --dry-run` prints one "add '<path>'" line per file it WOULD stage. Empty stdout ⇒ the over-broad add is a no-op ⇒ harmless.
  return probe.stdout.trim() === '';
}

// 逐段解析出结构化模型(供已迁移到谓词的规则使用)。段与 model 一一对应;
// 非 git 段的 model 为 null。规则引擎对每条规则做「三态回落」:
//   - 该规则已迁移(有 match) 且 本段解析成功(model 非 null) → 用 match(model)(新语义,主判定)
//   - 否则(规则未迁移,或本段解析失败) → 用 re.test(scrubbed 整串)(旧正则,fail-closed fallback)
// 「model 存在但规则无 match」与「model 为 null」回落到同一 re 分支,故未迁移规则恒走 re、
// 任何时刻无过渡空窗、不会 undefined(model) 崩溃。旧 re 永久保留作 fallback(见计划文档)。
export function evaluateGitDiscipline(payload) {
  const cmd = payload?.tool_input?.command;
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : '';
  if (!cmd || typeof cmd !== 'string') return null;

  const quoteScrubbed = cmd
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''");
  const scrubbed = quoteScrubbed.replace(GIT_GLOBAL_PREFIX, 'git ');
  const segs = segments(scrubbed);
  const models = segs.map(parseGitInvocation);

  // 逃生舱按段生效,不按整串。只有把 GIT_DISCIPLINE_OK=1 写成某段的前导环境赋值,该段才豁免;
  // 其余段照常判定。整串匹配会让一个 token 放行同一次调用里的**别的**命令(实测:写在
  // `false && …` 这种永不执行的分支里也照样放行),那等于在复合命令下静默关掉整道护栏。
  const active = segs.map((_, i) => i).filter((i) => !hasLeadingAssignment(segs[i], ESCAPE_ASSIGNMENT));
  const activeScrubbed = active.map((i) => segs[i]).join('\n');

  const ruleHits = (rule) => {
    if (typeof rule.match === 'function') {
      for (const i of active) {
        if (models[i] && rule.match(models[i])) return true;
      }
      // 未迁移或本段解析失败时回落到旧正则,但只喂**未豁免**段拼成的文本。
      if (active.every((i) => models[i] === null)) return rule.re ? rule.re.test(activeScrubbed) : false;
      return false;
    }
    return rule.re.test(activeScrubbed);
  };

  for (const rule of RULES) {
    if (!ruleHits(rule)) continue;
    if (rule.family === 'add' && refineAllowsAdd(cmd, cwd)) continue;
    return [
      `⛔ git 纪律护栏拦截：${rule.name}`,
      ``,
      `${rule.why}`,
      `✅ ${rule.safe}`,
      ``,
      `【前提】以上危害建立在「共享工作树 + 有活跃同伴」之上——本护栏只按命令形态拦截，并不知道此树是否真被共享、同伴是否在场。`,
      `先自检：真有同伴在此工作树协作吗？看得到同伴正在工作的痕迹吗（未提交改动 / \`.git/index.lock\` / 近期他人提交）？`,
      `独占此树、或无活跃同伴、且这是有意操作 → 添加前缀 GIT_DISCIPLINE_OK=1 重跑即放行。`,
    ].join('\n');
  }
  return null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    process.exit(0);
  }
  const message = evaluateGitDiscipline(payload);
  if (message) {
    process.stderr.write(`${message}\n`);
    process.exit(2);
  }
  process.exit(0);
}
