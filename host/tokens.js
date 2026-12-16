/**
 * Token 分解：一轮对话的 token 花在哪儿。
 * 优先用宿主事件里的真实 usage；拿不到就退回「本地估算」，并在结果里标明 estimated。
 * 纯函数 + 不联网、不调模型。
 */
import { estimateTokens } from './core.js'

const IN_KEYS = ['input', 'inputTokens', 'prompt_tokens', 'promptTokens', 'inTokens']
const OUT_KEYS = ['output', 'outputTokens', 'completion_tokens', 'completionTokens', 'outTokens']
const CACHE_KEYS = ['cacheRead', 'cachedTokens', 'cached', 'cacheReadTokens', 'cached_input_tokens']
const REASON_KEYS = ['reasoning', 'reasoningTokens', 'reasoning_tokens', 'thinkingTokens', 'thoughts_tokens']

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function firstKey(source, keys) {
  if (!source || typeof source !== 'object') return null
  for (const key of keys) {
    const value = num(source[key])
    if (value !== null) return value
  }
  return null
}

/** 从一轮的事件里找真实 usage（不同后端字段名不同，这里都认）。 */
export function extractUsage(events = []) {
  const total = { inTokens: 0, outTokens: 0, cachedTokens: 0, reasoningTokens: 0, samples: 0 }
  for (const event of events) {
    const usage = event?.data?.usage ?? event?.data?.message?.usage ?? event?.usage
    if (!usage || typeof usage !== 'object') continue
    const input = firstKey(usage, IN_KEYS)
    const output = firstKey(usage, OUT_KEYS)
    const cached = firstKey(usage, CACHE_KEYS)
    const reasoning = firstKey(usage, REASON_KEYS)
    if (input === null && output === null) continue
    total.inTokens += input ?? 0
    total.outTokens += output ?? 0
    total.cachedTokens += cached ?? 0
    total.reasoningTokens += reasoning ?? 0
    total.samples += 1
  }
  return { ...total, estimated: false, found: total.samples > 0 }
}

/** 没有真实 usage 时的估算：只承诺「大致量级」，并标 estimated。 */
export function estimateUsage({ markdown = '', lastAssistant = '', ourPromptChars = 0, tools = [] } = {}) {
  return {
    inTokens: Math.round(ourPromptChars > 0 ? estimateTokens('x'.repeat(ourPromptChars)) : 0),
    outTokens: estimateTokens(String(lastAssistant ?? '')),
    cachedTokens: 0,
    reasoningTokens: 0,
    toolCalls: Array.isArray(tools) ? tools.length : 0,
    turnChars: String(markdown ?? '').length,
    estimated: true,
    found: false,
  }
}

/** 合并真实与估算：真实 usage 优先，缺的用估算补，并在返回里写清来源。 */
export function turnTokens({ events = [], markdown = '', lastAssistant = '', ourPromptChars = 0, tools = [] } = {}) {
  const real = extractUsage(events)
  const estimate = estimateUsage({ markdown, lastAssistant, ourPromptChars, tools })
  const hasReal = real.found
  return {
    inTokens: hasReal ? real.inTokens : estimate.inTokens,
    outTokens: hasReal && real.outTokens > 0 ? real.outTokens : estimate.outTokens,
    cachedTokens: hasReal ? real.cachedTokens : 0,
    reasoningTokens: hasReal ? real.reasoningTokens : 0,
    toolCalls: estimate.toolCalls,
    estimated: !hasReal,
    samples: real.samples,
    turnChars: estimate.turnChars,
  }
}

/** 面板用的汇总：今天 / 近 7 天的分解。 */
export function summarizeTokenUse(bucket = {}) {
  return {
    inTokens: Math.round(Number(bucket.inTokens) || 0),
    outTokens: Math.round(Number(bucket.outTokens) || 0),
    cachedTokens: Math.round(Number(bucket.cachedTokens) || 0),
    toolCalls: Math.round(Number(bucket.toolCalls) || 0),
    turns: Math.round(Number(bucket.turns) || 0),
    // inputTokens 是 miss、cachedTokens 是 hit（真实样本里 hit 可远大于 in），
    // 命中率分母必须是 in+cached，否则会被 clamp 成 100%。
    cacheHitRate:
      Number(bucket.inTokens) + Number(bucket.cachedTokens || 0) > 0
        ? Number(bucket.cachedTokens || 0) / (Number(bucket.inTokens) + Number(bucket.cachedTokens || 0))
        : null,
  }
}