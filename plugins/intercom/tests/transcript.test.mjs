import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findTranscript, lastLineWith, readSessionTitle } from '../lib/transcript.mjs'

// 纯 fs 模块，无需 Redis；用临时目录隔离。
function tmp() { return realpathSync(mkdtempSync(join(tmpdir(), 'transcript-'))) }
const titleLine = (sid, t) => JSON.stringify({ type: 'ai-title', sessionId: sid, aiTitle: t })
function writeJsonl(dir, name, lines, { trailingNl = true } = {}) {
  const p = join(dir, name)
  writeFileSync(p, lines.join('\n') + (trailingNl ? '\n' : ''))
  return p
}

// ---------- findTranscript ----------

test('findTranscript：跨 projects/<slug> 定位 <sid>.jsonl', () => {
  const cfg = tmp()
  const slug = join(cfg, 'projects', '-some-proj')
  mkdirSync(slug, { recursive: true })
  const p = writeJsonl(slug, 'sid-abc.jsonl', ['{"x":1}'])
  const got = findTranscript(cfg, 'sid-abc')
  assert.equal(got.path, p)
  assert.ok(got.size > 0)
})

test('findTranscript：无 projects 目录 / 无匹配 → null', () => {
  assert.equal(findTranscript(tmp(), 'nope'), null) // 无 projects 目录
  const cfg = tmp(); mkdirSync(join(cfg, 'projects', '-p'), { recursive: true })
  assert.equal(findTranscript(cfg, 'nope'), null) // 有目录无文件
})

// ---------- readSessionTitle：核心语义 ----------

test('取最后一条 ai-title（标题随对话重生，当前=最靠近文件尾）', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', [
    '{"type":"user"}',
    titleLine('s', '旧标题一'),
    '{"type":"assistant"}',
    titleLine('s', '旧标题二'),
    '{"type":"assistant"}',
    titleLine('s', '当前标题'),
    '{"type":"assistant"}',
  ])
  assert.equal(readSessionTitle(p), '当前标题')
})

test('无 ai-title → null（短会话尚未生成标题）', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"user"}', '{"type":"assistant"}'])
  assert.equal(readSessionTitle(p), null)
})

test('空路径 / 不存在文件 → null（不抛）', () => {
  assert.equal(readSessionTitle(null), null)
  assert.equal(readSessionTitle(''), null)
  assert.equal(readSessionTitle('/no/such/file.jsonl'), null)
})

test('损坏 JSON 行不抛；marker 命中但非 ai-title 类型 → null', () => {
  const dir = tmp()
  // marker 子串出现在一条 user 消息正文里（伪命中）：JSON.parse 成功但 type!=='ai-title' → null。
  const p = writeJsonl(dir, 't.jsonl', [
    JSON.stringify({ type: 'user', text: 'I wrote "type":"ai-title" in my message' }),
  ])
  assert.equal(readSessionTitle(p), null)
  // 完全损坏的尾行也不崩。
  const p2 = join(dir, 'broken.jsonl')
  writeFileSync(p2, titleLine('s', '好标题') + '\n{not json\n')
  assert.equal(readSessionTitle(p2), '好标题', '损坏尾行跳过，仍取到更早的合法 ai-title？')
})

test('尾部畸形/伪命中 ai-title 行不遮挡更早的合法标题（回退到最后一条合法）', () => {
  const dir = tmp()
  // 尾部三条都字节命中 marker 但都不合法：缺 aiTitle / 非字符串 / 整行损坏；必须回退到首条合法标题。
  const p = join(dir, 't.jsonl')
  writeFileSync(p, [
    titleLine('s', '正确的会话标题'),
    '{"type":"assistant"}',
    '{"type":"ai-title","sessionId":"s"}', // 缺 aiTitle
    '{"type":"ai-title","sessionId":"s","aiTitle":123}', // 非字符串
    '{"type":"ai-title", broken', // 损坏 JSON 但含 marker 字节
  ].join('\n') + '\n')
  assert.equal(readSessionTitle(p), '正确的会话标题', '畸形尾行被跳过，回退到最后一条合法 ai-title')
})

