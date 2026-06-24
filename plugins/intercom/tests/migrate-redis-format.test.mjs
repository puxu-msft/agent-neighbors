// tests/migrate-redis-format.test.mjs
// 验证一次性 Redis 旧→新格式迁移脚本 scripts/migrate-redis-format.mjs。
// 种入「重构前」旧格式键（self 含 beat_ts+state、独立 status 键、分散 alias 键、
// 旧 holder_alias 锁），跑 migrate({apply:true})，断言全部键族转成新格式 + 旧孤儿键删除 +
// 幂等 + dry-run 不改数据。
// 隔离:独立测试 namespace（CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE），事后只 flush 本前缀，
// 绝不污染真实 ns（同其它 contract 测试）。Redis 不可达 → 整组 skip。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate } from '../scripts/migrate-redis-format.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'

const NS = 'test-migrate-redis-format'
process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
})
beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  if (redisUp) await __flushRedisNamespace()
})
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// ── 旧格式播种助手（直写 Redis，模拟「重构前」代码写入的数据）──────────────────
async function seedOldSelf(c, sid, { alias, ts, state = 'active', beat_ts }) {
  // 旧 self 主记录:beat_ts 是字段、含 state（无 version、无 status_text/status_ts、无 :beat 子键）。
  const rec = { alias, session_id: sid, ts, state, beat_ts }
  await c.set(`${redisPrefix()}session:self:${sid}`, JSON.stringify(rec))
}
async function seedOldStatus(c, sid, { alias, text, ts }) {
  await c.set(`${redisPrefix()}session:status:${sid}`, JSON.stringify({ alias, text, ts }))
}
async function seedOldAlias(c, name, { sid, claimed_ts, lease }) {
  await c.set(`${redisPrefix()}alias:${name}`, JSON.stringify({ alias_claim: name, sid, claimed_ts, lease }))
}
async function seedOldLock(c, id, { resource, ns = 'path', holder_alias, acquired_ts, ttl_s = 0, lease, note }) {
  const rec = { resource, ns, holder_alias, acquired_ts, ttl_s, lease }
  if (note) rec.note = note
  await c.set(`${redisPrefix()}lock:${id}`, JSON.stringify(rec))
}

async function getJson(c, key) {
  const s = await c.get(key)
  return s == null ? null : JSON.parse(s)
}

t('apply: 锁 holder 仅靠 self 记录反查（无 alias: 散键）→ 落 holder_sid', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  // 只种 self、不种 alias: 散键 → 反查必须经第③层 selfAliasIndex 回落才能命中。
  await seedOldSelf(c, 's-solo', { alias: 'solo-fox', ts: '2026-06-01T00:00:00.000Z', beat_ts: 1717200000000 })
  await seedOldLock(c, 'lock-solo', { resource: 'src/solo', holder_alias: 'solo-fox', acquired_ts: '2026-06-01T00:02:00.000Z', lease: 'lks' })

  await migrate({ apply: true })

  const lock = await getJson(c, `${p}lock:lock-solo`)
  assert.ok(lock, '锁仍在（self 反查命中）')
  assert.equal(lock.holder_sid, 's-solo', 'holder_sid 经 self alias 索引（③层）反查落地')
})

t('健壮: 畸形 status / alias / lock JSON 各自跳过并计数', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  await c.set(`${p}session:status:s-bad`, '{bad json')
  await c.set(`${p}alias:bad-name`, 'not json at all')
  await c.set(`${p}lock:lock-bad`, '{{{')

  const report = await migrate({ apply: true })
  assert.equal(report.status.malformed, 1, '畸形 status 计入 malformed')
  assert.equal(report.alias.malformed, 1, '畸形 alias 计入 malformed')
  assert.equal(report.lock.malformed, 1, '畸形 lock 计入 malformed')
  // 畸形键不被误删（无法解析 → 不动它，避免毁坏未知数据）。
  assert.equal(await c.get(`${p}lock:lock-bad`), '{{{', '畸形 lock 键不被删除')
})

