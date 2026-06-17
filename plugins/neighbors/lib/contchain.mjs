// 每会话"连续 Stop-block 续跑次数"。经 KVStore（cont 命名空间）：incr 原子自增（§5.3，消除异步让步点下的丢更）。
// 仍是单写者（同会话同时至多一个 Stop 钩子；PostToolUse 不碰），incr 为硬化。
import { getKvStore } from './storage/index.mjs'

const key = (sid) => ({ ns: 'cont', id: sid })
export async function readChain(sid) { return (await getKvStore().get(key(sid)))?.chain ?? 0 }
export async function bumpChain(sid) { return getKvStore().incr(key(sid), 'chain') }
export async function resetChain(sid) { return getKvStore().put(key(sid), { chain: 0 }) }
