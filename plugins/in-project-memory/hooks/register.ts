import type { EngineInterface, FsStat, Register } from 'claude-code'

/**
 * in-project-memory：项目级自动记忆归项目所有，放在 <项目>/.claude/memory。
 *
 * 每次会话启动（session.start）：
 *   1. 项目根 = 启动目录所在 git 仓库的规范根（linked worktree 映射到主工作树），不在 git 里就是启动目录本身。这与 Claude Code 给默认记忆目录取 key 的方式一致，所以各 worktree 仍共用一份记忆。
 *   2. 确保 <启动目录>/.claude/settings.local.json 把 autoMemoryDirectory 设成 <项目根>/.claude/memory：这是官方用来挪动自动记忆的设置。
 *   3. 把默认目录（<配置目录>/projects/<key>/memory）里剩下的一切搬过去。同名且字节相同：丢掉搬来的那份。同名不同内容（MEMORY.md 也算）：两份都留，搬来的改名为 <stem>.merged-<yyyymmdd-hhmmss><ext>。
 *   4. 默认目录空了就删掉它。
 * 先写设置再搬：设置写不进去时，记忆仍留在 Claude Code 还在读的地方。
 *
 * 为什么用设置而不用目录链接：经链接写入会落进项目的 .claude/ 目录，那是受保护路径，bypassPermissions 以外的模式下每次写记忆都要确认；自动记忆目录本身不受这条保护。
 *
 * 以下情形什么也不做：启动目录在仓库里却不是它的根（worktree 的根也算根）；项目根是用户主目录；项目或本地设置已把 autoMemoryDirectory 设成别的值；设了 CLAUDE_COWORK_MEMORY_PATH_OVERRIDE；默认目录是个链接。
 *
 * key 的推导与 Claude Code 2.1.319 的记忆目录解析一致：规范 git 根，非 [a-zA-Z0-9] 字符一律换成 '-'，超过 200 字符截断并接 36 进制哈希；尊重 CLAUDE_CONFIG_DIR 与 CLAUDE_CODE_PROJECT_DIR_NAME。Claude Code 改了项目目录的命名方式时要回来核对。
 *
 * 性能：判断全在进程内经 $ 完成，平常的启动（设置已在、默认目录已不存在）只有几次 stat 与读设置，不起任何进程。
 * 只有真要动文件时才起一次系统自带的 shell，把改名、删除这几个原子操作一次做完（$.fs 没有改名与删除）：POSIX 上是 /bin/sh，Windows 上是 powershell.exe。不依赖 bun、node 或 Git Bash。
 *
 * 汇报：有改动或出错时，给人一行 $.ui.log，并经 prompt.compose 给模型补一段本会话的说明；平常什么也不说。永不阻塞会话。
 */

const SETTING = 'autoMemoryDirectory'
const MAX_KEY_LENGTH = 200
const TAG = '[project-memory]'

// ---- 路径：hooks 模块里没有 node:path，自己按平台处理。所有输入都是 Claude Code 或环境给的绝对路径。

type Style = { readonly win: boolean; readonly sep: '/' | '\\' }
const POSIX: Style = { win: false, sep: '/' }
const WIN: Style = { win: true, sep: '\\' }
const styleOf = (p: string): Style => (/^[A-Za-z]:[\\/]|^\\\\/.test(p) ? WIN : POSIX)

function rootOf(p: string, s: Style): string {
  if (!s.win) return p.startsWith('/') ? '/' : ''
  const drive = /^([A-Za-z]:)[\\/]/.exec(p)
  if (drive) return `${drive[1]}\\`
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(p)
  return unc ? `\\\\${unc[1]}\\${unc[2]}\\` : ''
}

function normalize(p: string, s: Style): string {
  const root = rootOf(p, s)
  const parts: string[] = []
  for (const seg of p.slice(root.length).split(s.win ? /[\\/]+/ : /\/+/)) {
    if (seg === '' || seg === '.') continue
    if (seg !== '..') parts.push(seg)
    else if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
    else if (root === '') parts.push('..')
  }
  return root + parts.join(s.sep)
}

