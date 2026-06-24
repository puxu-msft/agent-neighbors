// pub/sub 探针 —— spike 产物。证明 Bun 的 pub/sub 边界。
//
// 结论(见 ../FINDINGS.md §「唯一限制」):
//   ✓ subscribe(channel, cb)  —— 受支持,签名同 node-redis,投递 (message, channel),收得到 keyspace 通知。
//   ✗ psubscribe(pattern, cb) —— Bun 不支持模式订阅回调:psubscribe 收变长字符串模式、不收回调 → 抛
//     "Expected additional arguments to be a string or buffer for 'psubscribe'."
//
// 跑:`cd exp/bun-native-redis && bun scripts/psubscribe-probe.mjs`。需本地 Redis。
import { RedisClient } from 'bun'

const NS = 'intercom:{exp-bun-psub}:'
const pub = new RedisClient('redis://127.0.0.1:6379')
const sub = new RedisClient('redis://127.0.0.1:6379') // 专用订阅连接(订阅模式独占连接)
await pub.send('CONFIG', ['SET', 'notify-keyspace-events', 'KEA'])

// 1) exact subscribe(channel, cb) —— 受支持
let exact = null
await sub.subscribe('__keyspace@0__:' + NS + 'exact', (message, channel) => { exact = { message, channel } })
await new Promise((r) => setTimeout(r, 120))
await pub.send('SET', [NS + 'exact', 'v'])
await new Promise((r) => setTimeout(r, 250))
console.log('subscribe(channel, cb) keyspace 投递:', JSON.stringify(exact), '→', exact ? '✓ 支持' : '✗ 未收到')

// 2) psubscribe(pattern, cb) —— 不支持(预期抛)
const sub2 = new RedisClient('redis://127.0.0.1:6379')
try {
  await sub2.psubscribe('__keyspace@0__:' + NS + 'room:*:z', () => {})
  console.log('psubscribe(pattern, cb): 未抛(意外)')
} catch (e) {
  console.log('psubscribe(pattern, cb): ✗ 抛 →', e.message)
}

for await (const k of (async function* () {
  let c = '0'; do { const [n, ks] = await pub.send('SCAN', [c, 'MATCH', NS + '*', 'COUNT', '100']); c = n; for (const k of ks) yield k } while (c !== '0')
})()) await pub.send('DEL', [k])
pub.close(); sub.close(); sub2.close()
process.exit(0)