t('健壮: alias 认领记录缺 sid → 按畸形计、不写 HASH、不删旧键', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  // 合法 JSON 但无 sid（无意义的认领记录）→ 不应迁入 HASH。
  await c.set(`${p}alias:no-sid`, JSON.stringify({ alias_claim: 'no-sid', claimed_ts: 't', lease: 'lz' }))

  const report = await migrate({ apply: true })
  assert.equal(report.alias.malformed, 1, '缺 sid 的 alias 按 malformed 计')
  assert.equal(report.alias.migratedToHash, 0, '不迁入 HASH')
  assert.equal(await c.exists(`${p}aliases`), 0, 'aliases HASH 未被创建')
})

t('apply: self 转新格式（beat→子键、有 version、status 并入、无 state、无 beat_ts 字段）', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  await seedOldSelf(c, 's-amber', { alias: 'amber-fox', ts: '2026-06-01T00:00:00.000Z', beat_ts: 1717200000000 })
  await seedOldStatus(c, 's-amber', { alias: 'amber-fox', text: '工作中', ts: '2026-06-01T00:05:00.000Z' })

  await migrate({ apply: true })

  const self = await getJson(c, `${p}session:self:s-amber`)
  assert.ok(self, 'self 主记录仍在')
  assert.equal(Object.prototype.hasOwnProperty.call(self, 'beat_ts'), false, 'self 不再有 beat_ts 字段')
  assert.equal(Object.prototype.hasOwnProperty.call(self, 'state'), false, 'self 不再有 state 字段')
  assert.equal(self.version, 1, '补 version=1')
  assert.equal(self.alias, 'amber-fox', 'alias 保留')
  assert.equal(self.status_text, '工作中', 'status 并入 status_text')
  assert.equal(self.status_ts, '2026-06-01T00:05:00.000Z', 'status_ts 并入')
  // beat 抽进独立子键（裸数值字符串）。
  const beat = await c.get(`${p}session:self:s-amber:beat`)
  assert.equal(Number(beat), 1717200000000, 'beat_ts 值写进 :beat 子键')
})

t('apply: 旧独立 status 键迁移后被删除（不成孤儿）', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  await seedOldSelf(c, 's-amber', { alias: 'amber-fox', ts: '2026-06-01T00:00:00.000Z', beat_ts: 1717200000000 })
  await seedOldStatus(c, 's-amber', { alias: 'amber-fox', text: '工作中', ts: '2026-06-01T00:05:00.000Z' })

  await migrate({ apply: true })

  assert.equal(await c.get(`${p}session:status:s-amber`), null, '旧 status 独立键已删')
})

t('apply: 分散 alias 键 → aliases HASH（正确 field + version:1）+ 旧键删', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  await seedOldAlias(c, 'amber-fox', { sid: 's-amber', claimed_ts: '2026-06-01T00:00:00.000Z', lease: 'lease-uuid-1' })
  await seedOldAlias(c, 'jade-owl', { sid: 's-jade', claimed_ts: '2026-06-01T00:01:00.000Z', lease: 'lease-uuid-2' })

  await migrate({ apply: true })

  // aliases HASH 有正确 field。
  const amber = JSON.parse(await c.hGet(`${p}aliases`, 'amber-fox'))
  assert.deepEqual(amber, { version: 1, sid: 's-amber', claimed_ts: '2026-06-01T00:00:00.000Z' })
  const jade = JSON.parse(await c.hGet(`${p}aliases`, 'jade-owl'))
  assert.deepEqual(jade, { version: 1, sid: 's-jade', claimed_ts: '2026-06-01T00:01:00.000Z' })
  // 旧分散键已删。
  assert.equal(await c.get(`${p}alias:amber-fox`), null, '旧 alias:amber-fox 键已删')
  assert.equal(await c.get(`${p}alias:jade-owl`), null, '旧 alias:jade-owl 键已删')
})

t('apply: 锁 holder_alias 可反查 → 落 holder_sid', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  // 持有者 amber-fox 有对应 self（活）→ 可反查 sid。
  await seedOldSelf(c, 's-amber', { alias: 'amber-fox', ts: '2026-06-01T00:00:00.000Z', beat_ts: 1717200000000 })
  await seedOldAlias(c, 'amber-fox', { sid: 's-amber', claimed_ts: '2026-06-01T00:00:00.000Z', lease: 'lz' })
  await seedOldLock(c, 'lock-1', { resource: 'src/auth', holder_alias: 'amber-fox', acquired_ts: '2026-06-01T00:02:00.000Z', lease: 'lk1', note: 'wip' })

  await migrate({ apply: true })

  const lock = await getJson(c, `${p}lock:lock-1`)
  assert.ok(lock, '锁记录仍在（holder 可寻址）')
  assert.equal(lock.holder_sid, 's-amber', 'holder_sid 经反查落地')
  assert.equal(lock.holder_alias, 'amber-fox', 'holder_alias 保留作展示快照')
  assert.equal(lock.resource, 'src/auth', '其余字段不动')
  assert.equal(lock.note, 'wip', 'note 保留')
})