const isAbsolute = (p: string, s: Style): boolean => rootOf(p, s) !== ''
const join = (s: Style, ...segs: string[]): string => normalize(segs.join(s.sep), s)
const resolve = (s: Style, base: string, p: string): string => (isAbsolute(p, s) ? normalize(p, s) : join(s, base, p))
const dirname = (p: string, s: Style): string => join(s, p, '..')
const basename = (p: string, s: Style): string => normalize(p, s).slice(rootOf(p, s).length).split(s.sep).pop() ?? ''
const fold = (p: string, s: Style): string => (s.win ? normalize(p, s).toLowerCase() : normalize(p, s))
const samePath = (a: string, b: string, s: Style): boolean => fold(a, s) === fold(b, s)

function expandHome(p: string, home: string | undefined, s: Style): string {
  if (home === undefined) return p
  if (p === '~') return home
  return p.startsWith('~/') || (s.win && p.startsWith('~\\')) ? join(s, home, p.slice(2)) : p
}

// ---- 与 Claude Code 一致的项目目录名：非字母数字一律换成 '-'；过长的截断，并接上 32 位字符串哈希的 36 进制。

function hashKey(text: string): string {
  let h = 0
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0
  return Math.abs(h).toString(36)
}

function sanitizeKey(projectPath: string): string {
  const key = projectPath.replace(/[^a-zA-Z0-9]/g, '-')
  return key.length <= MAX_KEY_LENGTH ? key : `${key.slice(0, MAX_KEY_LENGTH)}-${hashKey(projectPath)}`
}

// ---- 经 $ 的文件系统查询。

async function statOrNull($: EngineInterface, p: string): Promise<FsStat | null> {
  try {
    return await $.fs.stat(p)
  } catch {
    return null
  }
}

type GitRoot = { dir: string; dotGitIsFile: boolean }

/**
 * 启动目录及其祖先里最近的、含 .git（目录或文件）的那个；不在 git 里则为 null。
 * 最常见的是就在仓库根启动，先只看启动目录；不是，再把所有祖先一次并发 stat，免得逐级往返。
 */
async function findGitRoot($: EngineInterface, start: string, s: Style): Promise<GitRoot | null> {
  const probe = async (dir: string): Promise<GitRoot | null> => {
    const st = await statOrNull($, join(s, dir, '.git'))
    return st !== null && (st.kind === 'dir' || st.kind === 'file') ? { dir, dotGitIsFile: st.kind === 'file' } : null
  }
  const here = await probe(start)
  if (here !== null) return here
  const ancestors: string[] = []
  for (let dir = start, parent = dirname(dir, s); parent !== dir; dir = parent, parent = dirname(dir, s)) ancestors.push(parent)
  return (await Promise.all(ancestors.map(probe))).find((r) => r !== null) ?? null
}

/** linked worktree 的 .git 文件指向 <主>/.git/worktrees/<名>，其中的 commondir 指回 <主>/.git。子模块没有 commondir，仍是自己的根。 */
async function canonicalGitRoot($: EngineInterface, { dir: gitRoot, dotGitIsFile }: GitRoot, s: Style): Promise<string> {
  if (!dotGitIsFile) return gitRoot
  const dotGit = join(s, gitRoot, '.git')
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(await $.fs.read(dotGit))
    if (!match?.[1]) return gitRoot
    const gitDir = resolve(s, gitRoot, match[1])
    const common = resolve(s, gitDir, (await $.fs.read(join(s, gitDir, 'commondir'))).trim())
    return basename(common, s) === '.git' ? dirname(common, s) : gitRoot
  } catch {
    return gitRoot
  }
}

type Settings = { data: Record<string, unknown> | null } | { error: string }

/** 可读的 JSON 对象答 { data }，文件不存在答 { data: null }，其余答 { error }。 */
async function readSettings($: EngineInterface, file: string): Promise<Settings> {
  if (!(await $.fs.exists(file))) return { data: null }
  let text: string
  try {
    text = await $.fs.read(file)
  } catch (err) {
    return { error: `${file}: ${messageOf(err)}` }
  }
  try {
    const data: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) return { data: data as Record<string, unknown> }
    return { error: `${file}: not a JSON object` }
  } catch (err) {
    return { error: `${file}: ${messageOf(err)}` }
  }
}

