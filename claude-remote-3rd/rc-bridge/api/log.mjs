// log.mjs — stdout logging for the control-plane server (verbatim from the original bridge-server.mjs).
const VERBOSE = process.env.RC_VERBOSE === '1'

export const ts = () => new Date().toISOString().slice(11, 23)

export function log(dir, msg, extra) {
  const arrow = dir === 'in' ? '←' : dir === 'out' ? '→' : '·'
  process.stdout.write(`${ts()} ${arrow} ${msg}\n`)
  if (VERBOSE && extra !== undefined) process.stdout.write('            ' + JSON.stringify(extra) + '\n')
}

export const redactHeaders = (h) => {
  const o = {}
  for (const [k, v] of Object.entries(h)) o[k] = /authorization|token|secret|cookie/i.test(k) ? '<redacted>' : v
  return o
}

export { VERBOSE }
