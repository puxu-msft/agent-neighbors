// transcript.mjs — Claude 会话转录（projects/<slug>/<sid>.jsonl）的定位与读取。
//
// 纯 fs 读、零依赖、可注入测试。从 find-session 抽出，使「转录定位 + 转录解析」内聚成一处可复用模块。
//
// 设计要点——为何反向分块读、且默认不封顶：转录是 append-only 的 JSONL，单文件实测可达数百 MB
// （最大见过 837MB）。「当前」值（标题 / 最近输入）=最靠近文件尾的那一条。它可能随对话被反复重生
// （重生频繁时最新一条在尾部），但**经验上很多会话整段只生成一次、且位置很靠前**——实测有把唯一标题留在
// 距文件尾 40~122MB 处的真实转录。故不能用「尾部固定窗口」封顶：那会在记录靠前的大转录上漏判、把「有」
// 误报成「无」（false-clean）。所以默认反向**扫到命中或文件头为止**：
//   · 记录靠尾（重生频繁 / 小文件）→ 只读首个 64KB 块即返回，廉价；
//   · 记录靠前的大文件 → 一路反扫到那一行，成本 = 「文件尾到目标行」的距离（≤ 文件大小），
//     且分块流式、内存 O(块大小 + 最长行)，不整文件载入。
// maxBytes 仅作可选逃生阀（默认 Infinity=不封顶、保正确）；调用方明确传入才会提前止扫。
//
// UTF-8 安全：行残片（carry）一律存**原始字节**（Buffer）而非已解码字符串。多字节字符（中文每字 3 字节）
// 可能恰好跨块边界，逐块孤立 toString('utf8') 会把半个字符解成 U+FFFD。一律先 concat 字节、再对「连续
// 文件字节」整体解码；行边界 \n(0x0A) 不落在多字节序列内，故按行解码绝不劈裂字符。
import { readdirSync, statSync, openSync, readSync, closeSync, fstatSync } from 'node:fs'
import { join } from 'node:path'

const CHUNK = 64 * 1024

// 跨所有 projects 目录按 <sid>.jsonl 定位转录（worktree 的 cwd 也落到主项目 slug）。无则 null。
export function findTranscript(configDir, sid) {
  const projDir = join(configDir, 'projects')
  let names
  try { names = readdirSync(projDir) } catch { return null }
  for (const d of names) {
    const p = join(projDir, d, `${sid}.jsonl`)
    try { const st = statSync(p); return { path: p, size: st.size, mtime: st.mtimeMs } } catch { /* next */ }
  }
  return null
}

// 由文件尾向首逐「完整行」回调 fn(line)；fn 返回真即停止。文件打不开则静默返回（无回调）。
// 这是反向读的单一真源（lastLineWith / readSessionTitle 共用）：carry 字节拼接 + 行对齐解码（见文件头）。
function eachLineFromTail(path, fn, { maxBytes = Infinity, chunkSize = CHUNK } = {}) {
  let fd
  try { fd = openSync(path, 'r') } catch { return }
  try {
    let pos = fstatSync(fd).size
    let carry = Buffer.alloc(0) // 行首残片（原始字节），由更早的块补全
    let scanned = 0
    while (pos > 0 && scanned < maxBytes) {
      const len = Math.min(chunkSize, pos)
      pos -= len
      scanned += len
      const buf = Buffer.allocUnsafe(len)
      readSync(fd, buf, 0, len, pos)
      const data = carry.length ? Buffer.concat([buf, carry]) : buf // 连续文件字节 [pos, ...)
      const atBof = pos === 0
      // pos>0 时 data 首个 \n 之前是不完整行（开头更早），留作 carry；其余是「完整行区间」region。
      const firstNl = data.indexOf(0x0a)
      let region, nextCarry
      if (atBof) { region = data; nextCarry = Buffer.alloc(0) }
      else if (firstNl === -1) { region = null; nextCarry = data } // 整块无换行：全是一行中段，全留 carry
      else { region = data.subarray(firstNl + 1); nextCarry = data.subarray(0, firstNl) }
      if (region) {
        const lines = region.toString('utf8').split('\n') // region 两端对齐 \n/EOF、连续字节 → 不劈多字节
        // 注：\n 结尾的文件，region 末元素为 ''（无害——不含任何 marker，调用方一律 includes 判）。
        for (let i = lines.length - 1; i >= 0; i--) {
          if (fn(lines[i], scanned)) return // scanned=至此累计回扫字节数（块粒度），供调用方做有界回扫
        }
      }
      carry = nextCarry
    }
  } finally { closeSync(fd) }
}

// 由文件头向尾逐「完整行」回调 fn(line)；返回是否成功打开文件。用于必须全文扫描的统计（如轮次计数）。
function eachLineForward(path, fn, { chunkSize = CHUNK } = {}) {
  let fd
  try { fd = openSync(path, 'r') } catch { return false }
  try {
    const size = fstatSync(fd).size
    const buf = Buffer.allocUnsafe(chunkSize)
    let pos = 0
    let carry = Buffer.alloc(0) // 行尾残片（原始字节），等下一块补全
    while (pos < size) {
      const len = readSync(fd, buf, 0, Math.min(chunkSize, size - pos), pos)
      if (len <= 0) break
      pos += len
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, len)]) : buf.subarray(0, len)
      let start = 0, nl
      while ((nl = data.indexOf(0x0a, start)) !== -1) {
        fn(data.toString('utf8', start, nl))
        start = nl + 1
      }
      carry = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0) // 复制：buf 下轮复用
    }
    if (carry.length) fn(carry.toString('utf8')) // 末行无换行
    return true
  } finally { closeSync(fd) }
}