t('apply: 锁 holder 不可寻址（无 self/无 alias 映射）→ 失效锁被删', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  // 持有者 ghost-wolf 无任何 self / alias 映射 → 不可寻址 → 锁应被删除回收。
  await seedOldLock(c, 'lock-dead', { resource: 'src/ghost', holder_alias: 'ghost-wolf', acquired_ts: '2026-06-01T00:02:00.000Z', lease: 'lk2' })

  await migrate({ apply: true })

  assert.equal(await c.get(`${p}lock:lock-dead`), null, '不可寻址 holder 的锁被删除')
})

t('幂等: 再跑一次无变化、不报错', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  await seedOldSelf(c, 's-amber', { alias: 'amber-fox', ts: '2026-06-01T00:00:00.000Z', beat_ts: 1717200000000 })
  await seedOldStatus(c, 's-amber', { alias: 'amber-fox', text: '工作中', ts: '2026-06-01T00:05:00.000Z' })
  await seedOldAlias(c, 'amber-fox', { sid: 's-amber', claimed_ts: '2026-06-01T00:00:00.000Z', lease: 'lz' })
  await seedOldLock(c, 'lock-1', { resource: 'src/auth', holder_alias: 'amber-fox', acquired_ts: '2026-06-01T00:02:00.000Z', lease: 'lk1' })

  await migrate({ apply: true })
  // 快照第一次迁移后的全状态。
  const selfAfter1 = await c.get(`${p}session:self:s-amber`)
  const beatAfter1 = await c.get(`${p}session:self:s-amber:beat`)
  const aliasAfter1 = await c.hGet(`${p}aliases`, 'amber-fox')
  const lockAfter1 = await c.get(`${p}lock:lock-1`)

  // 第二次迁移：报告应全 0 实质转换，且数据逐字节不变。
  const report2 = await migrate({ apply: true })
  assert.equal(report2.self.beatExtracted, 0, '第二次无 beat 抽取')
  assert.equal(report2.self.stateRemoved, 0, '第二次无 state 删除')
  assert.equal(report2.self.versionAdded, 0, '第二次无 version 补充')
  assert.equal(report2.self.statusMerged, 0, '第二次无 status 合并')
  assert.equal(report2.self.alreadyNew, 1, 'self 已是新格式')
  assert.equal(report2.status.scanned, 0, '旧 status 键已删 → 第二次扫不到')
  assert.equal(report2.alias.migratedToHash, 0, '第二次无新别名迁入')
  assert.equal(report2.lock.sidResolved, 0, '第二次无新锁 sid 反查')
  assert.equal(report2.lock.alreadyHadSid, 1, '锁已有 holder_sid')

  assert.equal(await c.get(`${p}session:self:s-amber`), selfAfter1, 'self 逐字节不变')
  assert.equal(await c.get(`${p}session:self:s-amber:beat`), beatAfter1, ':beat 子键不变')
  assert.equal(await c.hGet(`${p}aliases`, 'amber-fox'), aliasAfter1, 'aliases field 不变')
  assert.equal(await c.get(`${p}lock:lock-1`), lockAfter1, '锁不变')
})

