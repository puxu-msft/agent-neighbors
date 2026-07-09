// bun-redis-compat — a node-redis-compatible `createClient` over Bun's built-in `Bun.RedisClient`.
//
// WHY: Bun ships a native Redis client (`Bun.RedisClient`) implemented in Zig — it loads in ~0ms
// (built into the runtime) and connects to localhost in well under a millisecond, versus a node-redis
// npm package which costs ~80ms just to load its module graph. For short-lived processes that open one
// Redis connection, do a little work and exit (e.g. CLI hooks), that load cost dominates. This module
// lets code written against node-redis (`@redis/client` v4) keep its exact call sites while running on
// Bun's native client — bridging the API-name and RESP3-vs-RESP2 shape differences in one thin layer.
//
// STANDALONE: depends ONLY on the `bun` builtin — no other imports. Self-contained so it can be lifted
// out into its own published package verbatim. (Currently vendored in-tree; see README.)
//
// SCOPE: covers the node-redis surface needed in practice (see README "API coverage"). It is not a
// 100% node-redis reimplementation — add commands as needed; the passthrough pattern makes that trivial.
//
// PUB/SUB LIMITATION: Bun's pub/sub supports exact-channel `subscribe(channel, cb)` only. Pattern
// subscribe (`pSubscribe`) is NOT supported by Bun — calling it here throws a clear error. Callers that
// need pattern subscribe must use a different client for that connection.
import { RedisClient } from 'bun'

const asBool = (v) => v === true || v === 1 || v === '1' // 归一 RESP2 int / RESP3 bool → JS boolean

// node-redis `eval(script, {keys, arguments})` → RESP `EVAL script numkeys key... arg...`
const evalArgs = ({ keys = [], arguments: args = [] } = {}) => [String(keys.length), ...keys, ...args]

