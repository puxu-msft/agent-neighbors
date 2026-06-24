// tests/contract/redis-status.test.mjs
// B 证明:status 经 SessionStore 端口化后，Redis 后端下状态**真落 Redis**（跨机同步）。
// 阶段3：status 并入 self 主记录的 status_text/status_ts 字段（无独立 session:status 键）。
// setStatus 依附已注册 self（self 不存在则 no-op）→ 各用例先 register。本测试直击该端到端路径。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setStatus, getStatus } from '../../lib/status.mjs'
import { getSessionStore, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-status'
process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
})
beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

t('setStatus 经端口落 Redis self.status 字段；getStatus 跨机读；不存在→null', async () => {
  // 阶段3：status 并入 self 主记录（status_text/status_ts），按 sid keyed；依附已注册 self。
  await getSessionStore().register('s-amber', { alias: 'amber-fox', session_id: 's-amber', state: 'active' })
  await setStatus('s-amber', 'amber-fox', '写测试')
  const c = await getRedisClient()
  const raw = await c.get(`${redisPrefix()}session:self:s-amber`)
  assert.ok(raw, 'self 主记录应真落 Redis session:self:<sid>')
  assert.equal(JSON.parse(raw).status_text, '写测试', 'status_text 并入 self')
  assert.ok(JSON.parse(raw).status_ts, 'status_ts 并入 self')
  assert.equal(JSON.parse(raw).alias, 'amber-fox', 'self 仍存 alias 展示名（status 不再单存 alias）')
  assert.equal(await c.get(`${redisPrefix()}session:status:s-amber`), null, '独立 status 键族已删（并入 self）')
  const s = await getStatus('s-amber')
  assert.equal(s.text, '写测试')
  assert.ok(s.ts, '带 ts')
  assert.equal(await getStatus('nobody'), null)
})

t('setStatus 覆盖更新', async () => {
  await getSessionStore().register('s-amber', { alias: 'amber-fox', session_id: 's-amber', state: 'active' })
  await setStatus('s-amber', 'amber-fox', '一')
  await setStatus('s-amber', 'amber-fox', '二')
  assert.equal((await getStatus('s-amber')).text, '二')
})

t('setStatus 在 self 不存在时 no-op（status 依附已注册会话）', async () => {
  await setStatus('s-ghost', 'ghost-fox', '无宿主')
  assert.equal(await getStatus('s-ghost'), null, 'self 不存在 → setStatus no-op、getStatus null')
})
