import { contFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'

// 每会话"连续 Stop-block 续跑次数"。单写者（同会话同时至多一个 Stop 钩子；PostToolUse 不碰），
// 故 read-then-write 无竞争；atomicWriteJson 另保文件不撕裂。
export function readChain(sid) { return readJson(contFile(sid))?.chain ?? 0 }
export function bumpChain(sid) { atomicWriteJson(contFile(sid), { chain: readChain(sid) + 1 }) }
export function resetChain(sid) { atomicWriteJson(contFile(sid), { chain: 0 }) }
