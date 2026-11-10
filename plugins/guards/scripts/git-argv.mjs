#!/usr/bin/env node
// git-argv.mjs — 把单条 shell 命令解析成结构化的 git 调用模型。
//
// 用途:git-discipline-guard 的规则从「对命令字符串跑正则」升级为「对结构化模型跑谓词」。
// 解析器统一产出 shorts / longs / positionals / afterDashDash,规则不再各自手搓短旗标簇正则。
//
// 输入契约:传入的命令字符串**应已经过上游两层规范化**——引号剥离(quoteScrubbed)与
// git 全局选项前缀剥离(git -C dir → git)。本模块只负责「段切分」与「单段 git 调用解析」。
//
// 非目标(与 guard 同):不解 shell 别名、变量展开、复杂 shell 语法。护栏定位是
// 「合作但会犯错的 agent,非对手」,够用即可。详见 docs/2026-07-13-structured-argv-parser-*。

// ── 取值短旗标表(实证 git 2.43,按子命令分表)────────────────────────────────
// 两类必须分开:
//   REQUIRED — 尖括号 <值>,必需值。若旗标在簇末尾,吃「下一个分开 token」作值。
//   OPTIONAL — 方括号 [=值],可选值。只接受粘连(-uno),绝不吃下一个分开 token。
// 同一字母跨子命令语义会翻转(-S/-u/-t/-c/-C),故绝不能用全局字母集。
export const REQUIRED_VALUE_SHORTS = {
  commit:   new Set(['F', 'm', 'c', 'C', 't']),
  add:      new Set(),
  clean:    new Set(['e']),
  checkout: new Set(['b', 'B']),
  switch:   new Set(['c', 'C']),
  restore:  new Set(['s']),
  branch:   new Set(['u']),
  stash:    new Set(['m']),
};
export const OPTIONAL_VALUE_SHORTS = {
  commit:   new Set(['S', 'u']),
  checkout: new Set(['t']),
  switch:   new Set(['t']),
  branch:   new Set(['t']),
};

// 取值长旗标(吃分开 token 作值的 --name value 形式;--name=value 无需登记)。
// 实证 git 2.43:checkout/switch 的 --create/--force-create/--orphan 吃分开 token 作分支名
// (故分支名不进 positionals,start-point 计数才准);--track 是可选值,**不吃**分开 token。
// 只登记「有拦截规则会关心其后位置参数计数」的子命令即可。
export const VALUE_LONGS = {
  commit:   new Set(['message', 'file', 'reuse-message', 'reedit-message', 'gpg-sign', 'template', 'untracked-files']),
  checkout: new Set(['create', 'force-create', 'orphan']),
  switch:   new Set(['create', 'force-create', 'orphan']),
  branch:   new Set(['set-upstream-to']),
};

// ── 段切分 ───────────────────────────────────────────────────────────────────
// 按 shell 命令分隔符 && || | & ; 换行 切段。引号已被上游 scrub 成空串,故这里直接
// 按分隔符切是安全的(不会切进引号内)。返回去空后的段数组。
//
// 反斜杠续行必须先消掉：`cmd \<换行> args` 在 shell 里是**一条**命令，若照 `\n` 切开会把同一条命令劈成两段——既让段锚正则错判，也让段级前导赋值（见 hasLeadingAssignment）找不到它本该覆盖的命令。
//
// **消掉的方式是「删掉这两个字符」，不是「替换成一个空格」（2026-08-31 修正）。** 这两者在词间续行下结果相同，只在 token 内部分岔，而分岔的方向是**漏放**：
//
//   probecmd re\<换行>set --hard   → bash 实测 argv 为 <reset> <--hard>
//
// 替换成空格会得到 `re set`，命令名变成 `re`，git 规则于是完全不触发——实测 `git re\<换行>set --hard` 曾被放行，而它与被拦的 `git reset --hard` 是同一条命令。bash 在任何位置都跨续行合并：token 中间、选项中间（`--ha\<换行>rd`），连命令名自身被切开（`prob\<换行>ecmd`）都照样解析执行。
//
// 同源缺陷已在删除护栏修过（见 delete-discipline-guard.mjs 头注释 T 条）。它的教训是：**「续行等价于空格」是脑子里的近似，不是 shell 的规则**，而近似只在常见写法下与真相重合。
export function segments(cmd) {
  if (typeof cmd !== 'string') return [];
  return cmd.replace(/\\\r?\n/g, '').split(/(?:&&|\|\||[&|;\n])/g);
}

