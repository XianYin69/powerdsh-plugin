/**
 * 峰谷计价与省流（全部离线）：学自 dsh-peak-cost-mode 的峰谷判定与反事实省钱口径，
 * 加上 billion-context 的「压得狠但不丢事实」与 union-search 的「少花 token 的搜索策略」。
 * 只有纯函数 + 一个本地台账：不联网、不调远端模型、不读任何外部服务。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, nowIso, readJson, writeJson } from './core.js'

/** DeepSeek 高峰时段（北京时间，周一至周五）。 */
export const PEAK_WINDOWS = [
  { start: 9, end: 12 },
  { start: 14, end: 18 },
]
export const PEAK_MULTIPLIER = 2
export const KEEP_DAYS = 60

/** 低谷价（元/百万 tokens）；高峰 = ×2。缓存命中与未命中分列。 */
export const DEFAULT_PRICES = { hit: 0.05, miss: 1.5, output: 4.5 }
/** 反事实压缩率：假设不开省流时输出是现在的 1/(1-r) 倍。默认保守 0.35。 */
export const DEFAULT_SAVE_RATIO = 0.35

/** 北京时刻：+8 小时后用 UTC 字段读就是北京钟点（北京无夏令时）。 */
export function chinaNowAt(ms = Date.now()) {
  return new Date(ms + 8 * 3600 * 1000)
}

export function isWeekendAt(beijingNow) {
  const day = beijingNow.getUTCDay()
  return day === 0 || day === 6
}

/** 是否高峰：周末默认全天谷价。 */
export function isPeakAt(beijingNow, { weekendValley = true, windows = PEAK_WINDOWS } = {}) {
  if (weekendValley !== false && isWeekendAt(beijingNow)) return false
  const hour = beijingNow.getUTCHours()
  return (windows || PEAK_WINDOWS).some((w) => hour >= w.start && hour < w.end)
}

export function peakLabel({ weekendValley = true, windows = PEAK_WINDOWS } = {}) {
  const list = (windows || PEAK_WINDOWS).map((w) => String(w.start) + ':00-' + String(w.end) + ':00').join(' / ')
  return (weekendValley !== false ? '周一至周五 ' + list : list)
}

export function peakState(ms = Date.now(), options = {}) {
  const bj = chinaNowAt(ms)
  const peak = isPeakAt(bj, options)
  return { peak, label: peakLabel(options), multiplier: peak ? PEAK_MULTIPLIER : 1 }
}

/**
 * 下一次档位切换：遍历未来 8 天的整点边界，取最近的。
 * 返回 { at: epoch 毫秒, kind: peak | valley, inMs }。
 */
export function nextTransition(ms = Date.now(), options = {}) {
  const bj = chinaNowAt(ms)
  const midnight = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - 8 * 3600 * 1000
  const windows = options.windows ?? PEAK_WINDOWS
  const hours = [...new Set((windows || PEAK_WINDOWS).flatMap((w) => [w.start, w.end]))]
  let best = null
  for (let day = 0; day < 8; day += 1) {
    for (const hour of hours) {
      const at = midnight + day * 24 * 3600 * 1000 + hour * 3600 * 1000
      if (at <= ms) continue
      if (!best || at < best.at) best = { at }
    }
  }
  if (!best) return { at: ms, kind: 'valley', inMs: 0 }
  const after = isPeakAt(chinaNowAt(best.at + 60 * 1000), options) ? 'peak' : 'valley'
  return { at: best.at, kind: after, inMs: Math.max(0, best.at - ms) }
}

/** 反事实省钱：省下的输出 token 与折算人民币（高峰按 ×2）。 */
export function estimateSaving({ outputTokens = 0, ratio = DEFAULT_SAVE_RATIO, multiplier = 1, prices = DEFAULT_PRICES } = {}) {
  const out = Math.max(0, Number(outputTokens) || 0)
  const r = Math.min(0.95, Math.max(0, Number(ratio) || 0))
  const counterfactual = out / (1 - r)
  const savedTokens = Math.max(0, counterfactual - out)
  const unit = Math.max(0, Number((prices || DEFAULT_PRICES).output) || 0)
  const savedYuan = (savedTokens * unit * Math.max(1, Number(multiplier) || 1)) / 1000000
  return { outputTokens: out, counterfactualTokens: Math.round(counterfactual), savedTokens: Math.round(savedTokens), savedYuan }
}

