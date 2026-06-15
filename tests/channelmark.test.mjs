// channelmark.mjs：channel server 存活标记读写。writeChannelLive 写当下时间戳；
// channelLive 在 60s TTL 内视为新鲜。缺文件/陈旧(mtime 超 TTL)→ false（保守，钩子照常武装）。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { channelLiveFile } from '../common/lib/paths.mjs'
import { writeChannelLive, channelLive } from '../common/lib/channelmark.mjs'

const SID = 's-chan-mark'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cmark-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
})

test('writeChannelLive 后 channelLive → true（新鲜）', () => {
  writeChannelLive(SID)
  assert.equal(existsSync(channelLiveFile(SID)), true, '应写出标记文件')
  assert.equal(channelLive(SID), true)
})

test('标记缺失 → channelLive false（保守，让钩子继续武装）', () => {
  assert.equal(channelLive('s-never-written'), false)
})

test('标记陈旧（mtime 早于 TTL）→ channelLive false', () => {
  writeChannelLive(SID)
  const f = channelLiveFile(SID)
  const past = (Date.now() - 90_000) / 1000 // now-90s，越过 60s TTL
  utimesSync(f, past, past)
  assert.equal(channelLive(SID), false)
})

test('坏 sid → channelLive false（不抛，assertSid 异常被吞）', () => {
  assert.equal(channelLive('bad sid!'), false)
})
