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

test('maxBytes 封顶：标题在尾部 cap 之外 → 返回 null（不全文反读）', () => {
  const dir = tmp()
  const pad = JSON.stringify({ type: 'assistant', blob: 'z'.repeat(500) })
  const lines = [titleLine('s', '远超 cap 的早标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad) // 标题之后堆 ~500KB
  const p = writeJsonl(dir, 't.jsonl', lines)
  // 仅允许回扫 4KB：标题在 ~500KB 之外 → 命中不到，返回 null（文档化的封顶行为）。
  assert.equal(readSessionTitle(p, { maxBytes: 4096 }), null)
  // 放开 cap 则取到。
  assert.equal(readSessionTitle(p, { maxBytes: 4 * 1024 * 1024 }), '远超 cap 的早标题')
})

test('lastLineWith：通用 marker 返回原始整行（不含换行）', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"a","k":1}', '{"type":"b","k":2}', '{"type":"a","k":3}'])
  assert.equal(lastLineWith(p, '"type":"a"'), '{"type":"a","k":3}')
  assert.equal(lastLineWith(p, '"type":"zzz"'), null)
})
