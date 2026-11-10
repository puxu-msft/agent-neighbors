#!/usr/bin/env node
// Claude Code PreToolUse(Bash) 删除操作纪律护栏。
// 目标是拦截合作环境里的常见不可逆递归／批量删除，不是安全边界。单文件精确删除继续放行；高风险删除必须同时提供显式确认、机器可读保全清单和理由，避免裸逃生变量把检查退化为空开关。
//
// 2026-08-11 修订（缺陷来自对护栏自身的探针实测，逐条见 tests/delete-discipline-guard.test.mjs）：
//   A 清单 `targets: ["*"]` 曾是万能钥匙，现已废除；目标无法枚举时须显式写 allow_unenumerated_targets。
//   B 逃生变量曾跨 shell 边界生效（`VARS true; rm -rf X` 放行），现按简单命令分段判定。
//   C 目标曾按命令里的字符串字面量比对，现按 cwd 解析成绝对路径再比；清单目标必须是绝对路径。
//   D 理由曾只接受无空格 ASCII slug，散文与中文一律拦下，现只要求有实质内容。
//   E 赋值值的引号曾不被剥离，`REASON="x"` 这种最自然的写法静默失败，现按 shell 语义剥离。
//   F 报错信息曾无法区分「没给」与「给错位置」，现逐条点名失败的前置条件。
//   G `preserved: []` 曾静默通过，现要求显式声明 nothing_to_preserve。
//   H 临时目录内的删除现直接放行：删除面本身就是易失的，纪律成本高于它保护的东西。
//   I heredoc 正文曾被当成命令扫描，提交信息或文档里提到删除命令的字样就会被拦；现按数据处理，喂给 shell 的正文除外（那确实是代码），解释型删除仍由原始命令的源码扫描覆盖。
//   J 放行根曾只认 /tmp、/var/tmp 与 os.tmpdir()，与 Claude Code 实际注入的 CLAUDE_CODE_TMPDIR 脱钩；现一并认它，但任何解析后落在家目录内的根都不认——~/.claude/jobs/<id>/tmp 名字叫 tmp，装的是快照与备份。
//
// 2026-08-31 修订（缺陷来自对 4412 个会话转录的全量普查，98 次真实拦截；语料分析见 docs/2026-08-31-delete-guard-model-friction.md）：
//   普查结论：2026-08-12 之后的 71 次拦截里，多数目标写的是临时面上的路径，而解析器看不见（变量、cd、mktemp、通配），于是与真正该拦的一视同仁。模型被拦后走完纪律流程的只有约四分之一，其余绕道——典型是把固定暂存路径换成 mktemp 并把清理整条丢掉，或把删除藏进 npm 脚本背后。
//   所以以下修的是**解析器的分辨率**与**反馈的可判定性**，放行策略本身一条未放宽。
//   K 命令内的字面量赋值曾不参与解析，`W=/tmp/x; rm -rf "$W"` 与 `rm -rf /tmp/x` 判定相反。现按段顺序建立环境模型；只有值本身完全是字面量时才替换，外部来的变量仍然不可解析。
//   L `$(mktemp -d)` 曾整体不可解析。mktemp 的结果必落在某个已知目录内，这个包含关系足以判放行面，无需知道随机名。模板指向家目录时仍然拦——放行面判据不变。
//   M 命令内的 `cd` 曾不被跟踪，`cd /tmp && rm -rf x` 按会话 cwd 解析。现跟踪字面量 cd，且只在能证明它会成功时才采纳。
//   N `git rm` 曾被当成 `rm`。`git rm --cached` 只动索引，一个磁盘文件都不删，现放行；不带 `--cached` 的 `git rm` 确实删磁盘，维持拦截。
//   O glob 目标曾整体不可解析。若通配的父目录可解析且**严格位于**放行根之内，任何展开结果都在放行面内。
//   P 反馈信息曾对所有形态一字不差（实测 16 种形态同一句话）。这是绕道的直接成因：信息声称「临时目录内的删除直接放行」，却拦下一个写着 /tmp 的目标，模型据此判定护栏不可预测。现按危害形态分诊，点名是哪个目标、为什么不在放行面内，并按成本从低到高列出路。
//   Q 除 `--recursive` `--force` 之外的长选项曾被当成删除目标。`git rm -r --quiet -- <路径>` 于是凭空多出一个目标 `<cwd>/--quiet`，而保全清单**永远覆盖不到它**——纪律走全套仍被拦。语料里真实发生过一次（2026-08-24 的 Q5 删除）。
//   R 未加引号的 `\` + 换行曾被当成「转义一个换行符」塞进当前 token，于是 `foo && \<换行>rm -rf X` 里的 `rm` 变成 `"\nrm"`，**整条删除对护栏隐形**。这是漏放不是误拦。
//   S 命令替换曾按空格被切开，`$(mktemp -d)` 变成两个词；替换体内部的删除（`echo $(rm -rf X)`）则从未被扫描过。现在替换整体成词，正文另行递归扫描，且**按引号语义**——单引号里的 `$(` 是字面量，把它当命令扫描就是把「提到」当成「执行」，与 I 组同类。
//
// 2026-08-31 第二轮（来自两份独立评审的实测发现，处置记录见 docs/2026-08-31-delete-guard-review-disposition.md）：
//   T `\` + 换行的第一版修法**本身是错的**：bash 的规则是「删掉这两个字符、不插入分隔」，而不是「等价于一个空格」。实现成断词之后，`rm -\<换行>rf X` 被切成 `-` 与 `rf`，护栏看不到 `-rf`，又开出一个新漏放。近似与真相在有空格的常见写法下重合，只在 mid-token 位置分岔——**这类缺陷读代码查不出来，因为错的正是脑子里那条规则**。
//   U 副作用曾按文本顺序无条件传播。`splitSegments` 丢掉了边界运算符种类，于是 `|`、`&`（子进程，父 shell 不受影响）与 `&&`、`||`（可能没执行）都被当成顺序执行。现记录边界类型并按 shell 语义传播，详见 buildContexts。
//   V 前缀赋值曾参与它自己那条命令的参数展开。bash 的求值顺序相反：`W=/real; W=/decoy rm -rf "$W"` 删的是 `/real`。现在一段的作用域不含它自己的前缀赋值。
//   W `cd` 的采纳条件曾只有「目录存在」。「不存在则必失败」只证明了必要条件：`cd A B`（参数过多）、无 X 权限、`CDPATH` 让相对路径落到别处，都是「存在却没进去」或「进去了别处」。且采纳后要存 **physical** cwd——先 lexical 折叠 `..` 会丢掉 symlink 信息。
//   X `mktemp` 的落点曾算错。GNU mktemp 的模板不含 `/` 且无 `-t`／`--tmpdir` 时在**当前目录**创建（实测 `mktemp -u -d probe-XXXXXX` → `probe-pkgPU6`），不是 TMPDIR；`-pDIR` 紧邻写法与替换体内的 `TMPDIR=` 前缀赋值也都没认。
//   Y 包含关系的论证只在「占位符／通配之后不再穿过别的路径分量」时成立。`$W/../../home/...` 与 `/tmp/link/*` 都能从前缀在放行面内的地方逃出去。且 glob 的父目录要用**完整** realpath——`realResolve` 刻意不解析末段是为「删除链接本身」设计的，而 glob 父目录是必须进入的目录。
//   Z 选项终止符 `--` 之后的 token 一律是操作数。此前 `rm -rf /tmp/ok -- --peer-work` 把第二个目标当选项跳过，`git rm -rf -- --cached` 把一个路径名当成了 `--cached` 选项。`git` 也必须在可执行位，不能是「前面出现过这个词」。
//   AA `findDeleteHazard` 与 `xargsRmHazard` 仍在原始文本上跑正则、不看引号，于是 `echo 'ls | xargs rm -rf'` 被当成删除拦下。这是 I 组与 S 组点名的同一类缺陷，本轮的引号语义没有覆盖到这两条路径。**它是评审者自己被拦住才发现的。**
//   AB 反馈的三处硬伤：`cd` 未被采纳时，信息报出一条模型从未写过、磁盘上也不存在的绝对路径，却不说这是护栏自己推的；变量形态断言「不是路径本身有问题」，而路径解析不出来的时候护栏恰恰不知道；`rm -rf /tmp/*` 说「父目录不在放行面内」而父目录就是 `/tmp`，与同一段话的末尾自相矛盾。另外已经在走纪律的模型，它唯一需要的那句被推到了 87% 处。
//   AC 子 shell 分组 `( … )` 曾既不分词也不断段，`(rm -rf X)` 的第一个 token 是 `(rm`，`commandName` 认不出来，**整条删除对护栏隐形**——与 R（续行）、S（命令替换）同一类：shell 结构让命令名不再是独立的词。这条是在真实链路上撞出来的：改完之后做在线验证，一条带括号的删除没被拦住。花括号分组 `{ rm …; }` 不受影响，因为 `{` 与命令之间必须有空格。括号同时带一层作用域——里面的 `cd` 与赋值改的是子进程，出了括号一律作废，所以 buildContexts 进 `(` 压快照、出 `)` 还原。
//
// **已知限制（评审提出、本轮不修，理由见处置表）**：赋值值来自单引号时引号来源未被保留，磁盘上真有一个名叫 `$(mktemp -d)` 的目录时会被误判成临时面；任意函数调用改写变量不建模（只覆盖常见 builtin）；`bash -c "<字符串>"` 里的删除按数据处理。

