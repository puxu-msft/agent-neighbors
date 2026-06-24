// node-redis 兼容 shim over Bun.RedisClient —— spike 产物（非生产代码）。
//
// 目的：证明用 Bun 内置 Redis 客户端（`Bun.RedisClient`，加载 0ms、connect+首命令 ~0.6ms）
// 背后实现 storage 适配器/pump 现在依赖的 node-redis 接口是可行的——把 RESP3-vs-RESP2 的返回形状
// 差异在这一层归一，适配器代码可零改。仅覆盖代码库实际用到的 API 面（见 ../FINDINGS.md §「API 面」）。
//
// 跑：`bun scripts/parity-harness.mjs`（差分对比本 shim vs @redis/client）。
import { RedisClient } from 'bun'

function wrap(client) {
  const api = {
    _raw: client,
    on() { return api }, // Bun 内部处理错误事件；node-redis .on('error') 在此 no-op
    async connect() { await client.send('PING', []); return api },
    async quit() { client.close() },

    // EVAL：node-redis eval(script, {keys, arguments}) → Bun send('EVAL', [script, numkeys, ...keys, ...args])
    async eval(script, { keys = [], arguments: args = [] } = {}) {
      return client.send('EVAL', [script, String(keys.length), ...keys, ...args])
    },

    // scanIterator：node-redis 产出单个 key；这里用 SCAN 游标循环生成
    async *scanIterator({ MATCH, COUNT = 10 } = {}) {
      let cursor = '0'
      do {
        const a = [cursor]
        if (MATCH) a.push('MATCH', MATCH)
        a.push('COUNT', String(COUNT))
        const [next, keys] = await client.send('SCAN', a)
        cursor = next
        for (const k of keys) yield k
      } while (cursor !== '0')
    },

    async get(k) { return client.send('GET', [k]) },
    async set(k, v) { return client.send('SET', [k, String(v)]) },
    async del(k) { const keys = Array.isArray(k) ? k : [k]; return keys.length ? client.send('DEL', keys) : 0 },
    async flushDb() { return client.send('FLUSHDB', []) },
    async configSet(p, v) { return client.send('CONFIG', ['SET', p, v]) },

    async sAdd(k, m) { return client.send('SADD', [k, ...(Array.isArray(m) ? m : [m])]) },
    async sRem(k, m) { return client.send('SREM', [k, ...(Array.isArray(m) ? m : [m])]) },
    async sMembers(k) { return client.send('SMEMBERS', [k]) },
    async sIsMember(k, m) { return !!(await client.send('SISMEMBER', [k, m])) }, // RESP3 已返 bool；!! 兜底 RESP2
    async sCard(k) { return client.send('SCARD', [k]) },

    async hGet(k, f) { return client.send('HGET', [k, f]) },
    async hSet(k, f, v) { return client.send('HSET', [k, f, String(v)]) },
    async hSetNX(k, f, v) { return !!(await client.send('HSETNX', [k, f, String(v)])) }, // 归一 1/0 → bool
    async hGetAll(k) { return client.send('HGETALL', [k]) }, // RESP3 Map → 对象（与 node-redis v4 同）
    async hmGet(k, fs) { return client.send('HMGET', [k, ...fs]) },
    async hDel(k, f) { return client.send('HDEL', [k, ...(Array.isArray(f) ? f : [f])]) },

    async zRangeByScore(k, min, max) { return client.send('ZRANGEBYSCORE', [k, String(min), String(max)]) },
    async zRangeWithScores(k, start, stop) {
      const r = await client.send('ZRANGE', [k, String(start), String(stop), 'WITHSCORES'])
      // Bun(RESP3) 返 [[member,score],...] 成对；node-redis 返 [{value,score}]
      if (Array.isArray(r) && Array.isArray(r[0])) return r.map(([value, score]) => ({ value, score: Number(score) }))
      const out = []; for (let i = 0; i < r.length; i += 2) out.push({ value: r[i], score: Number(r[i + 1]) }); return out
    },

    // pub/sub：exact-channel subscribe(channel, cb) 是 Bun 受支持形态、签名同 node-redis（投递 (message, channel)）。
    // ⚠️ pSubscribe（模式订阅）Bun 不支持——见 ../FINDINGS.md §「唯一限制」。此处保留以暴露调用即抛。
    duplicate() { return wrap(new RedisClient(client.url || 'redis://127.0.0.1:6379')) },
    async subscribe(ch, listener) { return client.subscribe(ch, listener) },
    async pSubscribe(pat, listener) { return client.psubscribe(pat, listener) }, // Bun 会抛：psubscribe 不收回调
  }
  return api
}

export function createClient({ url = 'redis://127.0.0.1:6379' } = {}) { return wrap(new RedisClient(url)) }
