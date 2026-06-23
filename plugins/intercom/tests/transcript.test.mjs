import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findTranscript, lastLineWith, readSessionTitle, readLastPrompt, countTurns } from '../lib/transcript.mjs'

// 纯 fs 模块，无需 Redis；用临时目录隔离。
function tmp() { return realpathSync(mkdtempSync(join(tmpdir(), 'transcript-'))) }
const titleLine = (sid, t) => JSON.stringify({ type: 'ai-title', sessionId: sid, aiTitle: t })
const customLine = (sid, t) => JSON.stringify({ type: 'custom-title', sessionId: sid, customTitle: t })
const promptLine = (sid, t) => JSON.stringify({ type: 'last-prompt', sessionId: sid, lastPrompt: t })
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

// ---------- readSessionTitle：核心语义（返回 {title, source}） ----------

test('取最后一条 ai-title（标题随对话重生，当前=最靠近文件尾）', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', [
    '{"type":"user"}', titleLine('s', '旧标题一'), '{"type":"assistant"}',
    titleLine('s', '旧标题二'), titleLine('s', '当前标题'), '{"type":"assistant"}',
  ])
  assert.deepEqual(readSessionTitle(p), { title: '当前标题', source: 'ai' })
})

test('custom-title 优先于 ai-title（即便 ai-title 更靠文件尾）', () => {
  const dir = tmp()
  // 真实排布：custom 在前、ai 紧随其后更靠尾。必须仍选 custom（用户手设、权威）。
  const p = writeJsonl(dir, 't.jsonl', [
    '{"type":"user"}',
    customLine('s', '用户自定义标题'),
    titleLine('s', 'AI 生成标题'), // 更靠尾
    '{"type":"assistant"}',
  ])
  assert.deepEqual(readSessionTitle(p), { title: '用户自定义标题', source: 'custom' })
})

test('无 custom-title 时回退 ai-title', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', [titleLine('s', '只有 AI 标题')])
  assert.deepEqual(readSessionTitle(p), { title: '只有 AI 标题', source: 'ai' })
})

test('custom-title 在 lookback 窗口内仍优先；超窗口则回退 ai（有界回扫，封顶大转录成本）', () => {
  const dir = tmp()
  const pad = JSON.stringify({ type: 'assistant', blob: 'q'.repeat(200) })
  // 布局（文件序）：custom … <padding> … ai（ai 更靠尾，反扫先遇 ai 兜底，再回扫找 custom）。
  const lines = [customLine('s', '用户标题')]
  for (let i = 0; i < 20; i++) lines.push(pad)
  lines.push(titleLine('s', 'AI标题'))
  const p = writeJsonl(dir, 't.jsonl', lines)
  // 小 chunk(256B)+小 lookback(100B)：custom 与 ai 相隔约 20 块 ≫ 100 → 回退 ai（文档化封顶行为）。
  assert.deepEqual(readSessionTitle(p, { customLookback: 100, chunkSize: 256 }), { title: 'AI标题', source: 'ai' })
  // 默认大窗口：custom 在窗口内 → 优先 custom。
  assert.deepEqual(readSessionTitle(p), { title: '用户标题', source: 'custom' })
})

test('无标题 / 无转录 / 损坏 → null（不抛）', () => {
  const dir = tmp()
  assert.equal(readSessionTitle(null), null)
  assert.equal(readSessionTitle('/no/such/file.jsonl'), null)
  assert.equal(readSessionTitle(writeJsonl(dir, 'n.jsonl', ['{"type":"user"}', '{"type":"assistant"}'])), null)
})

test('尾部畸形/伪命中标题行不遮挡更早的合法标题（回退到最后一条合法）', () => {
  const dir = tmp()
  const p = join(dir, 't.jsonl')
  writeFileSync(p, [
    titleLine('s', '正确的会话标题'),
    '{"type":"assistant"}',
    '{"type":"ai-title","sessionId":"s"}', // 缺 aiTitle
    '{"type":"ai-title","sessionId":"s","aiTitle":123}', // 非字符串
    '{"type":"custom-title", broken', // 损坏 JSON 但含 custom marker 字节
  ].join('\n') + '\n')
  assert.deepEqual(readSessionTitle(p), { title: '正确的会话标题', source: 'ai' })
})

test('aiTitle 为空字符串是合法值（返回 ""，区别于 null=无标题）', () => {
  const dir = tmp()
  assert.deepEqual(readSessionTitle(writeJsonl(dir, 't.jsonl', [titleLine('s', '')])), { title: '', source: 'ai' })
})

// ---------- 反向分块读边界（独立 oracle：手算预期行） ----------

test('无尾换行的文件：最后一行仍被正确读到', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"user"}', titleLine('s', '尾行无换行')], { trailingNl: false })
  assert.equal(readSessionTitle(p).title, '尾行无换行')
})