/** 省流规则的共享正文：只讲怎么压，不讲时段。 */
function leanRules() {
  return [
    '- 回答按精简风格：去掉寒暄、铺垫、重复总结与自我复述。',
    '- 技术内容一律原样保留：代码、命令、API 名、文件路径、报错原文、数字与版本号。',
    '- 安全警告与不可逆操作的确认不许压缩，该问就问。',
    '- 能一句话说清的不写三段；能列三行的不排成表格。',
  ]
}

/**
 * 全天省流段（默认）：不再看峰谷——省 token 是常态，不是高峰才做的事。
 */
export function leanPromptSection() {
  return ['## 省 token（全天）', '', ...leanRules()].join('\n')
}

/** 峰谷口径的省流段（保留给想按档位细分的场景）。 */
export function peakPromptSection({ label = peakLabel(), multiplier = PEAK_MULTIPLIER } = {}) {
  return [
    '## 高峰省流（北京时间 ' + label + '，单价 ×' + String(multiplier) + '）',
    '',
    ...leanRules(),
  ].join('\n')
}

/** 搜索省 token 策略：缓存优先、只取需要的部分、不重复讲同一段指导、不假装翻页成功。 */
export function searchFrugalSection() {
  return [
    '## 搜索省 token',
    '',
    '- 同一个 URL 或同一个查询 5 分钟内不重复抓取：先看会话里已有的结果。',
    '- 只要页面的一部分时用 selector 或字段抽取，别把整页灌进上下文。',
    '- 引用原文只留关键句（单条摘录 ≤300 字符），完整原文去磁盘看。',
    '- 平台不支持翻页就直说，不要假装拿到了第 2 页。',
    '- 同一段指导一轮只写一次，别在每次工具返回里重复。',
  ].join('\n')
}

// ------------------------------------------------------------------- ledger

export function costPath() {
  return path.join(dshHome(), 'powerdsh', 'cost.json')
}

/** 本地台账：按北京日期分桶，留 60 天，重启不丢。 */
export async function readCostLedger() {
  const raw = await readJson(costPath(), null)
  if (!raw || typeof raw !== 'object' || typeof raw.days !== 'object' || !raw.days) return { version: 1, days: {}, recent: [] }
  const recent = Array.isArray(raw.recent) ? raw.recent.filter((row) => row && typeof row === 'object').slice(-RECENT_TURNS) : []
  return { version: 1, days: raw.days, recent }
}

/** 轮次流水：只留最近 60 轮，用来回答「token 花在哪一轮」。 */
export const RECENT_TURNS = 60

/** 记一轮的 token 分解；days 汇总仍由 recordCost 负责。 */
export function recordTurnSample(store, sample = {}, ms = Date.now(), { keep = RECENT_TURNS } = {}) {
  const base = store && typeof store === 'object' ? store : { version: 1, days: {} }
  const recent = Array.isArray(base.recent) ? base.recent.slice(-keep) : []
  const num = (value) => Math.max(0, Math.round(Number(value) || 0))
  recent.push({
    at: new Date(ms).toISOString(),
    turn: Number(sample.turn) || null,
    in: num(sample.inTokens),
    out: num(sample.outTokens),
    cached: num(sample.cachedTokens),
    reasoning: num(sample.reasoningTokens),
    tools: num(sample.toolCalls),
    estimated: sample.estimated === true,
  })
  return { ...base, recent: recent.slice(-keep) }
}

/** 最近若干轮的汇总：平均值 + 最贵的一轮（按输出）。 */
export function summarizeRecentTurns(store, { limit = 20 } = {}) {
  const rows = Array.isArray(store?.recent) ? store.recent.slice(-Math.max(1, limit)) : []
  if (!rows.length) return { count: 0, avgIn: null, avgOut: null, avgCached: null, cacheHitRate: null, topByOut: null, lastTurn: null }
  const total = rows.reduce(
    (acc, row) => ({
      in: acc.in + (Number(row.in) || 0),
      out: acc.out + (Number(row.out) || 0),
      cached: acc.cached + (Number(row.cached) || 0),
    }),
    { in: 0, out: 0, cached: 0 },
  )
  const count = rows.length
  const top = rows.reduce((best, row) => ((Number(row.out) || 0) > (Number(best?.out) || 0) ? row : best), rows[0])
  return {
    count,
    avgIn: Math.round(total.in / count),
    avgOut: Math.round(total.out / count),
    avgCached: Math.round(total.cached / count),
    // 宿主 usage 的 inputTokens 是 cache miss 部分，cacheReadTokens 是命中部分：
    // 真实样本里 hit 可以远大于 in（如 in=570/hit=72832），所以命中率分母必须是 in+cached。
    // 用 in 做分母会把命中率 clamp 到 100%，是假账。
    cacheHitRate: total.in + total.cached > 0 ? total.cached / (total.in + total.cached) : null,
    topByOut: top ?? null,
    lastTurn: rows[rows.length - 1],
  }
}

