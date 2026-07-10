// per-sid 注册哨兵测试(deferred-backlog #1 根治):registerSession 跨进程并发同 sid 时,redis 哨兵串行化——
// 抢到者挑名、没抢到者复用其别名,故会话只留 1 个别名(非「各挑一名→2 合法次名」的双认领)。
// 手法:直调 registerSession(绕过 ensureSessionRegistered 的同进程 single-flight)两次并发;哨兵在 redis 共享,
// 故一个测试进程内的两次并发即正确模拟两操作系统进程(single-flight 是进程内 Map、挡不到 registerSession 直调)。
// 非空性:去掉哨兵(registerSession 直接 return registerSessionImpl),两并发各 pickAndClaimAlias 一个不同随机名 → names=2 → 本测试红。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerSession, readSelf } from '../lib/identity.mjs'
import { getSessionStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'

const NS = 'test-register-sentinel'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const t = (name, fn) => test(name, { skip: redisUp ? false : 'Redis 不可达，跳过' }, fn)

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
})

t('跨进程并发注册同 sid → 哨兵串行化:复用同别名、names 只 1 个(非双认领)', async () => {
  const sid = 'race-sid-0000-1111-2222-333344445555'
  // 两次并发 registerSession = 模拟两进程(哨兵在 redis 共享故正确串行化)。
  const [a1, a2] = await Promise.all([registerSession(sid), registerSession(sid)])
  assert.equal(a1, a2, '两并发注册应复用同一别名(哨兵串行化,winner 挑名 / loser 复用)')
  const names = Object.keys(await getSessionStore().getNames(sid))
  assert.equal(names.length, 1, '只 1 个别名(无跨进程双认领);去掉哨兵此处会是 2')
  assert.equal((await readSelf(sid))?.alias, a1, 'self 指向该唯一别名')
})

t('注册完成后哨兵已释放(不留死锁;winner finally del)', async () => {
  const sid = 'race-sid-cleanup-0000-1111-2222-3333'
  await registerSession(sid)
  const held = await (await getRedisClient()).exists?.(`${redisPrefix()}register:${sid}`)
  // exists 返回数字(0/1);winner 在 finally del,故应为 0(或 undefined 若 shim 无 exists——退化只验注册成功)。
  if (held != null) assert.equal(Number(held), 0, '注册完成后哨兵键应已被 winner del')
  assert.ok((await readSelf(sid))?.alias, '会话已注册')
})

t('串行重复注册幂等:复用同别名、names 仍 1 个(哨兵不改幂等语义)', async () => {
  const sid = 'race-sid-idem-0000-1111-2222-3333'
  const a1 = await registerSession(sid)
  const a2 = await registerSession(sid) // 串行第二次:哨兵抢到→registerSessionImpl 幂等复用
  assert.equal(a2, a1, '串行重复注册复用同别名')
  assert.equal(Object.keys(await getSessionStore().getNames(sid)).length, 1, 'names 仍 1 个')
})

t('resume 并发(预存 self):loser 不返陈旧、两并发都复用现有别名、names 仍 1(I-1)', async () => {
  const sid = 'race-sid-resume-0000-1111-2222-3333'
  const existing = await registerSession(sid) // 先注册,留下 self(pre 非空)
  __resetStores() // 清进程内 single-flight/缓存,模拟新一批进程 resume 同 sid
  const [a1, a2] = await Promise.all([registerSession(sid), registerSession(sid)])
  assert.equal(a1, existing, 'resume loser/winner 都复用现有别名(不挑新名、不返陈旧)')
  assert.equal(a2, existing)
  assert.equal(Object.keys(await getSessionStore().getNames(sid)).length, 1, 'resume 并发 names 仍 1 个(无双认领)')
})