async function sameBytes($: EngineInterface, a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([$.fs.read(a, { as: 'bytes' }), $.fs.read(b, { as: 'bytes' })])
    return x.base64 === y.base64
  } catch {
    return false // 读不了（如超过 4 MiB）就当作不同：两份都留，什么也不丢。
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function timestamp(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

// ---- 要交给 shell 的原子操作。顺序即执行顺序；replace 失败时后面一律不做。

type Op =
  | { op: 'replace'; src: string; dest: string } // 覆盖式改名：原子地换掉设置文件
  | { op: 'mkdir'; path: string } // 连同父目录建好；已存在不算错
  | { op: 'mv'; src: string; dest: string } // 改名或跨卷移动，目标已存在则整批中止
  | { op: 'rm'; path: string }
  | { op: 'rmdir'; path: string } // 删空目录；非空不算错，记作 leftover

type Merge = { moved: string[]; deduped: string[]; renamed: [string, string][]; ops: Op[] }

/** 把 fromDir 的每一项搬进 toDir 的计划：从不覆盖，与 toDir 已有内容不同的从不丢。 */
async function planMerge($: EngineInterface, fromDir: string, toDir: string, now: Date, s: Style): Promise<Merge> {
  const merge: Merge = { moved: [], deduped: [], renamed: [], ops: [] }
  const stamp = timestamp(now)
  const key = (name: string): string => (s.win ? name.toLowerCase() : name)
  const planned = new Set<string>() // 本批已占用的目标名
  const isFree = async (name: string): Promise<boolean> => !planned.has(key(name)) && (await statOrNull($, join(s, toDir, name))) === null
  const entries = [...(await $.fs.list(fromDir))].sort((a, b) => a.name.localeCompare(b.name))
  // 项目里可能还没有 .claude/memory（如 worktree 的主工作树）：搬之前建好。
  if (entries.length > 0) merge.ops.push({ op: 'mkdir', path: toDir })
  for (const entry of entries) {
    const src = join(s, fromDir, entry.name)
    const dest = join(s, toDir, entry.name)
    const destStat = planned.has(key(entry.name)) ? 'planned' : await statOrNull($, dest)
    if (destStat === null) {
      merge.ops.push({ op: 'mv', src, dest })
      merge.moved.push(entry.name)
      planned.add(key(entry.name))
      continue
    }
    if (destStat !== 'planned' && entry.kind === 'file' && destStat.kind === 'file' && !destStat.isLink && destStat.size === entry.size && (await sameBytes($, src, dest))) {
      merge.ops.push({ op: 'rm', path: src })
      merge.deduped.push(entry.name)
      continue
    }
    const dot = entry.name.lastIndexOf('.')
    const [stem, ext] = dot > 0 ? [entry.name.slice(0, dot), entry.name.slice(dot)] : [entry.name, '']
    let renamed = `${stem}.merged-${stamp}${ext}`
    for (let i = 2; !(await isFree(renamed)); i++) renamed = `${stem}.merged-${stamp}-${i}${ext}`
    merge.ops.push({ op: 'mv', src, dest: join(s, toDir, renamed) })
    merge.renamed.push([entry.name, renamed])
    planned.add(key(renamed))
  }
  // 还开着、仍写旧路径的会话可能刚又写进一个文件：目录非空就留着，下次启动再并。
  merge.ops.push({ op: 'rmdir', path: fromDir })
  return merge
}

// POSIX：操作作为参数逐个传入，不经任何引号拼接。
const SH_SCRIPT = `
while [ "$#" -gt 0 ]; do
  case "$1" in
    replace) mv -f -- "$2" "$3" || { rm -f -- "$2"; exit 10; }; shift 3 ;;
    mkdir) mkdir -p -- "$2" || exit 14; shift 2 ;;
    mv) if [ -e "$3" ] || [ -L "$3" ]; then echo "refusing to overwrite $3" >&2; exit 11; fi; mv -- "$2" "$3" || exit 12; shift 3 ;;
    rm) rm -f -- "$2" || exit 13; shift 2 ;;
    rmdir) rmdir -- "$2" 2>/dev/null || echo leftover; shift 2 ;;
    *) echo "unknown op $1" >&2; exit 2 ;;
  esac
done
`

// Windows：PowerShell 5.1 人人都有，但它的 cmdlet 会触发模块自动加载（「Preparing modules for first use」），一次能多出数秒。
// 所以只调 .NET 的文件 API，开销接近 PowerShell 的裸启动；只有跨卷移动目录这种罕见情形才退回 Copy-Item。
// 脚本经 -Command 以参数传入，不用 -EncodedCommand（安全软件对它格外警惕）。全文只用单引号字符串、不含双引号，Windows 命令行的引号规则碰不到它；
// 每个操作是一行 Op 调用，路径作单引号字面量，其中的单引号（含 PowerShell 也当单引号的弯引号）加倍转义。
const PS_PRELUDE = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
function Op([string]$k, [string]$a, [string]$b) {
  switch ($k) {
    'replace' { try { if ([IO.File]::Exists($b)) { [IO.File]::Replace($a, $b, [NullString]::Value) } else { [IO.File]::Move($a, $b) } } catch { if ([IO.File]::Exists($a)) { [IO.File]::Delete($a) }; throw } }
    'mkdir' { [void][IO.Directory]::CreateDirectory($a) }
    'mv' {
      if ([IO.File]::Exists($b) -or [IO.Directory]::Exists($b)) { throw ('refusing to overwrite ' + $b) }
      if ([IO.Directory]::Exists($a)) { try { [IO.Directory]::Move($a, $b) } catch { Copy-Item -LiteralPath $a -Destination $b -Recurse; Remove-Item -LiteralPath $a -Recurse -Force } }
      else { [IO.File]::Move($a, $b) }
    }
    'rm' { [IO.File]::Delete($a) }
    'rmdir' { try { [IO.Directory]::Delete($a) } catch { 'leftover' } }
  }
}
`
const argsOf = (o: Op): string[] => ('path' in o ? [o.op, o.path] : [o.op, o.src, o.dest])
const psQuote = (text: string): string => `'${text.replace(/['‘’‚‛]/g, '$&$&')}'`
const psScript = (ops: readonly Op[]): string =>
  `${PS_PRELUDE}try {\n${ops.map((o) => `Op ${argsOf(o).map(psQuote).join(' ')}`).join('\n')}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\n`

