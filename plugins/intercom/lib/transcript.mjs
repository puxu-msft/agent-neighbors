// transcript.mjs — Claude 会话转录（projects/<slug>/<sid>.jsonl）的定位与读取。
//
// 纯 fs 读、零依赖、可注入测试。从 find-session 抽出，使「转录定位 + 转录解析」内聚成一处可复用模块。
//
// 设计要点——为何反向分块读：转录是 append-only 的 JSONL，单文件实测可达数百 MB（最大见过 837MB）。
// 标题（type:"ai-title"）会随对话演进被反复重生、贯穿全文，「当前标题」=最靠近文件尾的那一条。
// 故 readSessionTitle 从文件尾向首分块扫，命中即止：活跃会话的最新标题几乎总在尾部，常见情形只读 1 个
// 64KB 块；唯一回扫到很早的情形是「整文件无任何 ai-title」（短会话），由 maxBytes 封顶防巨型文件全读。
import { readdirSync, statSync, openSync, readSync, closeSync, fstatSync } from 'node:fs'
import { join } from 'node:path'

const AI_TITLE_MARKER = '"type":"ai-title"' // Claude 写紧凑 JSON（无空格），作行级廉价预筛；命中行再 JSON.parse 严校
const CHUNK = 64 * 1024
// 反向回扫上限：仅在「尾部 maxBytes 内无 ai-title」时才触顶并返回 null。4MB ≈ 数万行，远超任何真实标题重生史；
// 既封顶「无标题巨型转录」的全文反读，又不会漏掉实际存在的标题（巨型=活跃=必有近期重生的标题在尾部）。
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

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

// 反向分块读 path，返回原始文本含 `marker` 的「最靠近文件尾」的整行（不含换行符）；
// 最多回扫 maxBytes 字节（超出即视作未命中）。文件打不开 / 无命中 → null。
//
// 正确性：只扫「完整行」——每块读入后，其首行可能跨块边界不完整（开头在更早、尚未读的字节里），
// 故 pos>0 时把首行残片留作 carry 拼给下一（更早）块，绝不在残片上匹配。这样每个完整行都被整体扫，
// marker 不会被块边界劈开而漏判。跨迭代由尾向首、迭代内由尾向首，故首个命中即文件中最后一条。
export function lastLineWith(path, marker, maxBytes = DEFAULT_MAX_BYTES) {
  let fd
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    let pos = fstatSync(fd).size
    let carry = '' // 跨块边界的行首残片（其开头在更早字节里），由更早的块来补全
    let scanned = 0
    while (pos > 0 && scanned < maxBytes) {
      const len = Math.min(CHUNK, pos)
      pos -= len
      scanned += len
      const buf = Buffer.allocUnsafe(len)
      readSync(fd, buf, 0, len, pos)
      const text = buf.toString('utf8') + carry
      const atBof = pos === 0
      // 切出「完整行区间」region 与「行首残片」carry：pos>0 时 text 首个 \n 之前是不完整行（开头更早）。
      let region, nextCarry
      if (atBof) { region = text; nextCarry = '' } else {
        const firstNl = text.indexOf('\n')
        if (firstNl === -1) { region = ''; nextCarry = text } // 整块无换行：全是一行中段，全留 carry
        else { region = text.slice(firstNl + 1); nextCarry = text.slice(0, firstNl) }
      }
      const lines = region.split('\n')
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].includes(marker)) return lines[i]
      }
      carry = nextCarry
    }
    return null
  } finally { closeSync(fd) }
}

// 读会话「当前标题」：转录中最后一条 type:"ai-title" 的 aiTitle 字段。无转录 / 无标题 / 损坏 → null。
export function readSessionTitle(transcriptPath, { maxBytes } = {}) {
  if (!transcriptPath) return null
  const raw = lastLineWith(transcriptPath, AI_TITLE_MARKER, maxBytes ?? DEFAULT_MAX_BYTES)
  if (!raw) return null
  try {
    const obj = JSON.parse(raw)
    return obj && obj.type === 'ai-title' && typeof obj.aiTitle === 'string' ? obj.aiTitle : null
  } catch { return null }
}
