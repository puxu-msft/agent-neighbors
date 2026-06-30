import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateAlias, writeSelf, readSelf, aliasForSession, resolveAlias, ensureSessionRegistered, resolveIdentity } from '../lib/identity.mjs'
import { ADJECTIVES, ANIMALS } from '../lib/aliases.mjs'
import { getAliasStore, getRoomStore, getSessionStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { PROJECT_RID } from '../lib/room.mjs'
import { claimAlias } from '../lib/alias-claim.mjs'

// 独立 namespace：与其它 Redis 测试文件并行跑、共享同一 DB 时靠前缀隔离键空间。
const NS = 'test-identity'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})
test('generateAlias 形如 形容词-动物 且避开已用', () => {
  const a = generateAlias([])
  assert.match(a, /^[a-z]+-[a-z]+(-\d+)?$/)
  assert.notEqual(generateAlias([a]), a)
})
test('base 全冲突时回退到带数字后缀', () => {
  // 仅占满全部 形容词-动物 基名：随机命中的 base 已被占用，
  // 走内层 for 循环的 base-n 数字后缀分支（identity.mjs L11），而非最终穷尽回退。
  const all = []
  for (const adj of ADJECTIVES) for (const ani of ANIMALS) all.push(`${adj}-${ani}`)
  const a = generateAlias(all)
  assert.match(a, /^[a-z]+-[a-z]+-\d+$/)
  assert.ok(!all.includes(a))
})
test('base 与 -2..-99 后缀全冲突时触发穷尽回退', () => {
  // 占满全部 base 以及它们的 -2..-99 后缀，使内层 for 循环也无可用名，
  // 强制走最终穷尽回退分支（identity.mjs L12-13：形容词[0]-动物-<随机>）。
  const all = new Set()
  for (const adj of ADJECTIVES) {
    for (const ani of ANIMALS) {
      const base = `${adj}-${ani}`
      all.add(base)
      for (let n = 2; n < 100; n++) all.add(`${base}-${n}`)
    }
  }
  const a = generateAlias([...all])
  assert.match(a, /^[a-z]+-[a-z]+-\d+$/)
  assert.ok(!all.has(a))
})
test('self 往返', async () => {
  await writeSelf('s1', 'amber-fox')
  assert.equal((await readSelf('s1')).alias, 'amber-fox')
  assert.equal(await aliasForSession('s1'), 'amber-fox')
  assert.equal(await aliasForSession('nope'), null)
})

// ── resolveIdentity：身份输入（别名 / sid，可选 @）→ {sid, alias}，别名优先；未知 → null ──
test('resolveIdentity：别名→{sid,alias}；sid→{sid,alias}；@ 前缀剥除；未知/非法→null', async () => {
  await claimAlias('amber-fox', 's1'); await writeSelf('s1', 'amber-fox') // 完整身份：alias 认领 + self 记录
  // ① 活别名 → 解析出持有者 sid
  assert.deepEqual(await resolveIdentity('amber-fox'), { alias: 'amber-fox', sid: 's1' })
  // ② 已知会话 sid → 反查展示名
  assert.deepEqual(await resolveIdentity('s1'), { sid: 's1', alias: 'amber-fox' })
  // ③ @ 前缀剥除后等价（别名与 sid 两路都剥）
  assert.deepEqual(await resolveIdentity('@amber-fox'), { alias: 'amber-fox', sid: 's1' })
  assert.deepEqual(await resolveIdentity('@s1'), { sid: 's1', alias: 'amber-fox' })
  // ④ 既非活别名也非已知 sid → null（调用方按语境报错）
  assert.equal(await resolveIdentity('ghost'), null)
  // ⑤ 非法字符集（路径穿越/控制字符）→ null（charset 守卫，绝不当 redis key）
  assert.equal(await resolveIdentity('../../etc/passwd'), null)
  assert.equal(await resolveIdentity('a:b'), null)
  assert.equal(await resolveIdentity(''), null)
  assert.equal(await resolveIdentity(null), null)
})

// ── 别名注册自愈（CRITICAL bug 修复，§6/§9）：SessionStart 单发若没打中，工具调用经 resolveAlias 自愈注册 ──

// 同 sid 在 AliasStore 里持有几个别名注册（应恒为 1，多于 1 即孤儿）。
// listClaims() 返回 [{ alias, version, sid, claimed_ts }]（阶段4：HASH 字段扁平结构，无 .obj/.alias_claim）。
async function claimsForSid(sid) {
  const claims = await getAliasStore().listClaims()
  return claims.filter((rec) => rec.sid === sid)
}

