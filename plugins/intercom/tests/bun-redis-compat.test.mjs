// tests/bun-redis-compat.test.mjs
// 差分契约:bun-redis-compat shim(over Bun.RedisClient)对 @redis/client(独立 oracle)逐命令断言等价。
// shim 的语义忠实**不靠自洽**——以 node-redis 真实返回为 oracle。covers ~24 方法 + 全部 RESP3 形状归一点
// + exact subscribe 投递。仅在 bun runtime 下有意义(Bun.RedisClient 不存在于 node)→ node 下整体跳过。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createClient as nodeCreate } from '@redis/client'

const isBun = typeof Bun !== 'undefined'
const NS = 'intercom:{test-bun-compat}:'
const URL = 'redis://127.0.0.1:6379'

// 顶层建连(非 before 钩子)——使 skip 判定在测试定义时即知真实就绪态(钩子在定义后才跑)。
let bun, nod, ready = false
let shimCreate
if (isBun) {
  try {
    ;({ createClient: shimCreate } = await import('../lib/bun-redis-compat/index.mjs'))
    bun = shimCreate({ url: URL }); await bun.connect()
    nod = nodeCreate({ url: URL }); nod.on('error', () => {}); await nod.connect()
    ready = true
  } catch { ready = false }
}
after(async () => {
  if (!ready) return
  for (const c of [bun, nod]) { try { for await (const k of c.scanIterator({ MATCH: NS + '*', COUNT: 500 })) await c.del(k) } catch {} }
  try { await bun.quit() } catch {}
  try { await nod.quit() } catch {}
})

const skipReason = !isBun ? 'non-bun runtime（Bun.RedisClient 不可用）' : (!ready ? 'Redis 不可达' : false)
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 差分断言:同操作经 shim 与 oracle 各跑,JSON 相等。
const eq = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b))

t('string: set / get / get-missing', async () => {
  eq(await bun.set(NS + 'k', 'hi'), await nod.set(NS + 'k', 'hi'))
  eq(await bun.get(NS + 'k'), await nod.get(NS + 'k'))
  eq(await bun.get(NS + 'nope'), await nod.get(NS + 'nope'))
})

t('exists → boolean (RESP3 归一)', async () => {
  await bun.set(NS + 'e', '1'); await nod.set(NS + 'e2', '1')
  eq(await bun.exists(NS + 'e'), await nod.exists(NS + 'e2'))
  eq(await bun.exists(NS + 'missing'), await nod.exists(NS + 'missing2'))
})

t('eval: nested array / status OK / nil + keys&arguments', async () => {
  const LUA = "return {KEYS[1], ARGV[1], {1,2}, redis.call('GET',KEYS[1])}"
  eq(await bun.eval(LUA, { keys: [NS + 'k'], arguments: ['a'] }), await nod.eval(LUA, { keys: [NS + 'k'], arguments: ['a'] }))
  eq(await bun.eval("return redis.call('SET',KEYS[1],'x')", { keys: [NS + 's'], arguments: [] }),
     await nod.eval("return redis.call('SET',KEYS[1],'x')", { keys: [NS + 's'], arguments: [] }))
  eq(await bun.eval("return redis.call('GET',KEYS[1])", { keys: [NS + 'nope'], arguments: [] }),
     await nod.eval("return redis.call('GET',KEYS[1])", { keys: [NS + 'nope'], arguments: [] }))
})

t('set: sAdd / sMembers / sIsMember / sCard / sRem', async () => {
  await bun.sAdd(NS + 'set', ['a', 'b', 'c']); await nod.sAdd(NS + 'set2', ['a', 'b', 'c'])
  eq((await bun.sMembers(NS + 'set')).sort(), (await nod.sMembers(NS + 'set2')).sort())
  eq(await bun.sIsMember(NS + 'set', 'a'), await nod.sIsMember(NS + 'set2', 'a'))
  eq(await bun.sIsMember(NS + 'set', 'zzz'), await nod.sIsMember(NS + 'set2', 'zzz'))
  eq(await bun.sCard(NS + 'set'), await nod.sCard(NS + 'set2'))
  eq(await bun.sRem(NS + 'set', 'a'), await nod.sRem(NS + 'set2', 'a'))
})

