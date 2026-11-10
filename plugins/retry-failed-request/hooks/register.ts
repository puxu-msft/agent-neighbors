import type { EngineInterface, PluginOptions, Register, TurnStepChunk, TurnStepInput, TurnStepResult } from 'claude-code'

// 在 turn.step 内部补发失败的模型请求：主循环、subagent 和 workflow 里 agent 的每次模型请求都经过这里。
//
// 判据是状态码或错误原文。turn.step 本身拿不到它们：失败只表现为一个不透明的 engine chunk（引擎合成的 "API Error: ..." 消息）加上一个 stopReason/usage 都为 null 的结果。
// 两者从 collector 遥测流来：引擎在放出那个 engine chunk 之前，先发一条 api_error 记录（error 原文；HTTP 层的失败带 status_code，流中途的 error 事件没有；subagent 和 workflow agent 的还带 agent_id）。
// 这条记录不受 CLAUDE_CODE_ENABLE_TELEMETRY 影响，关着也照样派发给 hook；anthropic 流则只对内置插件开放，第三方 mod 挂上去会被拒绝加载。
// 但它到达本 mod 的时刻不保证早于那个 chunk：外层另有插件挂 collector 时，记录要先过它的 hook（实测这时 chunk 先到）。
// 所以扣住与否不看记录：失败的尝试里，错误消息总是最后一个 engine chunk，于是只扣住最近一个 engine chunk，下一个 chunk 到了再放出它。
// 引擎自己退避重试时的进度行因此最多晚一个退避间隔显示，而错误消息总能扣住。
// telemetry.log hook 按循环（agent_id，缺省为主循环）记下最近一次 api_error；这一步「失败且无输出」时，取本次尝试的那条，状态码在名单里、或原文匹配 retryErrors 才补发。
//
// 两层 hook：引擎给每次 hook 派发 10 s 预算，$.clock.sleep 计入其中，所以补发前的等待不能放在重试循环里。
// 上层（先注册）是重试循环，只在等状态码记录的兜底里睡至多 100 ms；每调一次 next(e)，下层（后注册）就被重新派发一次、拿到全新的预算，由它在放行请求前睡完这次该等的时长。
// 上层等待 next(e) 期间预算时钟是停的（实测：不加抖动时 20 次补发共 50 s，上层预算只用了几十 ms）。

/**
 * 第 n 次补发前的等待，full jitter：在 [0, 上限) 里均匀取，上限 100 ms 起翻倍、封顶 3000 ms。
 * 一个 workflow 里几十个 agent 常被同一波拦截一起打下来，不加抖动就会在同一时刻一起补发；均匀取值把它们摊开，期望等待也只有上限的一半。
 */
const backoffMs = (retry: number): number => Math.floor(Math.random() * Math.min(100 * 2 ** retry, 3000))

/** 上层写入、下层取走：这一步的下一次派发在放行请求前要等多久。 */
const pendingDelay = new Map<string, number>()
const stepKey = (e: TurnStepInput): string => `${e.agentId ?? 'main'}|${e.turnId}|${e.index}`

/** 一次失败请求的状态码（null：没有 HTTP 状态，如断网、流中途的 error 事件）、错误原文与记下时的序号，按循环只留最近一条。序号同步递增，不用等时钟。 */
type ApiError = { status: number | null; error: string; seq: number }

/** 原文只用来匹配和显示，截短后再存。 */
const ERROR_KEEP = 300

/** 给人看的失败原因：有状态码说状态码，没有就引一小段原文。 */
const describe = (rec: ApiError): string => (rec.status !== null ? String(rec.status) : rec.error ? `「${rec.error.length > 60 ? `${rec.error.slice(0, 60)}…` : rec.error}」` : '无响应')
const lastError = new Map<string, ApiError>()
let recordSeq = 0
const loopKey = (agentId: string | undefined): string => agentId ?? 'main'

/** 这一步结束时本次尝试的记录还没到，最多再等这么久。 */
const RECORD_GRACE_MS = 100

/** 正在等某个循环 api_error 记录的那一步：telemetry.log hook 记下记录时叫醒它，不必睡满 RECORD_GRACE_MS。 */
const recordWaiters = new Map<string, () => void>()

/**
 * 等本循环的 api_error 记录：记录一到就返回，至多等 RECORD_GRACE_MS，用户中断时立即返回。
 * 只有 $.clock.sleep 计入 hook 预算，所以兜底那段用它睡，记录先到时取消它，预算也就停了。
 */
