/**
 * 大模型请求的自动重试：可选次数，或 0 = 一直试到成功（受总时长封顶）。
 *
 * 分工（跟内置 @deepseek-ai/dsh-llm-retry 互补，不抢它的活）：
 *   1. 永远先 `await next()` —— 内置重试该怎么样还怎么样；
 *   2. 下游已经返回 {kind:'retry'} 就不再插嘴；
 *   3. 只有在「下游让出终态 + 失败属于断连类」时才接管，自己睡一段退避再要一次；
 *   4. 死路（key 失效 / 订阅过期 / 欠费 / 401-403）立刻交还，不拿等待换假进展。
 *
 * 全部本地：配置落在 ~/.dsh/powerdsh/retry.json，不联网、不调模型。
 */
import path from 'node:path'

import { dshHome, readJson, nowIso, writeJson } from './core.js'

export const RETRY_DEFAULTS = Object.freeze({
  enabled: true,
  /** 0 = 无限次（仍受 maxTotalMs 封顶）。 */
  maxAttempts: 3,
  /** 一场事故最多耗多久：无限次模式靠它防打爆端点。 */
  maxTotalMs: 2 * 60 * 60 * 1000,
  initialDelayMs: 3000,
  maxDelayMs: 60_000,
  backoffFactor: 2,
  jitterRatio: 0.2,
  /** 两次重试相隔超过这么久，就当成新事故：次数预算重算。 */
  incidentGapMs: 120_000,
  respectRetryAfter: true,
})

/** 死路：再等也是同样的答案，等下去只是拿时间换假进展。 */
export const DEAD_CODES = Object.freeze([
  'AUTHENTICATION',
  'INVALID_API_KEY',
  'INVALID_KEY',
  'SUBSCRIPTION_EXPIRED',
  'INSUFFICIENT_BALANCE',
  'ACCOUNT_DEACTIVATED',
])
const DEAD_TEXT = /invalid api key|incorrect api key|unauthori[sz]ed|subscription (?:has )?expired|insufficient (?:balance|quota balance)|欠费|余额不足|订阅过期|密钥(?:无效|失效)/i

export const retryPath = () => path.join(dshHome(), 'powerdsh', 'retry.json')

const num = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 任何来源的配置都收敛成一份可用的形状：坏值回退默认，不让重试把进程卡死。 */
export function normalizeRetry(raw = {}) {
  const cfg = { ...RETRY_DEFAULTS }
  for (const key of Object.keys(RETRY_DEFAULTS)) {
    if (raw[key] !== undefined && raw[key] !== null) cfg[key] = raw[key]
  }
  cfg.enabled = raw.enabled !== false
  cfg.respectRetryAfter = raw.respectRetryAfter !== false
  cfg.maxAttempts = Math.max(0, Math.round(num(cfg.maxAttempts, RETRY_DEFAULTS.maxAttempts)))
  cfg.maxTotalMs = Math.max(0, Math.round(num(cfg.maxTotalMs, RETRY_DEFAULTS.maxTotalMs)))
  cfg.initialDelayMs = Math.max(0, Math.round(num(cfg.initialDelayMs, RETRY_DEFAULTS.initialDelayMs)))
  cfg.maxDelayMs = Math.max(cfg.initialDelayMs, Math.round(num(cfg.maxDelayMs, RETRY_DEFAULTS.maxDelayMs)))
  cfg.backoffFactor = Math.max(1, num(cfg.backoffFactor, RETRY_DEFAULTS.backoffFactor))
  cfg.jitterRatio = Math.min(1, Math.max(0, num(cfg.jitterRatio, RETRY_DEFAULTS.jitterRatio)))
  cfg.incidentGapMs = Math.max(0, Math.round(num(cfg.incidentGapMs, RETRY_DEFAULTS.incidentGapMs)))
  return cfg
}

export async function readRetryConfig() {
  const raw = await readJson(retryPath(), null)
  return normalizeRetry(raw ?? {})
}

export async function writeRetryConfig(patch = {}) {
  const current = (await readJson(retryPath(), null)) ?? {}
  const next = normalizeRetry({ ...current, ...(patch ?? {}) })
  await writeJson(retryPath(), next)
  return next
}

/** 死路判定：状态码、错误码、错误文本三路中任一命中就算。 */
export function isDeadFailure(failure) {
  const status = Number(failure?.status ?? failure?.statusCode ?? 0)
  if (status === 401 || status === 403) return true
  const code = String(failure?.code ?? '').toUpperCase()
  if (code && DEAD_CODES.includes(code)) return true
  const text = String(failure?.message ?? failure?.reason ?? '')
  return Boolean(text) && DEAD_TEXT.test(text)
}

/** 退避：指数 + 抖动，封顶 maxDelayMs；provider 给了 Retry-After 就听它的。 */
export function delayFor(attempt, cfg, failure = null, { random = Math.random } = {}) {
  const hinted = Number(failure?.providerRetryAfterMs ?? failure?.retryAfterMs ?? 0)
  if (cfg.respectRetryAfter && Number.isFinite(hinted) && hinted > 0) {
    return Math.min(Math.max(0, hinted), cfg.maxDelayMs)
  }
  const base = cfg.initialDelayMs * Math.pow(cfg.backoffFactor, Math.max(0, attempt - 1))
  const capped = Math.min(base, cfg.maxDelayMs)
  const jitter = capped * cfg.jitterRatio * (random() * 2 - 1)
  return Math.max(0, Math.round(capped + jitter))
}