t('dry-run: 默认不改数据，只报告', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  await seedOldSelf(c, 's-amber', { alias: 'amber-fox', ts: '2026-06-01T00:00:00.000Z', beat_ts: 1717200000000 })
  await seedOldStatus(c, 's-amber', { alias: 'amber-fox', text: '工作中', ts: '2026-06-01T00:05:00.000Z' })
  await seedOldAlias(c, 'amber-fox', { sid: 's-amber', claimed_ts: '2026-06-01T00:00:00.000Z', lease: 'lz' })
  await seedOldLock(c, 'lock-1', { resource: 'src/auth', holder_alias: 'amber-fox', acquired_ts: '2026-06-01T00:02:00.000Z', lease: 'lk1' })

  const selfBefore = await c.get(`${p}session:self:s-amber`)
  const report = await migrate({ apply: false }) // 默认 dry-run

  assert.equal(report.apply, false, '报告标记 dry-run')
  // 报告统计到将要做的转换（非 0），证明扫描真执行。
  assert.equal(report.self.beatExtracted, 1, '预览统计到 beat 抽取')
  assert.equal(report.self.stateRemoved, 1, '预览统计到 state 删除')
  // 但数据一字未改。
  assert.equal(await c.get(`${p}session:self:s-amber`), selfBefore, 'self 未被 dry-run 改动')
  assert.equal(await c.get(`${p}session:self:s-amber:beat`), null, 'dry-run 未建 :beat 子键')
  assert.equal(await c.get(`${p}session:status:s-amber`), JSON.stringify({ alias: 'amber-fox', text: '工作中', ts: '2026-06-01T00:05:00.000Z' }), 'dry-run 未删旧 status 键')
  assert.equal(await c.exists(`${p}aliases`), 0, 'dry-run 未建 aliases HASH')
  const lock = await getJson(c, `${p}lock:lock-1`)
  assert.equal(Object.prototype.hasOwnProperty.call(lock, 'holder_sid'), false, 'dry-run 未给锁加 holder_sid')
})

t('健壮: 畸形 JSON 跳过并计数，不中断', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  await c.set(`${p}session:self:s-bad`, '{not valid json')
  await seedOldSelf(c, 's-ok', { alias: 'ok-fox', ts: '2026-06-01T00:00:00.000Z', beat_ts: 1717200000000 })

  const report = await migrate({ apply: true })
  assert.equal(report.self.malformed, 1, '畸形 self 计入 malformed')
  // 正常 self 仍被迁移。
  const ok = await getJson(c, `${p}session:self:s-ok`)
  assert.equal(ok.version, 1, '畸形项不阻断后续正常项迁移')
})

t('作用域: SCAN session:self:* 不把 :beat 子键当 self 处理', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  // 已部分迁移的 self（已有 :beat 子键、无 beat_ts 字段、无 version）→ 第二族扫描时
  // :beat 子键命中 glob 但须被结构化分区剔除，绝不当作 self 主键处理。
  await c.set(`${p}session:self:s-partial`, JSON.stringify({ alias: 'p-fox', session_id: 's-partial', ts: '2026-06-01T00:00:00.000Z' }))
  await c.set(`${p}session:self:s-partial:beat`, '1717200000000')

  const report = await migrate({ apply: true })
  // 只统计到 1 个 self（主键），不把 :beat 子键算成第二个 self。
  assert.equal(report.self.scanned, 1, ':beat 子键不被当 self 计数')
  // 已存在的 :beat 子键不被覆盖、不被误删。
  assert.equal(await c.get(`${p}session:self:s-partial:beat`), '1717200000000', ':beat 子键保持')
  // self 主键补 version（它本就缺）。
  const self = await getJson(c, `${p}session:self:s-partial`)
  assert.equal(self.version, 1, 'self 主键正常补 version')
})

t('幂等: 已有 :beat 子键的 self 不重复抽取 beat', async () => {
  const c = await getRedisClient()
  const p = redisPrefix()
  // self 仍有旧 beat_ts 字段，但 :beat 子键已存在（半迁移态）→ 不覆盖子键，只删字段。
  await c.set(`${p}session:self:s-x`, JSON.stringify({ alias: 'x-fox', session_id: 's-x', ts: 't', state: 'active', beat_ts: 999 }))
  await c.set(`${p}session:self:s-x:beat`, '1717200000000')

  const report = await migrate({ apply: true })
  assert.equal(report.self.beatExtracted, 0, ':beat 子键已存在 → 不抽取')
  assert.equal(await c.get(`${p}session:self:s-x:beat`), '1717200000000', '已有 :beat 子键不被旧 beat_ts 覆盖')
  const self = await getJson(c, `${p}session:self:s-x`)
  assert.equal(Object.prototype.hasOwnProperty.call(self, 'beat_ts'), false, '旧 beat_ts 字段仍被删除')
})