// 解析一行 JSONL，取 type===expectType 且 field 为字符串时的 field 值；否则 undefined（损坏/伪命中安全）。
function pickStringField(line, expectType, field) {
  try {
    const o = JSON.parse(line)
    return o && o.type === expectType && typeof o[field] === 'string' ? o[field] : undefined
  } catch { return undefined }
}

// 反向找「最靠近文件尾」且满足条件的整行。opts.accept(line)=>值|undefined：返回非 undefined 即命中并返回该值；
// 省略时返回首个含 `marker` 子串的原始行。文件打不开 / 无命中 → null。accept 使调用方可解析+校验，跳过
// 伪命中/畸形行，返回最后一条**真正合法**的记录（否则尾部一条畸形行会遮挡其后更早的合法记录，false-clean）。
export function lastLineWith(path, marker, { maxBytes = Infinity, chunkSize = CHUNK, accept } = {}) {
  let result = null
  eachLineFromTail(path, (ln) => {
    if (!ln.includes(marker)) return false
    if (!accept) { result = ln; return true }
    const v = accept(ln)
    if (v !== undefined) { result = v; return true }
    return false
  }, { maxBytes, chunkSize })
  return result
}

const CUSTOM_TITLE_MARKER = '"type":"custom-title"'
const AI_TITLE_MARKER = '"type":"ai-title"'
// 找到 ai-title 兜底后，继续回扫寻找 custom-title 的上限字节数。经验：custom-title 与 ai-title 由 Claude
// **成对写在一起**（实测跨 30 个转录均相隔 ≤ ~136 字节，ai 略靠尾）。故一旦命中 ai 兜底，custom（若有）几乎
// 必在紧邻的极小窗口内；512KB 给了约 3800× 安全余量，又把「有 ai 无 custom 的大转录」从「一路反扫到文件头」
// （实测 126MB→225ms、241MB→463ms）封顶到「到 ai 的距离 + 512KB」。代价：custom 若被设在距 ai >512KB 处会
// 漏选而回退 ai——经验上从未出现（二者结构性共写）。无 ai-title 时不触发此封顶（custom 仍全程扫，正确）。
const CUSTOM_LOOKBACK = 512 * 1024

// 读会话「当前标题」：优先用户手动设的 custom-title，其次 AI 生成的 ai-title（均取最靠尾的合法一条）。
// 经验上二者写在一起、仅相差百余字节，且 ai-title 常略靠尾——故不能简单取「最靠尾的标题条」（会错选 ai）。
// 单次反扫：遇 custom-title 即返回（自定义优先、首遇即最后一条）；其间记录最靠尾的 ai-title 作兜底；
// 命中 ai 后再回扫至多 CUSTOM_LOOKBACK 字节仍无 custom 即用兜底 ai（封顶大转录成本，见常量说明）。
// 返回 { title, source:'custom'|'ai' } 或 null（无转录/无标题/损坏）。customLookback/chunkSize 仅测试可注入。
export function readSessionTitle(transcriptPath, { maxBytes = Infinity, customLookback = CUSTOM_LOOKBACK, chunkSize = CHUNK } = {}) {
  if (!transcriptPath) return null
  let out = null
  let ai // 兜底：最靠尾的合法 ai-title（首遇即最后一条）
  let aiAt = -1 // 命中 ai 兜底时的累计回扫字节，用于有界继续找 custom
  eachLineFromTail(transcriptPath, (ln, scanned) => {
    if (ln.includes(CUSTOM_TITLE_MARKER)) {
      const v = pickStringField(ln, 'custom-title', 'customTitle')
      if (v !== undefined) { out = { title: v, source: 'custom' }; return true } // 自定义优先，直接停
    }
    if (ai === undefined && ln.includes(AI_TITLE_MARKER)) {
      const v = pickStringField(ln, 'ai-title', 'aiTitle')
      if (v !== undefined) { ai = v; aiAt = scanned } // 记录但继续找 custom
    }
    if (aiAt >= 0 && scanned - aiAt > customLookback) return true // 已有 ai 兜底且超 custom 共写窗口 → 停
    return false
  }, { maxBytes, chunkSize })
  if (out) return out
  return ai === undefined ? null : { title: ai, source: 'ai' }
}

// 读会话「最近用户输入」：最靠尾的合法 last-prompt 的 lastPrompt（多行/多空白折叠为单行）。无 → null。
export function readLastPrompt(transcriptPath, { maxBytes = Infinity } = {}) {
  if (!transcriptPath) return null
  return lastLineWith(transcriptPath, '"type":"last-prompt"', {
    maxBytes,
    accept: (ln) => {
      const v = pickStringField(ln, 'last-prompt', 'lastPrompt')
      return v === undefined ? undefined : v.replace(/\s+/g, ' ').trim()
    },
  })
}

// 统计会话轮次：含 user / assistant 条目的行数。真实转录里对话条目以 {"parentUuid":…,"type":"user",…}
// 形式出现（type 非首键），故用子串判而非前缀判。安全性：JSON 会把字符串内的引号转义（content 里的
// `"type":"user"` 变成 `\"type\":\"user\"`），故未转义的 `"type":"user"` 字节只作为结构性条目类型出现，
// 一行恰一条目类型、计一次。须全文扫描（条目散布全文），仅供单会话视图调用，--all/--global 不应调用。无转录 → null。
export function countTurns(transcriptPath) {
  if (!transcriptPath) return null
  let user = 0, assistant = 0
  const ok = eachLineForward(transcriptPath, (ln) => {
    if (ln.includes('"type":"user"')) user++
    else if (ln.includes('"type":"assistant"')) assistant++
  })
  return ok ? { user, assistant } : null
}