t('① 无 SessionStart 注册时 resolveAlias 自愈：注册并返回别名 + 写 session:self + 加入 __project__', async () => {
  const sid = 'heal-sid-1'
  assert.equal(await aliasForSession(sid), null, '前置：无 self 记录')
  const alias = await resolveAlias(sid, { tries: 1, gapMs: 0 })
  assert.match(alias, /^[a-z0-9-]+$/, '自愈返回有效别名')
  // session:self 被写
  assert.equal((await readSelf(sid))?.alias, alias, 'session:self 被写')
  // 已加入项目室
  assert.equal(await getRoomStore().isMember(PROJECT_RID, sid), true, '已加入 __project__')
  // alias→sid 认领落盘（寻址可解析）
  assert.equal(await getAliasStore().sidForAlias(alias), sid, '别名认领指向本 sid')
})

t('② 并发多次 resolveAlias 同 sid 只认领一个别名（single-flight，不产生孤儿）', async () => {
  const sid = 'heal-sid-2'
  const results = await Promise.all(
    Array.from({ length: 8 }, () => resolveAlias(sid, { tries: 1, gapMs: 0 })),
  )
  // 全部返回同一别名
  assert.equal(new Set(results).size, 1, '并发自愈应收敛到同一别名')
  // AliasStore 中本 sid 只有一个认领记录（无孤儿）
  const mine = await claimsForSid(sid)
  assert.equal(mine.length, 1, `本 sid 应只持有 1 个别名注册，实有 ${mine.length}（${mine.map((c) => c.alias).join(',')}）`)
  assert.equal(mine[0].alias, results[0], '唯一注册即返回的别名')
})

t('③ SessionStart 先注册后 resolveAlias 复用现有别名（不重认领）', async () => {
  const sid = 'heal-sid-3'
  const first = await ensureSessionRegistered(sid) // 模拟 SessionStart
  const resolved = await resolveAlias(sid, { tries: 1, gapMs: 0 })
  assert.equal(resolved, first, 'resolveAlias 复用 SessionStart 注册的别名')
  assert.equal((await claimsForSid(sid)).length, 1, '复用路径不产生第二个认领')
})

t('④ ensureSessionRegistered 幂等：重复调用复用别名、刷新 beat_ts、不重认领', async () => {
  const sid = 'heal-sid-4'
  const a1 = await ensureSessionRegistered(sid)
  const a2 = await ensureSessionRegistered(sid)
  assert.equal(a1, a2, '重复调用复用别名')
  assert.equal((await claimsForSid(sid)).length, 1, '幂等不产生孤儿')
  assert.equal(await getRoomStore().isMember(PROJECT_RID, sid), true, '仍是项目室成员')
})

t('⑤ resolveAlias 短轮询命中在途 SessionStart 记录则不自愈（快路径）', async () => {
  const sid = 'heal-sid-5'
  // 模拟在途 SessionStart：已写 self + claim（但此处直接造记录，验证轮询命中即返回、不进自愈分支）
  await claimAlias('teal-otter', sid)
  await writeSelf(sid, 'teal-otter')
  const resolved = await resolveAlias(sid, { tries: 8, gapMs: 50 })
  assert.equal(resolved, 'teal-otter', '轮询命中现有别名直接返回')
  assert.equal((await claimsForSid(sid)).length, 1, '未触发额外认领')
})


// ── Phase 2（takeover）：registerSession 把主名写进 names HASH（source:system） ──
t('ensureSessionRegistered 把主名写进 names HASH（source:system, version, by=自己）', async () => {
  const sid = 's-names-1'
  const alias = await ensureSessionRegistered(sid)
  const names = await getSessionStore().getNames(sid)
  assert.ok(names[alias], '主名在 names HASH')
  assert.equal(names[alias].source, 'system')
  assert.equal(names[alias].by, sid)
  assert.equal(typeof names[alias].version, 'number')
  assert.ok(names[alias].acquired_ts, '带 acquired_ts')
})
t('resume 不漂移 acquired_ts（幂等，已在则不覆盖）', async () => {
  const sid = 's-names-2'
  await ensureSessionRegistered(sid)
  const alias = await aliasForSession(sid)
  const ts1 = (await getSessionStore().getNames(sid))[alias].acquired_ts
  await new Promise((r) => setTimeout(r, 5))
  await ensureSessionRegistered(sid) // resume
  const ts2 = (await getSessionStore().getNames(sid))[alias].acquired_ts
  assert.equal(ts2, ts1, 'acquired_ts 不随 resume 漂移')
})