import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;
// 无法静态解析的目标：变量展开、命令替换、通配、花括号展开、家目录展开。
const UNRESOLVABLE = /[$`*?[\]{}~]/;
// 只含通配的目标：父目录若可解析，包含关系仍然成立（O）。
const GLOB_ONLY = /^[^$`{}~]*$/;
const GLOB_CHARS = /[*?[\]]/;
const DOTDOT = /(^|\/)\.\.(\/|$)/;
const HEREDOC_OPERATOR = /<<-?\s*(?:(['"])([A-Za-z_][A-Za-z0-9_]*)\1|([A-Za-z_][A-Za-z0-9_]*))/g;
// heredoc 正文喂给这些命令时是 shell 代码，仍需按命令扫描；喂给别的命令时是数据。
const SHELL_RECEIVERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const INTERPRETERS = ['python', 'python3', 'node', 'bun'];
// U：这些 builtin 会改写当前 shell 的变量，模型里记住的旧值就此作废（见头注释 DGAR-02 的处置）。
const VAR_WRITERS = new Set(['read', 'unset', 'declare', 'typeset', 'local', 'mapfile', 'readarray', 'getopts']);
const ENV_DESTROYERS = new Set(['eval', 'source', '.']);
const DANGEROUS_SOURCE = [
  /\bshutil\.rmtree\s*\(/,
  /\bos\.removedirs\s*\(/,
  /\b(?:fs\.)?(?:rmSync|rmdirSync)\s*\([^)]*\brecursive\s*:\s*true/s,
  /\b(?:fs\.)?(?:promises\.)?(?:rm|rmdir)\s*\([^)]*\brecursive\s*:\s*true/s,
  /\bBun\.spawnSync?\s*\([^)]*\brm\b[^)]*-[^)]*r/s,
];

// 放行面：系统临时目录。这里的内容按定义是易失的，为它走一遍保全清单流程，成本高于它保护的东西。边界严格取「真子路径」——临时根目录自身仍然拦。
//
// **放行根由环境决定，不是常量**：`CLAUDE_CODE_TMPDIR` 决定子进程 stdout/stderr 的落点（二进制里的原话：「Free up space or set CLAUDE_CODE_TMPDIR to a directory on a filesystem with room.」），`os.tmpdir()` 读 `TMPDIR`。两者都可能被指进家目录，而 `~/.claude/jobs/<id>/tmp` 正是一个「名字叫 tmp、内容却是快照与备份」的真实目录。
// 所以：解析后落在家目录之内的根一律不认——名字叫 tmp 不等于内容可弃。
function allowedRoots() {
  let home = '';
  try {
    home = resolve(homedir());
  } catch {
    // 取不到家目录时不做该项过滤，内建的两个根本来就在家目录之外。
  }
  const roots = new Set();
  for (const candidate of ['/tmp', '/var/tmp', safeTmpdir(), process.env.CLAUDE_CODE_TMPDIR]) {
    if (typeof candidate !== 'string' || candidate === '' || !isAbsolute(candidate)) continue;
    const resolved = resolve(candidate);
    if (home && (resolved === home || resolved.startsWith(home + sep))) continue;
    roots.add(resolved);
  }
  return [...roots];
}

function safeTmpdir() {
  try {
    return tmpdir();
  } catch {
    return '';
  }
}

function isInsideAllowedRoot(absolutePath) {
  return allowedRoots().some((root) => absolutePath.startsWith(root + sep) && absolutePath !== root);
}

// 一个目录若本身是放行根、或落在放行根内，则它的**真子路径**必然在放行面内。mktemp 的模板父目录用这个判据（L）。
function containsOnlyAllowed(absoluteDir) {
  return allowedRoots().some((root) => absoluteDir === root || absoluteDir.startsWith(root + sep));
}

// 穿过符号链接会离开临时目录（`/tmp/link/x` 的真实位置可能在任何地方）。
// 只解析父目录：`rm -rf /tmp/link` 删的是链接本身、仍在临时目录内，而 `/tmp/link/x` 会落到链接指向的真实位置。把末段一并 realpath 会把前者误判成删除链接目标。
function realResolve(absolutePath) {
  const leaf = basename(absolutePath);
  const parent = dirname(absolutePath);
  if (leaf === '' || parent === absolutePath) return absolutePath;
  let existing = parent;
  const trailing = [];
  while (!existsSync(existing)) {
    const next = dirname(existing);
    if (next === existing) return absolutePath;
    trailing.unshift(basename(existing));
    existing = next;
  }
  try {
    return resolve(realpathSync(existing), ...trailing, leaf);
  } catch {
    return absolutePath;
  }
}

// Y：**要进去的目录**要连末段一起解析。glob 的父目录、`cd` 的目标都属于这一类：命令会遍历进去，所以末段是不是符号链接，决定了后面的路径落在哪。这与 realResolve 的取舍相反，而两者都对——区别在于末段是「被删的东西」还是「要穿过的东西」。
function realResolveDir(absolutePath) {
  try {
    return realpathSync(absolutePath);
  } catch {
    return absolutePath;
  }
}

function stripQuotes(value) {
  if (typeof value !== 'string') return value;
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  return value;
}

// AA：引号内的文本是喂给命令的数据，不是要执行的命令。`echo 'ls | xargs rm -rf'` 里没有任何删除。把引号内的内容抹成空格（保持长度，偏移仍然可用），再拿去跑那些不得不基于文本的正则。
function scrubQuoted(text) {
  let out = '';
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (character === '\\' && quote === '"' && index + 1 < text.length) {
        out += '  ';
        index += 1;
        continue;
      }
      if (character === quote) {
        quote = null;
        out += ' ';
        continue;
      }
      out += ' ';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      out += ' ';
      continue;
    }
    if (character === '\\' && index + 1 < text.length) {
      out += '  ';
      index += 1;
      continue;
    }
    out += character;
  }
  return out;
}

// 找出 `$(` 对应的右括号，允许嵌套，并跳过引号内的括号。找不到返回 -1。
function matchingParen(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let index = openIndex; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (character === '\\' && quote === '"' && index + 1 < text.length) {
        index += 1;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// 按 shell 的引号规则切词，并在未被引号包裹的 `; | & || && 换行` 处切段。
// 分段是 B 的修复基础：前缀赋值只作用于它所在的那一条简单命令。
// U：每段同时记录它的**前驱**与**后继**边界运算符——副作用能传到哪里，由边界种类决定，不能一律当顺序执行。
function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let current = '';
  let started = false;
  let segmentStart = 0;
  let quote = null;
  let pendingBoundary = 'start';

  const pushToken = () => {
    if (started) {
      tokens.push(current);
      current = '';
      started = false;
    }
  };
  const pushSegment = (endIndex, boundaryAfter) => {
    pushToken();
    if (tokens.length > 0) {
      segments.push({
        tokens,
        text: command.slice(segmentStart, endIndex),
        boundaryBefore: pendingBoundary,
        boundaryAfter,
      });
    }
    tokens = [];
    pendingBoundary = boundaryAfter;
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (quote) {
      // 双引号内的 `\` + 换行同样是续行，两个字符一起消失。
      if (character === '\\' && quote === '"' && command[index + 1] === '\n') {
        index += 1;
        continue;
      }
      if (character === '\\' && quote === '"' && index + 1 < command.length) {
        current += command[index + 1];
        started = true;
        index += 1;
        continue;
      }
      if (character === quote) {
        quote = null;
        continue;
      }
      current += character;
      started = true;
      continue;
    }
    // 命令替换整体算一个词：`$(mktemp -d)` 里的空格不是分词点。替换体自身另行递归扫描，见 extractHazards。
    if (character === '$' && command[index + 1] === '(') {
      const end = matchingParen(command, index + 1);
      if (end > 0) {
        current += command.slice(index, end + 1);
        started = true;
        index = end;
        continue;
      }
    }
    // T：`\` + 换行是续行——**删掉这两个字符，不插入任何分隔**。写成断词会把 `rm -\<换行>rf` 切成 `-` 与 `rf`，护栏就看不到 `-rf` 了。R 原本要修的 `foo && \<换行>rm -rf X` 仍然修好：`&&` 已经断段，续行删掉后该段第一个 token 自然是 `rm`。
    if (character === '\\' && command[index + 1] === '\n') {
      index += 1;
      continue;
    }
    if (character === '\\' && index + 1 < command.length) {
      current += command[index + 1];
      started = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    // AC：子 shell 分组 `( … )` 也是命令边界。此前括号既不分词也不断段，`(rm -rf X)` 的第一个 token 是 `(rm`，`commandName` 认不出来，整条删除对护栏隐形——与 R（续行）、S（命令替换）同一类：**shell 结构让命令名不再是独立的词**。花括号分组 `{ rm …; }` 不受影响，因为 `{` 与命令之间必须有空格。
    // `$(…)` 在上面已被整体吃掉，不会走到这里。
    if (character === '(' || character === ')') {
      pushSegment(index, character);
      segmentStart = index + 1;
      continue;
    }
    if (character === '&' || character === '|') {
      const doubled = command[index + 1] === character;
      pushSegment(index, doubled ? character + character : character);
      if (doubled) index += 1;
      segmentStart = index + 1;
      continue;
    }
    if (character === ';' || character === '\n') {
      pushSegment(index, ';');
      segmentStart = index + 1;
      continue;
    }
    if (/\s/.test(character)) {
      pushToken();
      continue;
    }
    current += character;
    started = true;
  }
  pushSegment(command.length, 'end');
  return segments;
}

function leadingAssignments(tokens) {
  const values = new Map();
  let index = 0;
  while (index < tokens.length) {
    const match = ASSIGNMENT.exec(tokens[index]);
    if (!match) break;
    values.set(match[1], stripQuotes(match[2]));
    index += 1;
  }
  return { values, rest: tokens.slice(index) };
}

function commandName(value) {
  return basename(value ?? '');
}

// ---------------------------------------------------------------------------
// K/L/M/U/V/W/X：命令内的环境与工作目录模型
// ---------------------------------------------------------------------------

// X：`mktemp` 的结果落在哪，由 GNU mktemp 的实际契约决定，不是「默认 TMPDIR」：
//   `-p DIR` / `-pDIR` / `--tmpdir=DIR` → DIR；
//   模板含 `/` → 模板的父目录；
//   模板不含 `/` 且没有 `-t`／`--tmpdir` → **当前目录**（实测 `mktemp -u -d probe-XXXXXX` 输出 `probe-pkgPU6`）；
//   什么都没给，或给了 `-t`／裸 `--tmpdir` → TMPDIR。
// 随机名不可知，但包含关系可知，而放行面判据要的正是包含关系（L）。
function parseMktempBase(rest, cwd, innerValues) {
  let base = null;
  let template = null;
  let tmpdirDefault = false;
  for (let index = 1; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '-p' || token === '--tmpdir') {
      const next = rest[index + 1];
      if (typeof next === 'string' && !next.startsWith('-')) {
        base = next;
        index += 1;
      } else {
        tmpdirDefault = true;
      }
      continue;
    }
    if (token.startsWith('--tmpdir=')) {
      base = token.slice('--tmpdir='.length);
      continue;
    }
    if (token.startsWith('-p') && token.length > 2) {
      base = token.slice(2);
      continue;
    }
    if (token === '-t') {
      tmpdirDefault = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    // 多个模板：真实 mktemp 报错退出，推断不出目标，不做判断。
    if (template !== null) return null;
    template = token;
  }
  if (base === null) {
    if (template !== null && !tmpdirDefault) base = template.includes('/') ? dirname(template) : '.';
    else base = stripQuotes(innerValues?.get('TMPDIR') ?? '') || safeTmpdir();
  }
  if (typeof base !== 'string' || base === '' || UNRESOLVABLE.test(base)) return null;
  return realResolveDir(resolve(cwd, base));
}

// 把赋值的**值**分类。只认三种：完全字面量、mktemp 命令替换、不可知。
// 只有前两种参与解析，外部来的变量仍然不可解析（K 的安全前提）。
function classifyValue(raw, cwd) {
  if (typeof raw !== 'string') return { kind: 'unknown' };
  const substitution = /^\$\((.*)\)$/s.exec(raw) ?? /^`(.*)`$/s.exec(raw);
  if (substitution) {
    const inner = splitSegments(substitution[1]);
    if (inner.length !== 1) return { kind: 'unknown' };
    const { values, rest } = leadingAssignments(inner[0].tokens);
    if (commandName(rest[0] ?? '') !== 'mktemp') return { kind: 'unknown' };
    const base = parseMktempBase(rest, cwd, values);
    if (base === null) return { kind: 'unknown' };
    return { kind: 'temp', base };
  }
  if (/[$`]/.test(raw)) return { kind: 'unknown' };
  return { kind: 'literal', value: raw };
}

// 把 token 里的 `$NAME` / `${NAME}` 按环境模型展开。全部展开成字面量 → `{ kind: 'literal' }`；用到了 mktemp 变量而其余部分是字面量 → `{ kind: 'temp', suffix }`（路径叫不出名字，但可证在 base 之内）；其余 → `{ kind: 'unknown' }`。
function expandToken(token, scope) {
  let out = '';
  let tempBase = null;
  let tempAtStart = false;
  let index = 0;
  while (index < token.length) {
    const character = token[index];
    if (character !== '$') {
      out += character;
      index += 1;
      continue;
    }
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(token.slice(index)) ?? /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(token.slice(index));
    if (!match) return { kind: 'unknown' };
    const entry = scope.get(match[1]);
    if (!entry) return { kind: 'unknown' };
    if (entry.kind === 'literal') {
      out += entry.value;
    } else if (entry.kind === 'temp') {
      if (tempBase !== null) return { kind: 'unknown' };
      tempBase = entry.base;
      // 变量必须位于路径开头，否则包含关系不成立（`/etc/$W` 落在 /etc 下，不在 base 下）。
      tempAtStart = out === '';
    } else {
      return { kind: 'unknown' };
    }
    index += match[0].length;
  }
  if (tempBase !== null) return tempAtStart ? { kind: 'temp', base: tempBase, suffix: out } : { kind: 'unknown' };
  return { kind: 'literal', value: out };
}

// U：一段的副作用（赋值、`cd`）能不能被后面看见，由边界种类决定，分两层判：
//
//   第一层，能不能持久化：后继边界是 `|` 或 `&` 时不能——那一段跑在子进程里，父 shell 的变量与 cwd 都不受影响（实测 `cd /tmp & wait; pwd` 仍输出原目录）。前驱是 `|` 时同理，它自己就是管道的一节。
//   第二层，持久化的效果是**已证实**还是**待定**：前驱是 `&&`／`||` 时无法证明它执行过，后继是 `||` 时说明它可能失败了——两种都记为待定。
//
// 进入一段时，若它的前驱是 `;`、换行或命令起点，就丢弃所有待定效果（它们从未被证明发生过）；前驱是 `&&` 时保留——能走到这里，说明前面那条成功了。
// 这样 `cd /tmp && rm -rf x` 与 `echo a && cd /tmp && rm -rf x` 都成立，而 `false && W=/tmp/safe; rm -rf "$W"`、`cd /tmp & rm -rf x`、`W=a | rm -rf "$W"` 都不成立。
function buildContexts(segments, cwd) {
  let stable = new Map();
  let conditional = new Map();
  let stableCwd = realResolveDir(cwd || process.cwd());
  let currentCwd = stableCwd;
  let cwdConditional = false;
  // AC：子 shell 分组自带一层作用域——里面的 `cd` 与赋值改的是子进程，出了括号一律作废。
  // 进 `(` 时压一份快照，出 `)` 时还原；这样括号内部仍能正常互相看见（子 shell 继承父的环境），只是改动出不去。
  const scopes = [];
  const unadoptedCd = [];
  const contexts = [];

  for (const segment of segments) {
    if (segment.boundaryBefore === '(') {
      scopes.push({ stable: new Map(stable), conditional: new Map(conditional), stableCwd, currentCwd, cwdConditional });
    }
    if (segment.boundaryBefore !== '&&') {
      conditional.clear();
      if (cwdConditional) {
        currentCwd = stableCwd;
        cwdConditional = false;
      }
    }
    const { values, rest } = leadingAssignments(segment.tokens);
    // V：本段自己的前缀赋值**不**参与本段参数的展开——bash 里它只进入命令的环境，参数用的是赋值前的值。
    const scope = new Map([...stable, ...conditional]);
    contexts.push({ segment, values, scope, cwd: currentCwd, unadoptedCd: unadoptedCd.slice() });

    // 副作用的处置抽成一个函数，是为了让下面的提前返回不会跳过 `)` 的作用域还原。
    const applyEffects = () => {
      const isolated = segment.boundaryAfter === '|' || segment.boundaryAfter === '&' || segment.boundaryBefore === '|';
      if (isolated) return;
      const proven = segment.boundaryBefore !== '&&' && segment.boundaryBefore !== '||' && segment.boundaryAfter !== '||';
      const sink = proven ? stable : conditional;
      const record = (name, entry) => {
        sink.set(name, entry);
        if (proven) conditional.delete(name);
      };

      const executable = commandName(rest[0] ?? '');
      if (rest.length === 0) {
        for (const [name, raw] of values) record(name, classifyValue(raw, currentCwd));
      } else if (executable === 'export') {
        for (const token of rest.slice(1)) {
          const match = ASSIGNMENT.exec(token);
          if (match) record(match[1], classifyValue(stripQuotes(match[2]), currentCwd));
        }
      }

      // 这些命令会改写当前 shell 的变量，模型里记住的旧值就此作废。残余限制：任意函数调用也能改写，护栏不建模。
      if (ENV_DESTROYERS.has(executable)) {
        stable.clear();
        conditional.clear();
      } else if (VAR_WRITERS.has(executable)) {
        for (const token of rest.slice(1)) {
          if (token.startsWith('-')) continue;
          const name = token.split('=')[0].replace(/\[[\s\S]*$/, '');
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            stable.delete(name);
            conditional.delete(name);
          }
        }
      } else if (executable === 'printf') {
        const flagIndex = rest.indexOf('-v');
        const name = flagIndex >= 0 ? rest[flagIndex + 1] : null;
        if (typeof name === 'string') {
          stable.delete(name);
          conditional.delete(name);
        }
      }

      if (executable !== 'cd') return;
      const args = rest.slice(1);
      const operands = args.filter((token) => !token.startsWith('-'));
      const flags = args.filter((token) => token.startsWith('-'));
      // W：「目录存在」只是 cd 成功的必要条件。参数过多会直接失败，无 X 权限进不去，CDPATH 会让相对路径落到别处。
      let adopted = null;
      let why = '';
      if (operands.length !== 1 || !flags.every((flag) => flag === '-P' || flag === '-L' || flag === '--')) {
        why = '它的参数形状不是「恰好一个目录」，护栏无法断定这次 cd 会成功';
      } else {
        const expanded = expandToken(operands[0], scope);
        if (expanded.kind !== 'literal' || UNRESOLVABLE.test(expanded.value)) {
          why = '它的目标含变量或通配，静态解析不出实际目录';
        } else {
          const value = expanded.value;
          const bare = !isAbsolute(value) && !value.startsWith('./') && !value.startsWith('../');
          if (bare && (process.env.CDPATH ?? '') !== '') {
            why = '环境里设置了 CDPATH，这个相对路径可能落到别的目录';
          } else {
            const candidate = resolve(currentCwd, value);
            try {
              if (!statSync(candidate).isDirectory()) {
                why = '它的目标不是目录';
              } else {
                accessSync(candidate, constants.X_OK);
                adopted = realResolveDir(candidate);
              }
            } catch {
              why = '它的目标此刻不存在或不可进入';
            }
          }
        }
      }
      if (adopted !== null) {
        currentCwd = adopted;
        cwdConditional = !proven;
        if (proven) stableCwd = adopted;
      } else {
        unadoptedCd.push({ operand: operands[0] ?? args.join(' '), why });
      }
    };
    applyEffects();

    if (segment.boundaryAfter === ')') {
      const saved = scopes.pop();
      if (saved) {
        stable = saved.stable;
        conditional = saved.conditional;
        stableCwd = saved.stableCwd;
        currentCwd = saved.currentCwd;
        cwdConditional = saved.cwdConditional;
      }
    }
  }
  return contexts;
}

// ---------------------------------------------------------------------------
// 危害识别
// ---------------------------------------------------------------------------

// N/Z：`git rm` 与 `rm` 是两件事，`--cached` 只动索引，磁盘文件一个不删。
// 但 `git` 必须位于**可执行位**——「`rm` 前面出现过 `git` 这个词」会把 `find git -exec rm …` 里的搜索路径当成命令；
// 而 `--cached` 只有在选项终止符 `--` **之前**才是选项，之后是路径名。
function gitRmShape(tokens, rmIndex) {
  if (rmIndex === 0 || commandName(tokens[0]) !== 'git') return null;
  for (let index = 1; index < rmIndex; index += 1) {
    const token = tokens[index];
    if (token.startsWith('-')) continue;
    const previous = tokens[index - 1];
    // git 的全局选项取值：`git -C <dir> rm`、`git -c k=v rm`、`git --git-dir <dir> rm` 等。
    if (['-C', '-c', '--git-dir', '--work-tree', '--exec-path', '--namespace', '--attr-source'].includes(previous)) continue;
    return null;
  }
  let cached = false;
  for (const token of tokens.slice(rmIndex + 1)) {
    if (token === '--') break;
    if (token === '--cached') cached = true;
  }
  return { cached };
}

function rmHazard(tokens) {
  const index = tokens.findIndex((token) => commandName(token) === 'rm');
  if (index < 0) return null;
  const git = gitRmShape(tokens, index);
  // `git rm --cached` 不是文件系统删除。
  if (git?.cached) return null;
  let recursive = false;
  let force = false;
  let optionsEnded = false;
  const targets = [];
  for (const token of tokens.slice(index + 1)) {
    if (!optionsEnded) {
      // Z：终止符之后即使长得像长选项也是操作数。
      if (token === '--') { optionsEnded = true; continue; }
      if (token === '--recursive') { recursive = true; continue; }
      if (token === '--force') { force = true; continue; }
      if (/^-[^-]/.test(token)) {
        recursive ||= token.slice(1).toLowerCase().includes('r');
        force ||= token.slice(1).includes('f');
        continue;
      }
      if (token.startsWith('--')) continue;
    }
    if (!/^\d*[<>]/.test(token)) targets.push(token);
  }
  if (!recursive && !force) return null;
  // `rm -f one-file` is precise and common; recursive deletion is always high-risk, and force becomes high-risk when it can cover several targets or a directory/glob shape.
  const bulkForce = force && (targets.length !== 1 || targets.some((target) => /[*?[\]]|\/$/.test(target)));
  if (!recursive && !bulkForce) return null;
  return { kind: git ? 'git-rm' : 'recursive-rm', targets };
}

// `find <路径...> ... -delete`：路径操作数出现在第一个选项之前，可以枚举。
// AA：文本必须先抹掉引号内的内容——`echo "find /x -delete"` 提到它，不是执行它。
function findDeleteHazard(segmentText, tokens) {
  if (!/\bfind\b[^\n;|&]*\s-delete(?:\s|$)/.test(scrubQuoted(segmentText))) return null;
  const index = tokens.findIndex((token) => commandName(token) === 'find');
  if (index < 0) return { kind: 'find-delete', targets: null };
  const targets = [];
  for (const token of tokens.slice(index + 1)) {
    if (token.startsWith('-')) break;
    targets.push(token);
  }
  return { kind: 'find-delete', targets: targets.length > 0 ? targets : null };
}

function xargsRmHazard(segmentText) {
  const text = scrubQuoted(segmentText);
  // 目标来自管道上游，静态不可知。
  if (!/\bxargs\b[^\n;]*\brm\b/.test(text)) return null;
  // N：管道尽头是 `git rm --cached` 时同样只动索引。
  if (/\bgit\s+rm\b/.test(text) && /\s--cached(?:\s|$)/.test(text)) return null;
  return { kind: 'xargs-rm', targets: null };
}

function scrubSourceLiterals(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/#[^\n]*/g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''");
}

// P：命中哪一条、哪一行，要能说出来。此前只回答「有」，模型无从判断护栏在担心什么。
function sourceHazardSite(source) {
  const scrubbed = scrubSourceLiterals(source);
  for (const pattern of DANGEROUS_SOURCE) {
    const match = pattern.exec(scrubbed);
    if (!match) continue;
    const line = scrubbed.slice(0, match.index).split('\n').length;
    return { line, snippet: match[0].replace(/\s+/g, ' ').slice(0, 80) };
  }
  return null;
}

function inlineSource(tokens) {
  const executable = commandName(tokens[0]);
  if (INTERPRETERS.includes(executable)) {
    const evalIndex = tokens.findIndex((token) => token === '-c' || token === '-e' || token === '--eval');
    if (evalIndex >= 0 && typeof tokens[evalIndex + 1] === 'string') return tokens[evalIndex + 1];
  }
  return null;
}

function literalScriptPath(tokens, cwd) {
  const executable = commandName(tokens[0]);
  if (!INTERPRETERS.includes(executable)) return null;
  const script = tokens.slice(1).find((token) => !token.startsWith('-'));
  if (!script || UNRESOLVABLE.test(script)) return null;
  const path = isAbsolute(script) ? script : resolve(cwd || process.cwd(), script);
  return existsSync(path) ? path : null;
}

// 解释型删除的目标藏在源码里，静态枚举不可靠，因此统一记为不可枚举。
function sourceApiHazard(tokens, command, cwd) {
  const inline = inlineSource(tokens);
  if (inline !== null) {
    const site = sourceHazardSite(inline);
    if (site) return { kind: 'recursive-api', targets: null, origin: { where: '内联脚本', ...site } };
  }
  const scriptPath = literalScriptPath(tokens, cwd);
  if (scriptPath !== null) {
    let source = '';
    try {
      source = readFileSync(scriptPath, 'utf8');
    } catch {
      source = '';
    }
    const site = sourceHazardSite(source);
    if (site) return { kind: 'recursive-api', targets: null, origin: { where: scriptPath, ...site } };
  }
  const site = sourceHazardSite(command);
  return site ? { kind: 'recursive-api', targets: null, origin: { where: '命令正文', ...site } } : null;
}

// 命令替换的正文是要执行的命令，必须一并扫描。`$(mktemp -d)` 之外的形态里可能藏着真的删除，而外层看到的只是一个词。
// 不设深度上限：每层正文都严格短于外层，递归必然终止；设上限反而制造了静默截断——一个三层嵌套的删除会一声不响地消失。
//
// **必须按引号语义扫描，不能按文本形态。** 单引号里的 `$(` 在 bash 里是字面量，不是命令替换——一个把 `$(rm -rf X)` 写进单引号字符串的脚本（比如护栏自己的探针）并不会执行它。这与 I 组的 heredoc 是同一类缺陷：按文本形态判定就会把「提到」当成「执行」。双引号里的替换会真的执行，所以仍要扫。
function substitutionBodies(command) {
  const bodies = [];
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (quote === "'") {
      if (character === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (character === '\\' && index + 1 < command.length) {
        index += 1;
        continue;
      }
      if (character === '"') {
        quote = null;
        continue;
      }
      // 双引号内的 `$(…)` 会真的执行，继续往下走。
    } else if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === '\\' && index + 1 < command.length) {
      index += 1;
      continue;
    }
    if (character !== '$' || command[index + 1] !== '(') continue;
    const end = matchingParen(command, index + 1);
    if (end < 0) continue;
    const body = command.slice(index + 2, end);
    bodies.push(body, ...substitutionBodies(body));
    index = end;
  }
  return bodies;
}

function extractHazards(command, cwd) {
  const stripped = stripHeredocBodies(command);
  const contexts = buildContexts(splitSegments(stripped), cwd);
  const hazards = [];
  const collect = (context) => {
    const { values, rest } = leadingAssignments(context.segment.tokens);
    const hazard = rmHazard(rest)
      ?? findDeleteHazard(context.segment.text, rest)
      ?? xargsRmHazard(context.segment.text);
    if (hazard) {
      hazards.push({ ...hazard, values, scope: context.scope, cwd: context.cwd, unadoptedCd: context.unadoptedCd });
    }
  };
  for (const context of contexts) collect(context);

  const first = contexts[0] ?? { segment: { tokens: [] }, scope: new Map(), cwd: cwd || process.cwd(), unadoptedCd: [] };
  const { values, rest } = leadingAssignments(first.segment.tokens);
  const apiHazard = sourceApiHazard(rest, command, first.cwd);
  if (apiHazard) hazards.push({ ...apiHazard, values, scope: first.scope, cwd: first.cwd, unadoptedCd: first.unadoptedCd });

  // 替换体内部的删除：外层只看到一个词，必须递归。`mktemp` 本身不是危害，会被 rmHazard 略过。
  for (const body of substitutionBodies(stripped)) {
    for (const context of buildContexts(splitSegments(body), first.cwd)) collect(context);
  }
  return hazards;
}

// heredoc 正文是喂给命令的数据，不是要执行的命令。提交信息、文档、脚本内容里提到删除命令的字样曾被当成真的删除拦下——这是按文本形态而非语义判定。
// 例外：正文喂给 shell 时它确实是代码，保留扫描。
// 解释型删除（rmtree 之类）不走这条路径，它扫的是原始命令，因此 heredoc 里的 Python/JS 源码仍然被检查。
function stripHeredocBodies(command) {
  if (!command.includes('<<')) return command;
  const kept = [];
  let pending = [];
  let active = null;
  for (const line of command.split('\n')) {
    if (active) {
      if (line.trim() === active.delimiter) {
        kept.push(line);
        active = pending.shift() ?? null;
        continue;
      }
      if (!active.strip) kept.push(line);
      continue;
    }
    kept.push(line);
    const delimiters = [];
    HEREDOC_OPERATOR.lastIndex = 0;
    let match = HEREDOC_OPERATOR.exec(line);
    while (match !== null) {
      delimiters.push(match[2] ?? match[3]);
      match = HEREDOC_OPERATOR.exec(line);
    }
    if (delimiters.length > 0) {
      const receiver = commandName(line.trim().split(/\s+/)[0] ?? '');
      const strip = !SHELL_RECEIVERS.has(receiver);
      pending = delimiters.map((delimiter) => ({ delimiter, strip }));
      active = pending.shift() ?? null;
    }
  }
  return kept.join('\n');
}

// ---------------------------------------------------------------------------
// 目标解析
// ---------------------------------------------------------------------------

// 每个目标解析成一条 entry：
//   { path }            —— 能叫出绝对路径
//   { insideOnly: dir } —— 叫不出名字，但可证落在 dir 之内（mktemp 结果、通配展开）
//   { unresolved, why } —— 解析不出，附上说不清的原因（供 P 的分诊使用）
//
// Y：包含关系的论证只在「占位符／通配之后不再穿过别的路径分量」时成立。`$W/../../home/x` 与 `/tmp/link/*/sub` 都能从一个前缀在放行面内的地方逃出去，所以这两种一律 fail-closed。
function resolveTargetEntries(hazard) {
  if (hazard.targets === null) return null;
  const entries = [];
  for (const target of hazard.targets) {
    const expanded = expandToken(target, hazard.scope ?? new Map());
    if (expanded.kind === 'unknown') {
      entries.push({ unresolved: target, why: /[`]|\$\(/.test(target) ? 'substitution' : 'variable' });
      continue;
    }
    if (expanded.kind === 'temp') {
      // mktemp 造出来的是真目录，穿过它本身是安全的；`..` 则会把路径带出 base。
      if (DOTDOT.test(expanded.suffix)) {
        entries.push({ unresolved: target, why: 'escaping-suffix' });
        continue;
      }
      entries.push({ insideOnly: expanded.base, unresolved: target, why: 'mktemp' });
      continue;
    }
    const literal = expanded.value;
    if (!UNRESOLVABLE.test(literal)) {
      entries.push({ path: realResolve(resolve(hazard.cwd, literal)) });
      continue;
    }
    if (GLOB_ONLY.test(literal) && GLOB_CHARS.test(literal)) {
      const firstGlob = literal.search(GLOB_CHARS);
      const cut = literal.lastIndexOf('/', firstGlob);
      const parent = cut < 0 ? '.' : literal.slice(0, cut) || '/';
      const remainder = cut < 0 ? literal : literal.slice(cut + 1);
      // 通配之后若还有路径分量，就要穿过匹配到的条目——那可能是指向别处的符号链接。
      if (!GLOB_CHARS.test(parent) && !remainder.includes('/')) {
        entries.push({ insideOnly: realResolveDir(resolve(hazard.cwd, parent)), unresolved: target, why: 'glob' });
        continue;
      }
      entries.push({ unresolved: target, why: 'glob-traversal' });
      continue;
    }
    entries.push({ unresolved: target, why: 'glob' });
  }
  return entries.length > 0 ? entries : null;
}

// 与旧签名兼容：只在每个目标都能叫出绝对路径时给出列表。
function resolveTargets(targets, cwd, scope) {
  const entries = resolveTargetEntries({ targets, cwd: cwd || process.cwd(), scope: scope ?? new Map() });
  if (entries === null) return null;
  if (entries.some((entry) => entry.path === undefined)) return null;
  return entries.map((entry) => entry.path);
}

// H/L/O：目标全部可证落在放行根的真子路径下时，直接放行。
//
// mktemp 与 glob 的包含判据**故意不同**，这不是补丁而是语义差别：`$(mktemp -d)` 产出的是模板父目录下的**一个**新目录，父目录取放行根本身也仍然落在真子路径里；而 glob 命中的是父目录下的**全部**条目，父目录若正是放行根，`rm -rf /tmp/*` 就等价于清空整个临时根——那会扫掉别的会话与别的 job 的暂存。所以 glob 要求父目录**严格位于**放行根之内。
function insideAllowance(hazard) {
  const entries = resolveTargetEntries(hazard);
  if (entries === null) return false;
  return entries.every((entry) => {
    if (entry.path !== undefined) return isInsideAllowedRoot(entry.path);
    if (entry.insideOnly === undefined) return false;
    return entry.why === 'glob' ? isInsideAllowedRoot(entry.insideOnly) : containsOnlyAllowed(entry.insideOnly);
  });
}

function validReason(reason) {
  if (typeof reason !== 'string') return false;
  // 只排除控制字符（换行、NUL 之类会让理由在日志与转录里错位），字符集本身不设限。
  if (/[\u0000-\u001f]/.test(reason)) return false;
  return reason.trim().length >= 6;
}

function loadManifest(path, cwd) {
  if (typeof path !== 'string' || path === '') return { error: '未提供 `DELETE_DISCIPLINE_MANIFEST`' };
  if (UNRESOLVABLE.test(path)) return { error: '`DELETE_DISCIPLINE_MANIFEST` 含变量或通配，必须是可直接读取的字面路径' };
  const absolute = isAbsolute(path) ? path : resolve(cwd || process.cwd(), path);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(absolute, 'utf8'));
  } catch {
    return { error: `保全清单读不到或解析失败：${absolute}` };
  }
  if (manifest?.schema_version !== 1) return { error: '保全清单缺少 `"schema_version": 1`' };
  if (!Array.isArray(manifest.targets) || manifest.targets.length === 0 || manifest.targets.some((value) => typeof value !== 'string' || value === '')) {
    return { error: '保全清单的 `targets` 必须是非空字符串数组' };
  }
  if (!Array.isArray(manifest.preserved) || manifest.preserved.some((value) => typeof value !== 'string' || value === '')) {
    return { error: '保全清单的 `preserved` 必须是字符串数组' };
  }
  if (manifest.preserved.length === 0 && manifest.nothing_to_preserve !== true) {
    return { error: '`preserved` 为空时必须显式写 `"nothing_to_preserve": true`——空数组只说明没填，不说明确实无物可保' };
  }
  if ('allow_unenumerated_targets' in manifest && typeof manifest.allow_unenumerated_targets !== 'boolean') {
    return { error: '`allow_unenumerated_targets` 必须是布尔值' };
  }
  return { manifest };
}

function manifestCovers(manifest, hazard) {
  const hazardTargets = resolveTargets(hazard.targets, hazard.cwd, hazard.scope);
  // 目标不可枚举（管道上游、源码内部、变量展开、通配）——只能靠显式承认换取放行。
  if (hazardTargets === null) {
    return manifest.allow_unenumerated_targets === true
      ? { ok: true }
      : { error: `本次删除的目标无法静态枚举（${hazard.kind}）。若确实如此，在清单里显式写 \`"allow_unenumerated_targets": true\`；否则把目标写成字面路径` };
  }
  const declared = new Set();
  for (const target of manifest.targets) {
    if (!isAbsolute(target) || UNRESOLVABLE.test(target)) {
      return { error: `保全清单的 targets 必须逐条是绝对路径字面量，不接受通配、变量或相对路径：${target}` };
    }
    declared.add(realResolve(resolve(target)));
  }
  const uncovered = hazardTargets.filter((target) => !declared.has(target));
  if (uncovered.length > 0) return { error: `保全清单未覆盖这些目标：${uncovered.join('、')}` };
  return { ok: true };
}

function escapeVerdict(hazard, command) {
  const values = hazard.values;
  const problems = [];
  if (values.get('DELETE_DISCIPLINE_OK') !== '1') problems.push('缺少 `DELETE_DISCIPLINE_OK=1`');
  if (!validReason(values.get('DELETE_DISCIPLINE_REASON'))) {
    problems.push('`DELETE_DISCIPLINE_REASON` 缺失或过短（去掉首尾空白后至少 6 个字符，散文与中文都可以）');
  }
  const loaded = loadManifest(values.get('DELETE_DISCIPLINE_MANIFEST'), hazard.cwd);
  if (loaded.error) {
    problems.push(loaded.error);
  } else {
    const covers = manifestCovers(loaded.manifest, hazard);
    if (covers.error) problems.push(covers.error);
  }
  if (problems.length === 0) return { allowed: true };

  // F：变量出现在命令里却没作用于这条删除命令，是最容易踩且最难自查的一种。
  if (values.size === 0 && /DELETE_DISCIPLINE_(OK|MANIFEST|REASON)/.test(command)) {
    problems.unshift('命令里出现了 `DELETE_DISCIPLINE_*`，但它们没有作用于这条删除命令：三个赋值必须写在删除命令自身的最前面，同一条简单命令内；`export` 写在前一行、或写在 `;`、`&&`、管道之前都不算数');
  }
  return { allowed: false, problems };
}

// ---------------------------------------------------------------------------
// P：分诊与出路
// ---------------------------------------------------------------------------

const HAZARD_LABEL = {
  'recursive-rm': '递归或批量 rm',
  'git-rm': 'git rm（会连磁盘文件一并删除）',
  'find-delete': 'find -delete',
  'xargs-rm': 'xargs rm（目标来自管道上游）',
  'recursive-api': '脚本内的递归删除 API',
};

const MANIFEST_ROUTE = '确实要删且目标就在放行面之外：先枚举目标、把有保存价值的产物迁出，再创建 JSON 保全清单 `{"schema_version":1,"targets":["<绝对路径>"],"preserved":["<保住了什么>"]}`，并在**同一条简单命令**的最前面同时给出 `DELETE_DISCIPLINE_OK=1`、`DELETE_DISCIPLINE_MANIFEST=<清单>` 与 `DELETE_DISCIPLINE_REASON=<原因>`';

const JOB_TMP = /\/\.claude\/jobs\/[^/]+\/tmp(\/|$)/;
const JOB_TMP_NOTE = '`~/.claude/jobs/<id>/tmp` 名字叫 tmp，装的却是快照补丁与 ledger 备份，**刻意**不在放行面内——写成字面绝对路径也不会放行';

// 说清「为什么这个目标不在放行面内」，并给出针对该形态的最便宜出路。
// 顺序即成本序：能改写命令解决的排在前面，保全清单流程永远排最后。
function diagnose(hazard) {
  const entries = resolveTargetEntries(hazard);
  const routes = [];
  const findings = [];

  // AB：`cd` 没被采纳时，相对路径是按会话目录解析的。不说这一句，模型会看到一条自己从没写过、磁盘上也不存在的绝对路径，无从与命令对上。
  const skipped = hazard.unadoptedCd ?? [];
  if (skipped.length > 0) {
    findings.push(`命令里的 \`cd ${skipped[0].operand}\` 护栏没有采纳（${skipped[0].why}），所以下面的相对路径是按会话目录 ${hazard.cwd} 推出来的，不是你写的绝对路径`);
  }

  if (entries === null) {
    if (hazard.kind === 'recursive-api') {
      const origin = hazard.origin;
      findings.push(origin
        ? `触发点是 ${origin.where} 第 ${origin.line} 行的 \`${origin.snippet}\`——护栏无法静态得知它会删掉什么`
        : '脚本内部的递归删除，目标写在源码里，护栏无法静态枚举');
      routes.push('若它删的只是脚本自己创建的临时夹具，把删除目标改成 `tempfile`／`mktemp` 产生的路径最直接；护栏对临时根内的删除本来就放行');
      routes.push('若确实无法枚举，在清单里显式写 `"allow_unenumerated_targets": true`');
    } else {
      findings.push(`目标来自管道上游或命令内部，护栏拿不到目标清单（${hazard.kind}）`);
      routes.push('把目标改写成字面路径逐条列出——护栏能解析的目标才可能落进放行面');
      routes.push('若确实无法枚举，在清单里显式写 `"allow_unenumerated_targets": true`');
    }
    return { findings, routes };
  }

  const label = (list) => list.map((entry) => `\`${entry.unresolved}\``).join('、');
  const unresolved = entries.filter((entry) => entry.path === undefined && entry.insideOnly === undefined);
  const pick = (why) => unresolved.filter((entry) => entry.why === why);

  const vars = pick('variable');
  if (vars.length > 0) {
    // AB：路径解析不出来的时候，护栏恰恰不知道路径有没有问题，不能断言「不是路径本身有问题」。
    findings.push(`${label(vars)} 是变量，它的值不是在本条命令里用字面量赋的，护栏解析不出实际路径，因此无法判断它落在哪里`);
    routes.push('把这些目标写成字面绝对路径，或在同一条命令里用字面量给变量赋值（`W=/tmp/x; rm -rf "$W"` 这种形式护栏已能解析）');
    if (vars.some((entry) => /CLAUDE_JOB_DIR|\/jobs\//.test(entry.unresolved))) {
      findings.push(`这个变量看起来指向会话的 job 暂存区，那么请注意：${JOB_TMP_NOTE}`);
      routes.push('这类一次性产物直接建到 `/tmp` 下，护栏对那里的删除不设任何流程');
    }
  }

  const subs = pick('substitution');
  if (subs.length > 0) {
    findings.push(`${label(subs)} 的值来自命令替换，静态解析不出`);
    routes.push('`$(mktemp -d …)` 护栏已能识别；其他命令替换请改写成字面路径');
  }

  const escaping = pick('escaping-suffix');
  if (escaping.length > 0) {
    findings.push(`${label(escaping)} 在临时目录占位符之后带了 \`..\`，最终路径可能落到放行面之外，护栏无法证明它没有`);
    routes.push('把目标写成不含 `..` 的路径');
  }

  const traversal = pick('glob-traversal');
  if (traversal.length > 0) {
    findings.push(`${label(traversal)} 的通配之后还要穿过别的路径分量——匹配到的可能是指向别处的符号链接，护栏无法证明展开结果都还在原地`);
    routes.push('把通配放在路径的最后一段，或把匹配到的条目逐条列出');
  }

  const badGlob = pick('glob');
  if (badGlob.length > 0) {
    findings.push(`${label(badGlob)} 含通配，且它的父目录本身也无法静态解析`);
    routes.push('把匹配到的文件逐条列出');
  }

  // 父目录／base 已知但不在放行面内。glob 与 mktemp 分开说——两者的判据本就不同（见 insideAllowance）。
  const bounded = entries.filter((entry) => entry.insideOnly !== undefined);
  const roots = new Set(allowedRoots());
  const globAtRoot = bounded.filter((entry) => entry.why === 'glob' && roots.has(entry.insideOnly));
  const globOutside = bounded.filter((entry) => entry.why === 'glob' && !roots.has(entry.insideOnly) && !isInsideAllowedRoot(entry.insideOnly));
  const tempOutside = bounded.filter((entry) => entry.why !== 'glob' && !containsOnlyAllowed(entry.insideOnly));

  if (globAtRoot.length > 0) {
    findings.push(`${label(globAtRoot)} 的父目录正是放行根 ${globAtRoot.map((entry) => entry.insideOnly).join('、')} 本身。放行面覆盖的是它的**真子路径**，而这条通配命中的是它下面的全部条目——等于清空整个临时根，会连别的会话与别的 job 的暂存一并扫掉`);
    routes.push('把要删的那几项逐条列出，或先建一个自己的子目录再整个删掉它');
  }
  if (globOutside.length > 0) {
    findings.push(`${label(globOutside)} 的父目录 ${globOutside.map((entry) => entry.insideOnly).join('、')} 不在任何放行根内`);
    routes.push('把匹配到的文件逐条列出');
  }
  if (tempOutside.length > 0) {
    const bases = tempOutside.map((entry) => entry.insideOnly);
    findings.push(`${label(tempOutside)} 可证落在 ${bases.join('、')} 之内，但该目录不属于放行根`);
    if (bases.some((base) => JOB_TMP.test(base))) findings.push(JOB_TMP_NOTE);
    routes.push('把 `mktemp` 的模板改到 `/tmp` 下，产物就落进放行面，清理无需任何流程');
  }

  const named = entries.filter((entry) => entry.path !== undefined && !isInsideAllowedRoot(entry.path));
  const isRoot = named.filter((entry) => roots.has(entry.path));
  const beyond = named.filter((entry) => !roots.has(entry.path));
  if (isRoot.length > 0) {
    findings.push(`${isRoot.map((entry) => entry.path).join('、')} 是放行根本身，不是它的真子路径——清空整个临时根会连别的会话与别的 job 的暂存一并扫掉`);
  }
  if (beyond.length > 0) {
    findings.push(`${beyond.map((entry) => entry.path).join('、')} 不在任何放行根内，是真正需要走纪律流程的目标`);
    if (beyond.some((entry) => JOB_TMP.test(entry.path))) findings.push(`其中 ${JOB_TMP_NOTE}`);
  }
  return { findings, routes };
}

export function evaluateDeleteDiscipline(payload) {
  const command = payload?.tool_input?.command;
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : '';
  if (typeof command !== 'string' || command === '') return null;

  for (const hazard of extractHazards(command, cwd)) {
    if (insideAllowance(hazard)) continue;
    const verdict = escapeVerdict(hazard, command);
    if (verdict.allowed) continue;

    const { findings, routes } = diagnose(hazard);
    const lines = [`⛔ 删除操作护栏：拦下一次${HAZARD_LABEL[hazard.kind] ?? hazard.kind}。`];
    if (findings.length > 0) lines.push(`判定依据：${findings.join('；')}。`);

    // AB：已经在走纪律的模型，它唯一需要的那句是「这次哪一项没通过」。把它排在配方后面，等于让它先读一遍自己刚照做过的东西。
    // 反过来，三件套一个都没给时这一段固定是那三句，与下面的清单出路完全重复，整段省略。
    const attempted = hazard.values.size > 0 || /DELETE_DISCIPLINE_(OK|MANIFEST|REASON)/.test(command);
    if (attempted) lines.push(`本次未通过的前置条件：${verdict.problems.join('；')}。`);

    const ordered = [...routes, MANIFEST_ROUTE];
    lines.push(`出路（从便宜到贵）：${ordered.map((route, index) => `${index + 1}) ${route}`).join('；')}。`);
    lines.push(`放行面参考：目标可证落在 ${allowedRoots().join('、')} 的真子路径内时无需任何流程，直接放行；变量、\`cd\`、\`$(mktemp -d)\` 与通配的父目录护栏都会解析。`);
    return lines.join('\n');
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
  const message = evaluateDeleteDiscipline(payload);
  if (message) {
    process.stderr.write(`${message}\n`);
    process.exit(2);
  }
  process.exit(0);
}
