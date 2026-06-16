import { statusFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
import { onlineAliases } from './sessions.mjs'

export function setStatus(alias, text) {
  atomicWriteJson(statusFile(alias), { alias, text, ts: new Date().toISOString() })
}
export function getStatus(alias) { return readJson(statusFile(alias)) }
export async function listWithStatus() {
  return (await onlineAliases()).map((o) => {
    const s = getStatus(o.alias)
    return { alias: o.alias, joinedAt: o.joinedAt, text: s?.text ?? null, statusTs: s?.ts ?? null }
  })
}
