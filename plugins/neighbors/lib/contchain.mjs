// 每会话"连续 Stop-block 续跑次数"。经 SessionStore（键 session:cont:<sid>）：incr 原子自增（§5.3，消除异步让步点下的丢更）。
// 仍是单写者（同会话同时至多一个 Stop 钩子；PostToolUse 不碰），incr 为硬化。
import { getSessionStore } from './storage/index.mjs'

export async function readChain(sid) { return getSessionStore().readChain(sid) }
export async function bumpChain(sid) { return getSessionStore().bumpChain(sid) }
export async function resetChain(sid) { return getSessionStore().resetChain(sid) }
