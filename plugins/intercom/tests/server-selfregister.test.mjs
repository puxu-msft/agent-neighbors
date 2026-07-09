// server 自注册兜底(ensureRegisteredAndProbe)测试:
//   AC3  — 被动会话(从不调工具 + 无钩子)经本函数也注册、同伴 list 可见、arm selfprobe;
//   S1   — 钩子已 arm selfprobe 则复用其 ts、不重写(防两次 channel-ready);
//   幂等 — 二次调用复用同别名、不新增第二个别名(证正常路径不双认领;跨进程双认领是 follow-up,见 deferred-backlog)。
// 独立 oracle:直接读 store(readSelf/getNames/readSelfProbe/listWithStatus),非 self-consistent。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureRegisteredAndProbe } from '../mcp/intercom-server.impl.mjs'
import { readSelf } from '../lib/identity.mjs'
import { requestSelfProbe, readSelfProbe } from '../lib/selfprobe.mjs'
import { listWithStatus } from '../lib/status.mjs'
import { getSessionStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

const NS = 'test-server-selfreg'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const t = (name, fn) => test(name, { skip: redisUp ? false : 'Redis 不可达，跳过' }, fn)

let dir
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'srvreg-')))
  process.env.INTERCOM_PROJECT_DIR = dir
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.INTERCOM_ALIAS_TRIES = '1'   // 免 resolveAlias 空转 2s(fresh sid 立即自愈)
  process.env.INTERCOM_ALIAS_GAP_MS = '0'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  delete process.env.INTERCOM_ALIAS_TRIES
  delete process.env.INTERCOM_ALIAS_GAP_MS
})

t('AC3:被动会话经 ensureRegisteredAndProbe 注册 + 同伴可见 + arm selfprobe', async () => {
  const sid = 'passive-0000-1111-2222-333344445555'
  assert.equal(await readSelf(sid), null, '前置:未注册(隐身)')
  assert.equal(await readSelfProbe(sid), null, '前置:无 selfprobe 标记')

  await ensureRegisteredAndProbe(sid)

  const self = await readSelf(sid)
  assert.ok(self && self.alias, '应写 session:self + 别名(不再隐身)')
  const peers = await listWithStatus()
  assert.ok(peers.some((p) => p.alias === self.alias), `同伴 list 应见到 ${self.alias}`)
  assert.notEqual(await readSelfProbe(sid), null, 'selfprobe 应被 arm(channel-ready 自检不依赖钩子)')
})

t('S1:钩子已 arm selfprobe → server 复用其 ts、不重写(去重防双 channel-ready)', async () => {
  const sid = 'hookarmed-0000-1111-2222-333344445555'
  await requestSelfProbe(sid, 1234567890) // 模拟 SessionStart 钩子先 arm
  await ensureRegisteredAndProbe(sid)
  assert.equal(await readSelfProbe(sid), 1234567890, '已有标记则复用、不重写(否则新 ts 触发第二次 push)')
})

t('幂等:二次调用复用同别名、names 不新增第二个别名', async () => {
  const sid = 'idem-0000-1111-2222-333344445555'
  await ensureRegisteredAndProbe(sid)
  const first = (await readSelf(sid)).alias
  await ensureRegisteredAndProbe(sid)
  const second = (await readSelf(sid)).alias
  assert.equal(second, first, '二次注册应复用同一主别名(幂等)')
  const names = Object.keys(await getSessionStore().getNames(sid))
  assert.equal(names.length, 1, '正常路径只 1 个别名(跨进程双认领是 follow-up,单进程 single-flight 已覆盖)')
})
