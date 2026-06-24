// 差分 parity harness —— spike 产物。
//
// 对同一个 Redis,同样的操作,经 Bun-native shim 与 @redis/client(oracle)各跑一遍,逐项断言结果相等。
// 直接验证「Bun-native shim 能否忠实复现 node-redis 语义」——self-consistent 不算数,以 node-redis 为独立 oracle。
//
// 跑:`cd exp/bun-native-redis && bun scripts/parity-harness.mjs`
//   依赖 @redis/client(从 plugins/intercom/node_modules 解析,见下 ORACLE 路径)。需本地 Redis 在 127.0.0.1:6379。
import { createClient as bunCreate } from './shim.mjs'

const ORACLE = '../../../plugins/intercom/node_modules/@redis/client/dist/index.js'
const { createClient: nodeCreate } = await import(new URL(ORACLE, import.meta.url).href)

const NS = 'intercom:{exp-bun-parity}:'
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const results = []
const check = (name, a, b) => results.push({ name, ok: eq(a, b), bun: a, node: b })

const bun = bunCreate({ url: 'redis://127.0.0.1:6379' }); await bun.connect()
const nod = nodeCreate({ url: 'redis://127.0.0.1:6379' }); nod.on('error', () => {}); await nod.connect()
const clean = async () => { for (const c of [bun, nod]) for await (const k of c.scanIterator({ MATCH: NS + '*', COUNT: 500 })) await c.del(k) }
await clean()

check('set', await bun.set(NS + 'k', 'hi'), await nod.set(NS + 'k', 'hi'))
check('get', await bun.get(NS + 'k'), await nod.get(NS + 'k'))
check('get-missing', await bun.get(NS + 'nope'), await nod.get(NS + 'nope'))

const LUA = "return {KEYS[1], ARGV[1], {1,2}, redis.call('GET',KEYS[1])}"
check('eval-nested', await bun.eval(LUA, { keys: [NS + 'k'], arguments: ['a'] }), await nod.eval(LUA, { keys: [NS + 'k'], arguments: ['a'] }))
check('eval-status', await bun.eval("return redis.call('SET',KEYS[1],'x')", { keys: [NS + 's'], arguments: [] }), await nod.eval("return redis.call('SET',KEYS[1],'x')", { keys: [NS + 's'], arguments: [] }))
check('eval-nil', await bun.eval("return redis.call('GET',KEYS[1])", { keys: [NS + 'nope'], arguments: [] }), await nod.eval("return redis.call('GET',KEYS[1])", { keys: [NS + 'nope'], arguments: [] }))

await bun.sAdd(NS + 'set', ['a', 'b', 'c']); await nod.sAdd(NS + 'set2', ['a', 'b', 'c'])
check('sMembers-sorted', (await bun.sMembers(NS + 'set')).sort(), (await nod.sMembers(NS + 'set2')).sort())
check('sIsMember', await bun.sIsMember(NS + 'set', 'a'), await nod.sIsMember(NS + 'set2', 'a'))
check('sCard', await bun.sCard(NS + 'set'), await nod.sCard(NS + 'set2'))

await bun.hSet(NS + 'h', 'f1', 'v1'); await nod.hSet(NS + 'h2', 'f1', 'v1')
check('hGet', await bun.hGet(NS + 'h', 'f1'), await nod.hGet(NS + 'h2', 'f1'))
check('hGetAll', await bun.hGetAll(NS + 'h'), await nod.hGetAll(NS + 'h2'))
check('hGetAll-empty', await bun.hGetAll(NS + 'noh'), await nod.hGetAll(NS + 'noh2'))
check('hSetNX-new', await bun.hSetNX(NS + 'h', 'f2', 'v2'), await nod.hSetNX(NS + 'h2', 'f2', 'v2'))
check('hSetNX-exists', await bun.hSetNX(NS + 'h', 'f1', 'zzz'), await nod.hSetNX(NS + 'h2', 'f1', 'zzz'))
check('hmGet', await bun.hmGet(NS + 'h', ['f1', 'f2', 'fx']), await nod.hmGet(NS + 'h2', ['f1', 'f2', 'fx']))

await bun.eval("redis.call('ZADD',KEYS[1],1,'id1'); redis.call('ZADD',KEYS[1],2,'id2'); return 1", { keys: [NS + 'z'], arguments: [] })
await nod.eval("redis.call('ZADD',KEYS[1],1,'id1'); redis.call('ZADD',KEYS[1],2,'id2'); return 1", { keys: [NS + 'z2'], arguments: [] })
check('zRangeByScore', await bun.zRangeByScore(NS + 'z', '-inf', '+inf'), await nod.zRangeByScore(NS + 'z2', '-inf', '+inf'))
check('zRangeWithScores-last', await bun.zRangeWithScores(NS + 'z', -1, -1), await nod.zRangeWithScores(NS + 'z2', -1, -1))

const bk = []; for await (const k of bun.scanIterator({ MATCH: NS + '*', COUNT: 5 })) bk.push(k)
const nk = []; for await (const k of nod.scanIterator({ MATCH: NS + '*', COUNT: 5 })) nk.push(k)
check('scanIterator-keyset', bk.sort(), nk.sort())

await clean()
await bun.quit(); await nod.quit()

let pass = 0, fail = 0
for (const r of results) {
  if (r.ok) { pass++; console.log('  ✓', r.name) } else { fail++; console.log('  ✗', r.name, '\n      bun :', JSON.stringify(r.bun), '\n      node:', JSON.stringify(r.node)) }
}
console.log(`\n  PARITY: ${pass} pass, ${fail} fail / ${results.length}`)
process.exit(fail ? 1 : 0)
