// log.mjs — control-plane logging, now wrapping the shared structured logger (JSONL + levels)
// while preserving the original log(dir, msg, extra) call sites. `dir` becomes a direction tag.
// Behavior change vs the old stdout logger: lines are now LOG_LEVEL-gated (emitted at info), so
// LOG_LEVEL=warn/error in production suppresses these control-plane breadcrumbs. RC_VERBOSE only
// controls whether the `extra` payload is attached, not the level.
import { createLogger } from "../../shared/log.mjs";

const VERBOSE = process.env.RC_VERBOSE === '1'
const logger = createLogger("rc-bridge.api")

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

