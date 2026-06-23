// transcript.mjs — Claude 会话转录（projects/<slug>/<sid>.jsonl）的定位与读取。
//
// 纯 fs 读、零依赖、可注入测试。从 find-session 抽出，使「转录定位 + 转录解析」内聚成一处可复用模块。
//
// 设计要点——为何反向分块读、且默认不封顶：转录是 append-only 的 JSONL，单文件实测可达数百 MB
// （最大见过 837MB）。标题（type:"ai-title"）「当前值」=最靠近文件尾的那一条。它可能随对话被反复重生
// （重生频繁时最新一条在尾部），但**经验上很多会话整段只生成一次、且位置很靠前**——实测有把唯一标题留在
// 距文件尾 40~122MB 处的真实转录。故不能用「尾部固定窗口」封顶：那会在标题靠前的大转录上漏判、把「有标题」
// 误报成「无标题」（false-clean）。所以默认反向**扫到命中或文件头为止**：
//   · 标题靠尾（重生频繁 / 小文件）→ 只读首个 64KB 块即返回，廉价；
//   · 标题靠前的大文件 → 一路反扫到那一行，成本 = 「文件尾到最后一条标题」的距离（≤ 文件大小），
//     且分块流式、内存 O(块大小 + 最长行)，不整文件载入。
// maxBytes 仅作可选逃生阀（默认 Infinity=不封顶、保正确）；调用方明确传入才会提前止扫。
import { readdirSync, statSync, openSync, readSync, closeSync, fstatSync } from 'node:fs'
import { join } from 'node:path'

const AI_TITLE_MARKER = '"type":"ai-title"' // Claude 写紧凑 JSON（无空格），作行级廉价预筛；命中行再 JSON.parse 严校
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

// 反向分块读 path，返回「最靠近文件尾」且满足条件的整行（不含换行符）。
//   opts.accept(line)：可选校验/映射器——返回非 undefined 值即视为命中并返回该值；返回 undefined 则
//     跳过该行继续向更早处扫。省略时退化为「返回首个含 marker 子串的原始行字符串」。
//   opts.maxBytes：回扫超过该字节数仍未命中即放弃（默认 Infinity=不封顶）。
//   opts.chunkSize：块大小（默认 64KB，仅测试可注入）。
// 文件打不开 / 无命中 → null。
//
// 为何有 accept：marker 只是行级廉价字节预筛，可能伪命中（某行恰含这串字节却非目标记录，或目标记录畸形）。
// 让调用方注入「解析+校验」，使本函数返回**最后一条真正合法**的记录，而非最后一条字节匹配的行——否则一条
// 畸形/伪命中的尾部行会遮挡其后更早的合法记录（false-clean）。
//
// 正确性两点：
//  1) 只扫「完整行」——每块读入后，其首行可能跨块边界不完整（开头在更早、尚未读的字节里），故 pos>0 时
//     把首行残片留作 carry 拼给下一（更早）块，绝不在残片上匹配。这样每个完整行都被整体扫，marker 不会被
//     块边界劈开而漏判。跨迭代由尾向首、迭代内由尾向首，故首个命中即文件中最后一条合法记录。
//  2) carry 存**原始字节**（Buffer）而非已解码字符串：多字节 UTF-8 字符（中文标题每字 3 字节）可能恰好跨
//     64KB 块边界，若逐块孤立 toString('utf8') 会把半个字符解成 U+FFFD。改为先 concat 字节再解码，确保
//     总是对「连续文件字节」解码；行边界 \n(0x0A) 不会落在多字节序列内，故按行解码绝不劈裂字符。
export function lastLineWith(path, marker, { maxBytes = Infinity, chunkSize = CHUNK, accept } = {}) {
  let fd
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    let pos = fstatSync(fd).size
    let carry = Buffer.alloc(0) // 行首残片（原始字节），由更早的块来补全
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
        // region 两端对齐到 \n/EOF、为连续字节 → 整体解码不劈多字节字符；按行由尾向首匹配。
        const lines = region.toString('utf8').split('\n')
        for (let i = lines.length - 1; i >= 0; i--) {
          const ln = lines[i]
          if (!ln.includes(marker)) continue
          if (!accept) return ln
          const v = accept(ln)
          if (v !== undefined) return v // 跳过伪命中/畸形行，继续向更早处找最后一条合法记录
        }
      }
      carry = nextCarry
    }
    return null
  } finally { closeSync(fd) }
}

// 读会话「当前标题」：转录中最后一条**合法** type:"ai-title" 的 aiTitle 字段。无转录 / 无标题 / 损坏 → null。
// 经 accept 解析+校验：尾部若有畸形/伪命中 ai-title 行，跳过它回退到更早的合法标题（不误报无标题）。
// 默认不封顶（见文件头说明）；maxBytes 为可选逃生阀。
export function readSessionTitle(transcriptPath, { maxBytes = Infinity } = {}) {
  if (!transcriptPath) return null
  const title = lastLineWith(transcriptPath, AI_TITLE_MARKER, {
    maxBytes,
    accept: (line) => {
      try {
        const obj = JSON.parse(line)
        return obj && obj.type === 'ai-title' && typeof obj.aiTitle === 'string' ? obj.aiTitle : undefined
      } catch { return undefined }
    },
  })
  return title ?? null
}