export function dayKey(ms = Date.now()) {
  const bj = chinaNowAt(ms)
  const y = bj.getUTCFullYear()
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0')
  const d = String(bj.getUTCDate()).padStart(2, '0')
  return String(y) + '-' + m + '-' + d
}

const EMPTY_BUCKET = {
  peakCalls: 0,
  valleyCalls: 0,
  peakOutputTokens: 0,
  valleyOutputTokens: 0,
  savedTokens: 0,
  savedYuan: 0,
  codeSavedTokens: 0,
  inTokens: 0,
  outTokens: 0,
  cachedTokens: 0,
  reasoningTokens: 0,
  toolCalls: 0,
  turns: 0,
}

/** 记一次：高峰或低谷的输出 token 与反事实省下的钱。 */
export function recordCost(store, sample, ms = Date.now(), { keepDays = KEEP_DAYS } = {}) {
  const days = { ...((store && store.days) || {}) }
  const key = dayKey(ms)
  const previous = days[key] || { ...EMPTY_BUCKET }
  // peak 传 null 表示「这次不是一轮对话，只是代码动作省下的量」：不计数调用次数。
  const peak = sample ? sample.peak : null
  const out = Math.max(0, Number(sample && sample.outputTokens) || 0)
  const codeSaved = Math.max(0, Number(sample && sample.codeSavedTokens) || 0)
  const pick = (key) => Math.max(0, Math.round(Number(sample && sample[key]) || 0))
  const next = {
    ...previous,
    peakCalls: previous.peakCalls + (peak === true ? 1 : 0),
    valleyCalls: previous.valleyCalls + (peak === false ? 1 : 0),
    peakOutputTokens: previous.peakOutputTokens + (peak ? out : 0),
    valleyOutputTokens: previous.valleyOutputTokens + (peak ? 0 : out),
    savedTokens: previous.savedTokens + Math.max(0, Number(sample && sample.savedTokens) || 0),
    savedYuan: previous.savedYuan + Math.max(0, Number(sample && sample.savedYuan) || 0),
    codeSavedTokens: previous.codeSavedTokens + codeSaved,
    inTokens: previous.inTokens + pick('inTokens'),
    outTokens: previous.outTokens + pick('outTokens'),
    cachedTokens: previous.cachedTokens + pick('cachedTokens'),
    reasoningTokens: previous.reasoningTokens + pick('reasoningTokens'),
    toolCalls: previous.toolCalls + pick('toolCalls'),
    turns: previous.turns + pick('turns'),
    updatedAt: nowIso(),
  }
  days[key] = next
  if (keepDays > 0) {
    const cutoff = dayKey(ms - keepDays * 24 * 3600 * 1000)
    for (const name of Object.keys(days)) {
      if (name < cutoff) delete days[name]
    }
  }
  // recent 流水与 days 同住一份台账：codeSaving 这类只记 days 的写入也必须把它带回去，
  // 否则下一次 recordTurnSample 之前的 recent 被抹掉，面板的缓存命中率永远是空/单条。
  const recent = Array.isArray(store?.recent) ? store.recent.slice(-RECENT_TURNS) : []
  return { version: 1, days, recent }
}

export async function writeCostLedger(store) {
  await fs.mkdir(path.dirname(costPath()), { recursive: true })
  await writeJson(costPath(), store)
}

/** 面板用的汇总：今天 / 近 7 天 / 全量，外加当前档位与下次切换。 */
export function summarizeCost(store, ms = Date.now(), options = {}) {
  const days = (store && store.days) || {}
  const todayKey = dayKey(ms)
  const weekAgo = dayKey(ms - 6 * 24 * 3600 * 1000)
  const sum = (from) => {
    const acc = { ...EMPTY_BUCKET }
    for (const [name, bucket] of Object.entries(days)) {
      if (typeof name !== 'string' || name < from) continue
      for (const field of Object.keys(acc)) acc[field] += Number(bucket && bucket[field]) || 0
    }
    return acc
  }
  const today = days[todayKey] || { ...EMPTY_BUCKET }
  const state = peakState(ms, options)
  const transition = nextTransition(ms, options)
  return {
    ...state,
    nextSwitch: { kind: transition.kind, at: new Date(transition.at).toISOString(), inMs: transition.inMs },
    today,
    week: sum(weekAgo),
    all: sum('1970-01-01'),
    recent: summarizeRecentTurns(store),
  }
}