// ── 段级前导环境赋值 ─────────────────────────────────────────────────────────
// 判断某个赋值 token(如 `GIT_DISCIPLINE_OK=1`)是否作为**该段的前导环境赋值**出现。
//
// 这正是 shell 里 `VAR=1 cmd` 的作用域:只对 cmd 生效,不对同一命令行里别的命令生效。
// 按整串匹配会把它变成全局开关——实测(2026-08-11)一个写在 `false && …` 这种**永不执行**
// 的分支里的 token,放行了同一次调用中另一条命令。
//
// 扫描规则:从段首起逐 token 看,遇到目标赋值 → true;遇到其它 `NAME=VALUE` 形态 → 继续
// (允许 `FOO=1 GIT_DISCIPLINE_OK=1 git …`);遇到第一个非赋值 token → false(它是命令名,
// 此后的同形 token 只是参数,例如 `echo GIT_DISCIPLINE_OK=1`)。
//
// 有意从严:`env GIT_DISCIPLINE_OK=1 git …` 与 `GIT_DISCIPLINE_OK=1; git …` 均不放行。
// 前者首 token 是命令名,后者是独立段——两者在文档里都不是所教的写法(「添加前缀」),
// 且从严的方向是 fail-closed。
export function hasLeadingAssignment(seg, assignment) {
  if (typeof seg !== 'string') return false;
  for (const t of seg.trim().split(/[ \t]+/)) {
    if (!t) continue;
    if (t === assignment) return true;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
    return false;
  }
  return false;
}

// ── 单段解析 ─────────────────────────────────────────────────────────────────
// 在段内定位 `git <sub>`(允许 git 出现在段内任意位置,与现有正则的段内匹配一致),
// 解析其后的 token 成结构化模型。非 git 段返回 null(引擎据此 fail-open)。
//
// 模型字段:
//   sub            子命令字符串
//   shorts         Set<char> — 展开后的短旗标字符集(取值短旗标的字符**也**加入,记录存在性)
//   longs          Map<name, true|string> — 长旗标名 → 布尔 true 或其字符串值
//   positionals    string[] — 位置参数(排除 fd 重定向残留 `2` 之类;取值旗标的值**不**进此列)
//   dashDash       boolean — 是否出现过 `--`
//   afterDashDash  string[] — `--` 之后的所有 token(pathspec)
//   raw            string — 原段文本(个别规则兜底用)
export function parseGitInvocation(seg) {
  if (typeof seg !== 'string') return null;
  const toks = seg.trim().split(/[ \t]+/).filter(Boolean);
  const gi = toks.indexOf('git');
  if (gi < 0) return null;
  const sub = toks[gi + 1];
  if (!sub || /^-/.test(sub)) return null; // git 后没有子命令(或首个是旗标)→ 非可解析 git 调用

  const reqValue = REQUIRED_VALUE_SHORTS[sub] ?? new Set();
  const optValue = OPTIONAL_VALUE_SHORTS[sub] ?? new Set();
  const longValue = VALUE_LONGS[sub] ?? new Set();

  const m = {
    sub,
    shorts: new Set(),
    longs: new Map(),
    positionals: [],
    dashDash: false,
    afterDashDash: [],
    raw: seg,
  };

  let i = gi + 2;
  while (i < toks.length) {
    const t = toks[i];

    if (m.dashDash) { m.afterDashDash.push(t); i++; continue; }

    if (t === '--') { m.dashDash = true; i++; continue; }

    if (/^--/.test(t)) {
      // 长旗标
      const eq = t.indexOf('=');
      if (eq >= 0) {
        m.longs.set(t.slice(2, eq), t.slice(eq + 1));
      } else {
        const name = t.slice(2);
        if (longValue.has(name) && i + 1 < toks.length) {
          m.longs.set(name, toks[i + 1]); // 吃下一个 token 作值
          i++;
        } else {
          m.longs.set(name, true);
        }
      }
      i++; continue;
    }

    if (/^-[A-Za-z]/.test(t)) {
      // 短旗标簇:逐字符展开
      const chars = t.slice(1);
      let ate = false; // 是否已消费了「下一个分开 token」作某取值短旗标的值
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (!/[A-Za-z]/.test(ch)) break; // 遇非字母(= 或数字):停,余下算值/杂项,丢弃
        m.shorts.add(ch); // 取值短旗标的字符也加入,记录存在性
        if (reqValue.has(ch)) {
          // 必需值:同 token 剩余是粘连值(丢);若在末尾则吃下一个分开 token(丢)
          if (j === chars.length - 1) { i++; ate = true; }
          break;
        }
        if (optValue.has(ch)) {
          // 可选值:只吃粘连(同 token 剩余),绝不吃下一个分开 token
          break;
        }
      }
      i++; continue;
    }

    // 位置参数。排除 shell 重定向(段切分只切 & | ; 换行,不切 > <,故重定向 token 会落到这里)。
    // 重定向有两种 token 化:①粘连 `2>/dev/null`/`>out.log`(算子+target 同 token);
    // ②分离 `> out.log`/`2> err`(裸算子 + 下一 token 是 target)。都必须整体剔除,否则会虚增
    // 位置参数计数、误命中按数量判定的规则(如 branch 力移 `positionals>=2`、checkout start-point)。
    if (/^\d*[<>]+$/.test(t)) { i += 2; continue; } // 裸算子:跳过算子与其 target
    if (/^\d*[<>]/.test(t)) { i++; continue; }       // 粘连算子+target:跳过整个 token
    m.positionals.push(t);
    i++; continue;
  }

  return m;
}