// ---------- lastLineWith：反向分块读的边界正确性（独立 oracle：手算预期行） ----------

test('无尾换行的文件：最后一行仍被正确读到', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"user"}', titleLine('s', '尾行无换行')], { trailingNl: false })
  assert.equal(readSessionTitle(p), '尾行无换行')
})

test('跨多个 64KB 块：目标行落在靠前的块、且跨块边界仍被完整匹配', () => {
  const dir = tmp()
  // 制造 > 数个 CHUNK(64KB) 的文件：首部放一条 ai-title，其后用大量 padding 行把它推到很靠前，
  // 反向读必须回扫多块、跨边界拼接残片才能命中。独立 oracle：我们明确知道唯一标题是 '深埋标题'。
  const pad = JSON.stringify({ type: 'assistant', blob: 'x'.repeat(500) })
  const lines = [titleLine('s', '深埋标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad) // ~500KB+ ≫ 64KB，跨多块
  const p = writeJsonl(dir, 't.jsonl', lines)
  assert.equal(readSessionTitle(p), '深埋标题')
})

test('两条 ai-title 隔着多块：取靠尾的那条（反向命中即最后）', () => {
  const dir = tmp()
  const pad = JSON.stringify({ type: 'assistant', blob: 'y'.repeat(500) })
  const lines = [titleLine('s', '很早的标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad)
  lines.push(titleLine('s', '靠尾的标题'))
  for (let i = 0; i < 5; i++) lines.push(pad)
  const p = writeJsonl(dir, 't.jsonl', lines)
  assert.equal(readSessionTitle(p), '靠尾的标题')
})

test('回归：唯一标题靠前、其后堆大量内容（>多块）→ 默认不封顶仍取到（不误报无标题）', () => {
  const dir = tmp()
  // 真实坑：会话只生成一次标题、且很靠前，之后转录增长到数 MB。尾部固定窗口会漏判 → false-clean。
  // 默认不封顶必须扫到那条早标题。独立 oracle：唯一标题是 '唯一早标题'。
  const pad = JSON.stringify({ type: 'assistant', blob: 'z'.repeat(500) })
  const lines = [titleLine('s', '唯一早标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad) // 标题之后堆 ~500KB ≫ 64KB 块
  const p = writeJsonl(dir, 't.jsonl', lines)
  assert.equal(readSessionTitle(p), '唯一早标题')
})

test('maxBytes 逃生阀：显式封顶时，超窗口的早标题被放弃（opt-in 才提前止扫）', () => {
  const dir = tmp()
  const pad = JSON.stringify({ type: 'assistant', blob: 'z'.repeat(500) })
  const lines = [titleLine('s', '远超窗口的早标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad)
  const p = writeJsonl(dir, 't.jsonl', lines)
  assert.equal(readSessionTitle(p, { maxBytes: 4096 }), null, '显式 4KB 窗口 → 提前止扫返回 null')
  assert.equal(readSessionTitle(p), '远超窗口的早标题', '默认不封顶 → 取到')
})

test('lastLineWith：通用 marker 返回原始整行（不含换行）', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"a","k":1}', '{"type":"b","k":2}', '{"type":"a","k":3}'])
  assert.equal(lastLineWith(p, '"type":"a"'), '{"type":"a","k":3}')
  assert.equal(lastLineWith(p, '"type":"zzz"'), null)
})

test('UTF-8 多字节字符跨块边界不被劈裂（小 chunk 强制）', () => {
  const dir = tmp()
  // 中文每字 3 字节;用极小 chunk(8 字节)强制标题行的中文字符跨多个块边界。
  // 若逐块孤立解码会出现 U+FFFD;按行对齐解码(carry 存字节)则逐字无损还原。
  const title = '会话标题含大量中文以确保跨越多个小块边界仍完整无损'
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"user"}', titleLine('s', title), '{"type":"assistant"}'])
  const raw = lastLineWith(p, '"type":"ai-title"', { chunkSize: 8 })
  assert.equal(JSON.parse(raw).aiTitle, title, '中文标题逐字无损,无 U+FFFD')
  assert.equal(readSessionTitle(p), title, '默认 chunk 下端到端也无损')
})
