// log.mjs — control-plane logging, now wrapping the shared structured logger (JSONL + levels)
// while preserving the original log(dir, msg, extra) call sites. `dir` maps to a direction tag;
// RC_VERBOSE keeps the old "include bodies" behavior by raising this module to debug detail.
import { createLogger } from "../../shared/log.mjs";

const VERBOSE = process.env.RC_VERBOSE === '1'
const logger = createLogger("rc-bridge.api")

export const ts = () => new Date().toISOString().slice(11, 23)

export function log(dir, msg, extra) {
  const fields = { dir }
  if (VERBOSE && extra !== undefined) fields.extra = extra
  logger.info(msg, fields)
}

export const redactHeaders = (h) => {
  const o = {}
  for (const [k, v] of Object.entries(h)) o[k] = /authorization|token|secret|cookie/i.test(k) ? '<redacted>' : v
  return o
}

export { VERBOSE, logger }