t('hash: hSet / hGet / hGetAll / hGetAll-empty / hSetNX / hmGet / hKeys / hLen / hExists / hDel', async () => {
  await bun.hSet(NS + 'h', 'f1', 'v1'); await nod.hSet(NS + 'h2', 'f1', 'v1')
  eq(await bun.hGet(NS + 'h', 'f1'), await nod.hGet(NS + 'h2', 'f1'))
  eq(await bun.hGetAll(NS + 'h'), await nod.hGetAll(NS + 'h2'))
  eq(await bun.hGetAll(NS + 'noh'), await nod.hGetAll(NS + 'noh2')) // 空 → {}
  eq(await bun.hSetNX(NS + 'h', 'f2', 'v2'), await nod.hSetNX(NS + 'h2', 'f2', 'v2')) // 新 → true
  eq(await bun.hSetNX(NS + 'h', 'f1', 'zzz'), await nod.hSetNX(NS + 'h2', 'f1', 'zzz')) // 存在 → false
  eq(await bun.hmGet(NS + 'h', ['f1', 'f2', 'fx']), await nod.hmGet(NS + 'h2', ['f1', 'f2', 'fx']))
  eq([...await bun.hKeys(NS + 'h')].sort(), [...await nod.hKeys(NS + 'h2')].sort()) // 字段名集(顺序无关)
  eq(await bun.hLen(NS + 'h'), await nod.hLen(NS + 'h2')) // 2（数字）
  eq(await bun.hLen(NS + 'noh'), await nod.hLen(NS + 'noh2')) // 缺键 → 0
  eq(await bun.hExists(NS + 'h', 'f1'), await nod.hExists(NS + 'h2', 'f1'))
  eq(await bun.hExists(NS + 'h', 'fx'), await nod.hExists(NS + 'h2', 'fx'))
  eq(await bun.hDel(NS + 'h', 'f1'), await nod.hDel(NS + 'h2', 'f1'))
})

t('zset: zRangeByScore / zRangeWithScores (形状归一)', async () => {
  const Z = "redis.call('ZADD',KEYS[1],1,'id1'); redis.call('ZADD',KEYS[1],2,'id2'); return 1"
  await bun.eval(Z, { keys: [NS + 'z'], arguments: [] }); await nod.eval(Z, { keys: [NS + 'z2'], arguments: [] })
  eq(await bun.zRangeByScore(NS + 'z', '-inf', '+inf'), await nod.zRangeByScore(NS + 'z2', '-inf', '+inf'))
  eq(await bun.zRangeWithScores(NS + 'z', -1, -1), await nod.zRangeWithScores(NS + 'z2', -1, -1)) // [{value,score}]
  eq(await bun.zRangeWithScores(NS + 'z', 0, -1), await nod.zRangeWithScores(NS + 'z2', 0, -1))
})

t('scanIterator: 等价 keyset', async () => {
  await bun.set(NS + 'sc:1', 'a'); await bun.set(NS + 'sc:2', 'b')
  const bk = []; for await (const k of bun.scanIterator({ MATCH: NS + 'sc:*', COUNT: 5 })) bk.push(k)
  const nk = []; for await (const k of nod.scanIterator({ MATCH: NS + 'sc:*', COUNT: 5 })) nk.push(k)
  eq(bk.sort(), nk.sort())
})

t('pub/sub: exact subscribe(channel, cb) 收 keyspace 通知;pSubscribe 抛', async () => {
  await bun.configSet('notify-keyspace-events', 'KEA')
  const sub = bun.duplicate()
  let got = null
  await sub.subscribe('__keyspace@0__:' + NS + 'psk', (message, channel) => { got = { message, channel } })
  await new Promise((r) => setTimeout(r, 120))
  await bun.set(NS + 'psk', 'x')
  await new Promise((r) => setTimeout(r, 250))
  assert.ok(got && got.message === 'set', `exact subscribe 应收到 keyspace set 通知,实际 ${JSON.stringify(got)}`)
  await assert.rejects(() => sub.pSubscribe('p:*', () => {}), /not supported by Bun pub\/sub/, 'pSubscribe 应抛清晰错误')
  try { await sub.quit() } catch {}
})