/** 一次起一个 shell 执行全部操作；答目录是否有残留，失败时抛出。 */
async function runOps($: EngineInterface, ops: readonly Op[], s: Style): Promise<{ leftover: boolean }> {
  const argv = s.win
    ? ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript(ops)]
    : ['/bin/sh', '-c', SH_SCRIPT, 'in-project-memory', ...ops.flatMap(argsOf)]
  const r = await $.process.run(argv, { timeoutMs: 60_000 })
  if (r.exitCode !== 0) throw new Error(`${s.win ? 'powershell' : 'sh'} exited ${r.exitCode}: ${(r.stderr || r.stdout).trim().slice(0, 400)}`)
  return { leftover: /^leftover$/m.test(r.stdout) }
}

// ---- 主流程。

type Report = { user: string; model: string }

async function migrate($: EngineInterface, launchDir: string): Promise<Report | null> {
  const s = styleOf(launchDir)
  const launch = normalize(launchDir, s)
  // 互不依赖的查询一律并发：每个 $ 调用都要跨一次 worker，串着走就是一次次往返。
  const [override, userProfile, homeEnv, configEnv, dirNameEnv, gitRoot] = await Promise.all([
    $.env.get('CLAUDE_COWORK_MEMORY_PATH_OVERRIDE'),
    s.win ? $.env.get('USERPROFILE') : undefined,
    $.env.get('HOME'),
    $.env.get('CLAUDE_CONFIG_DIR'),
    $.env.get('CLAUDE_CODE_PROJECT_DIR_NAME'),
    findGitRoot($, launch, s),
  ])
  if (override) return null
  if (gitRoot !== null && !samePath(gitRoot.dir, launch, s)) return null
  const projectRoot = gitRoot === null ? launch : await canonicalGitRoot($, gitRoot, s)
  const homeRaw = userProfile ?? homeEnv
  const home = homeRaw ? normalize(homeRaw, s) : undefined
  if (home !== undefined && (samePath(projectRoot, home, s) || samePath(launch, home, s))) return null

  const target = join(s, projectRoot, '.claude', 'memory')
  const localFile = join(s, launch, '.claude', 'settings.local.json')
  const configDir = configEnv ? resolve(s, launch, expandHome(configEnv, home, s)) : home !== undefined ? join(s, home, '.claude') : undefined
  if (configDir === undefined) return null
  const oldDir = join(s, configDir, 'projects', dirNameEnv || sanitizeKey(projectRoot.normalize('NFC')), 'memory')

  const [project, local, oldStat] = await Promise.all([readSettings($, join(s, launch, '.claude', 'settings.json')), readSettings($, localFile), statOrNull($, oldDir)])
  if ('data' in project && project.data?.[SETTING] !== undefined) return null
  if ('error' in local) {
    return {
      user: `${TAG} skipped: cannot parse ${local.error}`,
      model: `The in-project-memory plugin could not read ${localFile}, so it left auto memory where it is. Mention this to the user if memory location matters.`,
    }
  }
  const current = local.data?.[SETTING]
  if (current !== undefined && (typeof current !== 'string' || !samePath(expandHome(current, home, s), target, s))) return null

  const ops: Op[] = []
  const notes: string[] = []
  if (current === undefined) {
    // 先写到同目录的临时文件，再由 shell 覆盖式改名：设置文件要么是旧的，要么是完整的新的。
    const tmp = `${localFile}.${crypto.randomUUID()}.tmp`
    await $.fs.write(tmp, `${JSON.stringify({ ...(local.data ?? {}), [SETTING]: target }, null, 2)}\n`)
    ops.push({ op: 'replace', src: tmp, dest: localFile })
    notes.push(`set ${SETTING} in ${localFile}`)
  }
  const merge = oldStat?.kind === 'dir' && !oldStat.isLink ? await planMerge($, oldDir, target, new Date(await $.clock.now()), s) : null
  if (merge) ops.push(...merge.ops)
  if (ops.length === 0) return null

  const { leftover } = await runOps($, ops, s)
  if (merge) {
    const parts: string[] = []
    if (merge.moved.length) parts.push(`moved ${merge.moved.length}`)
    if (merge.deduped.length) parts.push(`dropped ${merge.deduped.length} identical`)
    if (merge.renamed.length) parts.push(`renamed ${merge.renamed.length} on collision (${merge.renamed.map(([a, b]) => `${a} -> ${b}`).join(', ')})`)
    if (leftover) parts.push('old directory not empty yet, will retry next launch')
    if (parts.length) notes.push(`merged ${oldDir}: ${parts.join(', ')}`)
  }
  if (!notes.length) return null

  const model = [
    `The in-project-memory plugin moved this project's auto memory to ${target} (${SETTING} in ${localFile}).`,
    'Claude Code reads that setting at launch, so the memory directory and MEMORY.md shown in your instructions for this session may be stale: until the next launch, read and write memory files under the new directory.',
  ]
  if (merge?.renamed.length) {
    model.push(`Name collisions were kept side by side, the incoming copy renamed: ${merge.renamed.map(([a, b]) => `${a} -> ${b}`).join('; ')}. Tell the user and offer to reconcile them (merge index lines into MEMORY.md, fold duplicate memories together, delete the .merged- files); do not reconcile without asking.`)
  }
  return { user: `${TAG} ${notes.join('; ')}`, model: model.join(' ') }
}

export const register: Register = (on) => {
  /** 本会话里要告诉模型的话；有改动或出错时才有。 */
  let note: string | undefined

  on('session.start', async ($, e, next) => {
    // 与链上其余的会话启动工作并发：两者互不依赖，串着走只会把两段耗时加起来。work 自己兜住错误，从不 reject。
    const work = migrate($, e.cwd).then(
      (report) => {
        if (!report) return
        $.ui.log(report.user)
        note = report.model
      },
      (err: unknown) => {
        $.ui.log(`${TAG} failed: ${messageOf(err)}`)
        note = `The in-project-memory plugin failed (${messageOf(err)}); auto memory may be split between the default directory and the project's .claude/memory.`
      },
    )
    try {
      return await next(e)
    } finally {
      await work
    }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (note === undefined) return composed
    return { ...composed, sections: [...composed.sections, { id: 'in-project-memory:moved', text: note, scope: 'session' }] }
  })
}