/**
 * 请求级重试器。注入时钟与 sleep 是为了能测：真实运行时用默认值。
 *
 * @returns {{ debug: object, handle: (payload: object, next: Function) => Promise<object>, reset: Function }}
 */
export function createRetryController({ readConfig = readRetryConfig, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), random = Math.random } = {}) {
  const states = new Map()
  const debug = { takeovers: 0, attempts: 0, exhausted: 0, deadEnds: 0, overBudget: 0, downstreamThrows: 0, lastAt: '', lastCode: '', lastDelayMs: 0 }

  const stateFor = (agentId) => {
    let st = states.get(agentId)
    if (!st) {
      st = { attempts: 0, startedAt: null, lastAt: 0 }
      states.set(agentId, st)
    }
    return st
  }

  /**
   * 非请求类「补完」的共享预算：max-tokens 截断后要自动续写，但它不是
   * request-error，没有 waterfall 可返回 {kind:'retry'}。这里复用同一份
   * attempts / startedAt / maxTotalMs / incidentGap 预算，只判定「这一轮
   * 还给不给」，不 sleep、不返回 retry 信号；调用方据此排一条续推指令。
   * 与 handle 共用 stateFor，所以请求重试和截断补完不会各自放大预算。
   */
  async function takeBudget(agentId = 'default', { consume = true } = {}) {
    const cfg = await readConfig()
    if (!cfg.enabled) return { allow: false, reason: 'disabled', round: 0 }
    const st = stateFor(String(agentId))
    const at = now()
    if (st.startedAt === null || at - st.lastAt > (cfg.incidentGapMs || 0)) {
      st.attempts = 0
      st.startedAt = at
    }
    if (cfg.maxTotalMs > 0 && at - st.startedAt > cfg.maxTotalMs) {
      debug.overBudget += 1
      return { allow: false, reason: 'over-budget', round: st.attempts }
    }
    if (cfg.maxAttempts > 0 && st.attempts >= cfg.maxAttempts) {
      debug.exhausted += 1
      return { allow: false, reason: 'exhausted', round: st.attempts }
    }
    const round = st.attempts + 1
    if (consume) {
      st.attempts = round
      st.lastAt = at
      debug.takeovers += 1
      debug.attempts = round
      debug.lastAt = nowIso()
      debug.lastCode = 'MAX_TOKENS'
      debug.lastDelayMs = 0
    }
    return { allow: true, round, maxAttempts: cfg.maxAttempts, reason: 'ok' }
  }

  async function handle(payload, next) {
    const cfg = await readConfig()
    // waterfall 下游（内置 llm-retry 等）可能直接抛错。裸 await 会让异常穿过
    // 整段接管逻辑，pdsh 永远拿不到重试机会——内置插件自己 settleDownstream
    // 包了 try/catch，这里必须对齐：捕获后当作「下游让出终态」继续接管。
    // 不接管时（disabled/死路/次数用尽）把异常原样抛回，不改变宿主语义。
    let downstream
    let downstreamError
    try {
      downstream = await next()
    } catch (error) {
      downstreamError = error
      debug.downstreamThrows += 1
    }
    const yieldDownstream = () => {
      if (downstreamError !== undefined) throw downstreamError
      return downstream
    }
    if (!cfg.enabled) return yieldDownstream()
    if (downstream && downstream.kind === 'retry') return yieldDownstream()
    const failure = payload?.failure
    if (!failure) return yieldDownstream()
    if (isDeadFailure(failure)) {
      debug.deadEnds += 1
      return yieldDownstream()
    }
    const agentId = payload?.agent?.id ?? 'default'
    const st = stateFor(agentId)
    const at = now()
    if (st.startedAt === null || at - st.lastAt > (cfg.incidentGapMs || 0)) {
      st.attempts = 0
      st.startedAt = at
    }
    if (cfg.maxTotalMs > 0 && at - st.startedAt > cfg.maxTotalMs) {
      debug.overBudget += 1
      return yieldDownstream()
    }
    // maxAttempts = 0 即无限次；只要还在总时长内就一直试。
    if (cfg.maxAttempts > 0 && st.attempts >= cfg.maxAttempts) {
      debug.exhausted += 1
      return yieldDownstream()
    }
    st.attempts += 1
    st.lastAt = at
    const delay = delayFor(st.attempts, cfg, failure, { random })
    debug.takeovers += 1
    debug.attempts = st.attempts
    debug.lastAt = nowIso()
    debug.lastCode = String(failure?.code ?? failure?.status ?? failure?.message ?? '').slice(0, 120)
    debug.lastDelayMs = delay
    await sleep(delay)
    return { kind: 'retry' }
  }

  return {
    debug,
    handle,
    takeBudget,
    reset() {
      states.clear()
    },
    snapshot() {
      return { ...debug, agents: states.size }
    },
  }
}