async function waitForRecord($: EngineInterface, loop: string, signal: AbortSignal): Promise<void> {
  const cancel = new AbortController()
  const arrived = new Promise<void>((resolve) => recordWaiters.set(loop, resolve))
  try {
    await Promise.race([arrived, $.clock.sleep(RECORD_GRACE_MS, { signal: AbortSignal.any([signal, cancel.signal]) })])
  } catch {
    // 用户中断：照常往下走，上层凭 next.signal.aborted 收尾。
  } finally {
    recordWaiters.delete(loop)
    cancel.abort()
  }
}

/** 状态行每个插件只有一格：按循环各记一段，拼起来显示，免得并发的循环互相覆盖、互相清空。 */
const statusByLoop = new Map<string, string>()
function showStatus($: EngineInterface, loop: string, text: string | undefined): void {
  if (text === undefined) {
    if (!statusByLoop.delete(loop)) return
  } else {
    statusByLoop.set(loop, text)
  }
  $.ui.status(statusByLoop.size > 0 ? [...statusByLoop.values()].join('；') : undefined)
}

/** maxRetries：非负整数，0 关闭插件。写错就抛错，插件拒绝加载、原因记进调试日志，不悄悄回退成默认值。 */
function parseMaxRetries(options: PluginOptions): number {
  const v = options.maxRetries ?? 20
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`maxRetries 应为非负整数，收到 ${JSON.stringify(v)}`)
  return v
}

/** retryStatuses：逗号或空白分隔的三位状态码，留空关闭插件。有片段解析不了就抛错，不静默当成空名单。 */
function parseRetryStatuses(options: PluginOptions): ReadonlySet<number> {
  const v = options.retryStatuses ?? '422'
  if (typeof v !== 'string') throw new Error(`retryStatuses 应为字符串，收到 ${JSON.stringify(v)}`)
  const parts = v.split(/[\s,]+/).filter((s) => s !== '')
  const bad = parts.filter((s) => !/^[1-5]\d\d$/.test(s))
  if (bad.length > 0) throw new Error(`retryStatuses 应为逗号分隔的三位状态码，无法解析：${bad.join('、')}`)
  return new Set(parts.map(Number))
}

/**
 * retryErrors：匹配错误原文的正则，留空则不按原文补发。写错就抛错，同上。
 * 默认匹配 loki-ghcp-proxy 在上游断流时以流内 error 事件报的两种错误：这类记录没有状态码，只能认原文。
 */
const DEFAULT_RETRY_ERRORS = 'Upstream stream ended before message_stop|Upstream stream transport failure'
function parseRetryErrors(options: PluginOptions): RegExp | null {
  const v = options.retryErrors ?? DEFAULT_RETRY_ERRORS
  if (typeof v !== 'string') throw new Error(`retryErrors 应为正则表达式字符串，收到 ${JSON.stringify(v)}`)
  if (v.trim() === '') return null
  try {
    return new RegExp(v)
  } catch (err) {
    throw new Error(`retryErrors 不是合法的正则表达式：${v}（${err instanceof Error ? err.message : String(err)}）`)
  }
}