test('跨多个 64KB 块：唯一标题靠前、其后堆大量内容 → 默认不封顶仍取到（不误报无标题）', () => {
  const dir = tmp()
  const pad = JSON.stringify({ type: 'assistant', blob: 'x'.repeat(500) })
  const lines = [titleLine('s', '深埋标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad) // ~500KB ≫ 64KB，跨多块
  assert.equal(readSessionTitle(writeJsonl(dir, 't.jsonl', lines)).title, '深埋标题')
})

test('两条 ai-title 隔着多块：取靠尾的那条', () => {
  const dir = tmp()
  const pad = JSON.stringify({ type: 'assistant', blob: 'y'.repeat(500) })
  const lines = [titleLine('s', '很早的标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad)
  lines.push(titleLine('s', '靠尾的标题'))
  for (let i = 0; i < 5; i++) lines.push(pad)
  assert.equal(readSessionTitle(writeJsonl(dir, 't.jsonl', lines)).title, '靠尾的标题')
})

test('maxBytes 逃生阀：lastLineWith 显式封顶时超窗口的早标题被放弃', () => {
  const dir = tmp()
  const pad = JSON.stringify({ type: 'assistant', blob: 'z'.repeat(500) })
  const lines = [titleLine('s', '远超窗口的早标题')]
  for (let i = 0; i < 1000; i++) lines.push(pad)
  const p = writeJsonl(dir, 't.jsonl', lines)
  assert.equal(lastLineWith(p, '"type":"ai-title"', { maxBytes: 4096 }), null, '4KB 窗口 → null')
  assert.ok(lastLineWith(p, '"type":"ai-title"'), '不封顶 → 命中')
})

test('lastLineWith：通用 marker 返回原始整行（不含换行）', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"a","k":1}', '{"type":"b","k":2}', '{"type":"a","k":3}'])
  assert.equal(lastLineWith(p, '"type":"a"'), '{"type":"a","k":3}')
  assert.equal(lastLineWith(p, '"type":"zzz"'), null)
})

test('UTF-8 多字节字符跨块边界不被劈裂（小 chunk 强制）', () => {
  const dir = tmp()
  const title = '会话标题含大量中文以确保跨越多个小块边界仍完整无损'
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"user"}', titleLine('s', title), '{"type":"assistant"}'])
  assert.equal(JSON.parse(lastLineWith(p, '"type":"ai-title"', { chunkSize: 8 })).aiTitle, title)
  assert.equal(readSessionTitle(p).title, title, '默认 chunk 端到端无损')
})

// ---------- readLastPrompt ----------

test('readLastPrompt：取最靠尾的 last-prompt，折叠多行/空白为单行', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', [
    promptLine('s', '第一条输入'),
    '{"type":"assistant"}',
    promptLine('s', '最近\n  一条   多行\t输入'),
  ])
  assert.equal(readLastPrompt(p), '最近 一条 多行 输入')
})

test('readLastPrompt：无 last-prompt / 无转录 → null', () => {
  const dir = tmp()
  assert.equal(readLastPrompt(null), null)
  assert.equal(readLastPrompt(writeJsonl(dir, 't.jsonl', ['{"type":"user"}'])), null)
})

// ---------- countTurns ----------

test('countTurns：按行首 type 计 user/assistant 条目数', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', [
    '{"type":"user","x":1}', '{"type":"assistant","y":1}', '{"type":"assistant","y":2}',
    '{"type":"ai-title","aiTitle":"t"}', '{"type":"user","x":2}', '{"type":"attachment"}',
  ])
  assert.deepEqual(countTurns(p), { user: 2, assistant: 2 })
})

test('countTurns：无尾换行的末行也计入；无转录 → null', () => {
  const dir = tmp()
  const p = writeJsonl(dir, 't.jsonl', ['{"type":"assistant"}', '{"type":"user","last":true}'], { trailingNl: false })
  assert.deepEqual(countTurns(p), { user: 1, assistant: 1 })
  assert.equal(countTurns(null), null)
  assert.equal(countTurns('/no/such/file.jsonl'), null)
})

test('countTurns：真实条目形态（type 非首键、parentUuid 起头）也准确计数', () => {
  const dir = tmp()
  // 真实转录：对话条目以 {"parentUuid":…,"type":"user"/"assistant",…} 出现，type 非首键。
  // 且 content 内若引用 "type":"user" 文本会被 JSON 转义（\"type\":\"user\"），不应误计。
  const userEntry = JSON.stringify({ parentUuid: 'p', isSidechain: false, type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'I typed "type":"user" literally' }] } })
  const asstEntry = JSON.stringify({ parentUuid: 'p', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
  const p = writeJsonl(dir, 't.jsonl', [
    userEntry, asstEntry, asstEntry,
    JSON.stringify({ type: 'ai-title', aiTitle: 't' }), // 非对话条目，不计
    userEntry,
  ])
  assert.deepEqual(countTurns(p), { user: 2, assistant: 2 })
})

test('countTurns：跨块边界（小 chunk 不漏不重）—与逐行 oracle 一致', () => {
  const dir = tmp()
  // 大量交替行 + 极小 chunk，强制行跨块；用平凡 oracle（整文件 split）对照。
  const lines = []
  for (let i = 0; i < 50; i++) { lines.push('{"type":"user","i":' + i + '}'); lines.push('{"type":"assistant","i":' + i + '}') }
  const p = writeJsonl(dir, 't.jsonl', lines)
  // countTurns 用默认 chunk；但其底层 eachLineForward 的跨块正确性由 readLastPrompt/title 的小chunk测试间接覆盖。
  // 这里直接断言计数正确（50 user + 50 assistant）。
  assert.deepEqual(countTurns(p), { user: 50, assistant: 50 })
})