function wrap(client, url) {
  const api = {
    // 暴露底层 Bun 客户端,便于逃生/扩展(非 node-redis API 的一部分)。
    _raw: client,

    // ── 生命周期 ──────────────────────────────────────────────
    // Bun 懒连接(首命令触发);node-redis 须显式 connect 且返回 client。这里 PING 触发连接、返回 self。
    async connect() { await client.send('PING', []); return api },
    // node-redis quit() 优雅关闭;Bun close()。
    async quit() { client.close() },
    async disconnect() { client.close() },
    // node-redis 客户端是 EventEmitter('error' 等);Bun 内部处理错误,这里 no-op 保持调用兼容。
    on() { return api },
    duplicate() { return wrap(new RedisClient(url), url) },

    // ── 通用裸命令(node-redis 也有 sendCommand) ──────────────
    async sendCommand(args) { return client.send(args[0], args.slice(1)) },

    // ── 脚本 / 扫描 ───────────────────────────────────────────
    async eval(script, opts) { return client.send('EVAL', [script, ...evalArgs(opts)]) },
    async evalSha(sha, opts) { return client.send('EVALSHA', [sha, ...evalArgs(opts)]) },
    async *scanIterator({ MATCH, COUNT = 10, TYPE } = {}) {
      let cursor = '0'
      do {
        const a = [cursor]
        if (MATCH) a.push('MATCH', MATCH)
        a.push('COUNT', String(COUNT))
        if (TYPE) a.push('TYPE', TYPE)
        const [next, keys] = await client.send('SCAN', a)
        cursor = next
        for (const k of keys) yield k
      } while (cursor !== '0')
    },

    // ── 字符串 / 通用键 ───────────────────────────────────────
    async get(k) { return client.send('GET', [k]) },
    async set(k, v, opts) {
      const a = [k, String(v)]
      // 支持 node-redis 的 options 对象(EX/PX/NX/XX 等);未传则纯 SET。
      if (opts && typeof opts === 'object') {
        if (opts.EX != null) a.push('EX', String(opts.EX))
        if (opts.PX != null) a.push('PX', String(opts.PX))
        if (opts.NX) a.push('NX')
        if (opts.XX) a.push('XX')
      }
      return client.send('SET', a)
    },
    async del(k) { const keys = Array.isArray(k) ? k : [k]; return keys.length ? client.send('DEL', keys) : 0 },
    // node-redis v4 `time()` 返回 Date(带 .microseconds);其 getTime() 即服务端 epoch-ms。
    // RESP TIME → [秒, 微秒](字符串);照 node-redis 组装成 Date 以对齐。
    async time() {
      const [s, us] = await client.send('TIME', [])
      const d = new Date(Number(s) * 1000 + Math.floor(Number(us) / 1000))
      d.microseconds = Number(us)
      return d
    },
    // node-redis v4 EXISTS 返回**数字**(存在键计数),不是布尔(对比 SISMEMBER/HEXISTS/HSETNX/EXPIRE 才是布尔)。
    // Bun 对 EXISTS 做了 →boolean 特殊处理,故须转回数字以对齐 node-redis oracle。
    async exists(k) { const r = await client.send('EXISTS', Array.isArray(k) ? k : [k]); return typeof r === 'boolean' ? (r ? 1 : 0) : Number(r) },
    async expire(k, s) { return asBool(await client.send('EXPIRE', [k, String(s)])) },
    // node-redis v4 ttl() 返回剩余秒数(数字):>=0 剩余秒、-1 无过期、-2 键不存在。RESP TTL 即整数,包一层 Number 对齐。
    async ttl(k) { return Number(await client.send('TTL', [k])) },
    async flushDb() { return client.send('FLUSHDB', []) },
    async configSet(param, value) { return client.send('CONFIG', ['SET', param, value]) },

    // ── 集合 ──────────────────────────────────────────────────
    async sAdd(k, m) { return client.send('SADD', [k, ...(Array.isArray(m) ? m : [m])]) },
    async sRem(k, m) { return client.send('SREM', [k, ...(Array.isArray(m) ? m : [m])]) },
    async sMembers(k) { return client.send('SMEMBERS', [k]) }, // RESP3 Set → 数组(同 node-redis)
    async sIsMember(k, m) { return asBool(await client.send('SISMEMBER', [k, m])) },
    async sCard(k) { return client.send('SCARD', [k]) },

    // ── 哈希 ──────────────────────────────────────────────────
    async hGet(k, f) { return client.send('HGET', [k, f]) },
    async hSet(k, f, v) {
      // node-redis hSet 支持 (k,f,v) 与 (k, {f:v,...});这里覆盖两形。
      if (f && typeof f === 'object') {
        const flat = []; for (const [fk, fv] of Object.entries(f)) flat.push(fk, String(fv))
        return client.send('HSET', [k, ...flat])
      }
      return client.send('HSET', [k, f, String(v)])
    },
    async hSetNX(k, f, v) { return asBool(await client.send('HSETNX', [k, f, String(v)])) },
    async hGetAll(k) { return client.send('HGETALL', [k]) }, // RESP3 Map → 对象(同 node-redis v4)
    async hmGet(k, fs) { return client.send('HMGET', [k, ...fs]) },
    async hDel(k, f) { return client.send('HDEL', [k, ...(Array.isArray(f) ? f : [f])]) },
    async hExists(k, f) { return asBool(await client.send('HEXISTS', [k, f])) },
    async hKeys(k) { return client.send('HKEYS', [k]) }, // 字段名数组(同 node-redis)
    async hLen(k) { return Number(await client.send('HLEN', [k])) },

    // ── 有序集 ────────────────────────────────────────────────
    async zAdd(k, members) {
      // node-redis zAdd: (k, {score,value}) 或 (k, [{score,value},...])
      const arr = Array.isArray(members) ? members : [members]
      const flat = []; for (const { score, value } of arr) flat.push(String(score), value)
      return client.send('ZADD', [k, ...flat])
    },
    async zRangeByScore(k, min, max) { return client.send('ZRANGEBYSCORE', [k, String(min), String(max)]) },
    async zRangeWithScores(k, start, stop) {
      const r = await client.send('ZRANGE', [k, String(start), String(stop), 'WITHSCORES'])
      // Bun(RESP3) 返回 [[member,score],...] 成对;node-redis 返回 [{value, score}]。
      if (Array.isArray(r) && Array.isArray(r[0])) return r.map(([value, score]) => ({ value, score: Number(score) }))
      // RESP2 兜底:扁平 [m,score,m,score,...]。
      const out = []; for (let i = 0; i < r.length; i += 2) out.push({ value: r[i], score: Number(r[i + 1]) })
      return out
    },

    // ── pub/sub(仅 exact;pSubscribe 不支持,见顶部说明) ──────
    async publish(channel, message) { return client.send('PUBLISH', [channel, message]) },
    async subscribe(channel, listener) { return client.subscribe(channel, listener) },
    async unsubscribe(channel, listener) {
      if (channel == null) return client.unsubscribe()
      if (listener) return client.unsubscribe(channel, listener)
      return client.unsubscribe(channel)
    },
    async pUnsubscribe(pattern) {
      // 即便 pSubscribe 不支持(下方抛),保留 pUnsubscribe 作 node-redis 表面完整 + cleanup 安全(无模式订阅时 no-op)。
      return pattern == null ? client.punsubscribe() : client.punsubscribe(pattern)
    },
    async pSubscribe() {
      throw new Error('[bun-redis-compat] pSubscribe (pattern subscribe) is not supported by Bun pub/sub; use exact subscribe(channel, listener) or a different client for pattern subscriptions.')
    },
  }
  return api
}

// node-redis `createClient({ url, socket: { connectTimeout, reconnectStrategy } })` 兼容入口。
// socket.connectTimeout → Bun connectionTimeout;reconnectStrategy(函数)无法逐一映射,用 Bun 的
// autoReconnect/maxRetries 近似(Bun 自带指数回退,见其文档)。
export function createClient({ url = 'redis://127.0.0.1:6379', socket = {} } = {}) {
  const opts = {}
  if (socket.connectTimeout != null) opts.connectionTimeout = socket.connectTimeout
  // reconnectStrategy 返回 Error ⇒ 放弃重连;粗略映射:存在策略即开启有界重连。
  if (socket.reconnectStrategy != null) { opts.autoReconnect = true }
  return wrap(new RedisClient(url, opts), url)
}