export const register: Register = (on, options) => {
  const maxRetries = parseMaxRetries(options)
  const retryStatuses = parseRetryStatuses(options)
  const retryErrors = parseRetryErrors(options)
  if (maxRetries === 0 || (retryStatuses.size === 0 && retryErrors === null)) return
  /** 这次失败该不该补发：状态码在名单里，或原文匹配 retryErrors。 */
  const retryable = (rec: ApiError): boolean => (rec.status !== null && retryStatuses.has(rec.status)) || (retryErrors !== null && retryErrors.test(rec.error))

  // 记下每个循环最近一次 api_error。只读不改，原样放行。
  on('telemetry.log', { to: 'collector', event: 'api_error' }, ($, e, next) => {
    if (e.to === 'collector') {
      const a = e.attributes
      const status = typeof a.status_code === 'number' ? a.status_code : typeof a.status_code === 'string' && /^\d+$/.test(a.status_code) ? Number(a.status_code) : null
      const error = typeof a.error === 'string' ? a.error.slice(0, ERROR_KEEP) : ''
      const loop = loopKey(typeof a.agent_id === 'string' ? a.agent_id : undefined)
      lastError.set(loop, { status, error, seq: ++recordSeq })
      recordWaiters.get(loop)?.()
    }
    return next(e)
  })

  // 上层：重试循环。
  on('turn.step', async function* ($, e, next) {
    const who = e.agentId === undefined ? '主循环' : `agent ${e.agentId}`
    const key = stepKey(e)
    const loop = loopKey(e.agentId)
    const stepSeq = recordSeq
    let wait = 0
    try {
      for (let retry = 0; ; retry++) {
        const startSeq = recordSeq
        /** 本次尝试的 api_error 记录到了没有。 */
        const recorded = (): boolean => (lastError.get(loop)?.seq ?? 0) > startSeq
        // 第一个非 engine chunk（文本、思考、工具调用、stop）出现之前，扣住最近一个 engine chunk：失败时它就是错误消息，放出去就会被显示并记进对话。
        let held: TurnStepChunk | undefined
        let live = false
        if (wait > 0) pendingDelay.set(key, wait)
        const stream = next(e)
        let result: TurnStepResult
        try {
          let r = await stream.next()
          while (!r.done && r.value.kind === 'engine') {
            if (held !== undefined) yield held
            held = r.value
            r = await stream.next()
          }
          if (r.done) {
            result = r.value
          } else {
            // 有了真输出，这次不会是「失败且无输出」：放出扣住的和这一个，其余交给 yield* 原生委托，不再逐个过手。
            live = true
            if (held !== undefined) yield held
            held = undefined
            yield r.value
            result = yield* stream
          }
        } finally {
          pendingDelay.delete(key)
        }

        const failed = !live && held !== undefined && result.stopReason === null && result.usage === null && !next.signal.aborted
        if (!failed) {
          if (held !== undefined) yield held
          if (retry > 0) $.ui.log(live ? `${who} 的请求失败后补发第 ${retry} 次成功` : `${who} 补发 ${retry} 次后被中断`)
          return result
        }

        // 取本次尝试的 api_error；还没到就等它到，至多 RECORD_GRACE_MS（错误消息仍扣在手里，晚到不影响结果）。
        if (!recorded()) await waitForRecord($, loop, next.signal)
        const rec = recorded() ? lastError.get(loop) : undefined
        lastError.delete(loop)

        // 不补发时交还：放出扣住的错误消息，结束这一步。handBack 为 undefined 表示补发，为 '' 表示交还但不留灰字。
        const before = retry > 0 ? `（此前已补发 ${retry} 次）` : ''
        let handBack: string | undefined
        if (rec === undefined) handBack = `${who} 的请求失败，但没拿到它的状态码，不补发${before}`
        // 不在名单里的失败（400 prompt too long、引擎已退避重试过的 429/5xx/401、断网）照常交还；首次失败不多说话。
        else if (!retryable(rec)) handBack = retry > 0 ? `${who} 的请求改为失败于 ${describe(rec)}，不再补发${before}` : ''
        else if (retry >= maxRetries) handBack = `${who} 补发 ${retry} 次仍失败（${describe(rec)}），交还原错误`
        if (rec === undefined || handBack !== undefined) {
          if (handBack) $.ui.log(handBack)
          if (held !== undefined) yield held
          return result
        }
        wait = backoffMs(retry)
        showStatus($, loop, `${who} 的请求失败（${describe(rec)}），${wait} ms 后补发 ${retry + 1}/${maxRetries}`)
      }
    } finally {
      // 不论这一步怎么结束（成功、交还、中断、下游抛错），都清掉这个循环的状态行，免得残留一条「…后补发」。
      // 这一步期间记下、没被用上的 api_error（中途断流、被中断的那次）也在这里丢掉，否则每个出过错的 agent 都会在表里留下一条，会话越长越多。
      showStatus($, loop, undefined)
      if ((lastError.get(loop)?.seq ?? 0) > stepSeq) lastError.delete(loop)
    }
  })

  // 下层：每次派发一次请求；上层要求等待时，先睡再放行。matcher 恒真，只为满足「同一事件不能注册两个无 matcher 的 hook」。
  on('turn.step', { turnId: /^/ }, async function* ($, e, next) {
    const key = stepKey(e)
    const wait = pendingDelay.get(key)
    if (wait !== undefined) {
      pendingDelay.delete(key)
      try {
        await $.clock.sleep(wait, { signal: next.signal })
      } catch {
        // 用户中断：不发请求，答一个空结果，上层据此停止补发。
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
      }
    }
    return yield* next(e)
  })
}
