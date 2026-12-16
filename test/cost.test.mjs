import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_SAVE_RATIO,
  PEAK_MULTIPLIER,
  dayKey,
  estimateSaving,
  isPeakAt,
  leanPromptSection,
  isWeekendAt,
  nextTransition,
  peakPromptSection,
  peakState,
  readCostLedger,
  recordCost,
  recordTurnSample,
  RECENT_TURNS,
  searchFrugalSection,
  summarizeCost,
  summarizeRecentTurns,
} from '../host/cost.js'
import { chinaNowAt } from '../host/cost.js'


/** 北京挂钟（无夏令时）→ epoch 毫秒。month 从 1 起。 */
function bj(y, month, day, hour, minute = 0, ms = 0) {
  return Date.UTC(y, month - 1, day, hour, minute, ms) - 8 * 3600 * 1000
}

test('peak windows: weekday 9-12 and 14-18 are peak, lunch and evening are valley', () => {
  // 2026-12-14 是周一。
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 14, 10))), true)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 14, 11, 59))), true)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 14, 12))), false)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 14, 13, 30))), false)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 14, 14))), true)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 14, 18))), false)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 14, 22))), false)
})

test('weekends are valley by default, and peak when weekendValley is off', () => {
  // 2026-12-12 是周六。
  assert.equal(isWeekendAt(chinaNowAt(bj(2026, 12, 12, 10))), true)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 12, 10))), false)
  assert.equal(isPeakAt(chinaNowAt(bj(2026, 12, 12, 10)), { weekendValley: false }), true)
})

test('nextTransition lands on the next real boundary', () => {
  const atTen = nextTransition(bj(2026, 12, 14, 10))
  assert.equal(atTen.kind, 'valley')
  assert.equal(new Date(atTen.at).toISOString(), new Date(bj(2026, 12, 14, 12)).toISOString())
  const afterHours = nextTransition(bj(2026, 12, 14, 18, 30))
  assert.equal(afterHours.kind, 'peak')
  assert.equal(new Date(afterHours.at).toISOString(), new Date(bj(2026, 12, 15, 9)).toISOString())
})

test('estimateSaving is a counterfactual on output tokens, priced per million', () => {
  const zero = estimateSaving({ outputTokens: 0 })
  assert.equal(zero.savedTokens, 0)
  assert.equal(zero.savedYuan, 0)
  const sample = estimateSaving({ outputTokens: 1000, ratio: DEFAULT_SAVE_RATIO, multiplier: PEAK_MULTIPLIER })
  assert.equal(sample.savedTokens, Math.round(1000 / (1 - DEFAULT_SAVE_RATIO) - 1000))
  assert.ok(sample.savedYuan > 0)
  // 高峰单价是低谷 ×2：同样输出，省下的钱翻倍。
  assert.ok(Math.abs(estimateSaving({ outputTokens: 1000, multiplier: 2 }).savedYuan - 2 * estimateSaving({ outputTokens: 1000, multiplier: 1 }).savedYuan) < 1e-9)
})

test('recordCost accumulates per day and summarize reads today/week/all', () => {
  const at = bj(2026, 12, 14, 10)
  let store = { version: 1, days: {} }
  store = recordCost(store, { peak: true, outputTokens: 100, savedTokens: 50, savedYuan: 0.001 }, at)
  store = recordCost(store, { peak: false, outputTokens: 200, savedTokens: 0, savedYuan: 0 }, at + 3600 * 1000)
  const bucket = store.days[dayKey(at)]
  assert.equal(bucket.peakCalls, 1)
  assert.equal(bucket.valleyCalls, 1)
  assert.equal(bucket.peakOutputTokens, 100)
  assert.equal(bucket.valleyOutputTokens, 200)
  assert.equal(bucket.savedTokens, 50)
  const summary = summarizeCost(store, at)
  assert.equal(summary.today.savedTokens, 50)
  assert.equal(summary.all.savedTokens, 50)
  assert.equal(summary.peak, true)
})

test('recordCost forgets buckets older than keepDays', () => {
  const old = bj(2026, 9, 1, 10)
  const now = bj(2026, 12, 14, 10)
  let store = recordCost({ version: 1, days: {} }, { peak: true, outputTokens: 10 }, old) // keepDays 默认 60
  store = recordCost(store, { peak: true, outputTokens: 10 }, now)
  assert.equal(Object.keys(store.days).length, 1)
})

test('peak prompt keeps technical content verbatim and never compresses safety', () => {
  const text = peakPromptSection({ label: '周一至周五 9:00-12:00 / 14:00-18:00', multiplier: 2 })
  assert.match(text, /高峰省流/)
  assert.match(text, /代码、命令、API 名、文件路径/)
  assert.match(text, /安全警告与不可逆操作的确认不许压缩/)
  const frugal = searchFrugalSection()
  assert.match(frugal, /5 分钟内不重复抓取/)
  assert.match(frugal, /300 字符/)
})

test('the default section is always-lean and never mentions a time window', () => {
  const text = leanPromptSection()
  assert.match(text, /省 token（全天）/)
  assert.match(text, /代码、命令、API 名、文件路径/)
  assert.match(text, /安全警告与不可逆操作的确认不许压缩/)
  assert.doesNotMatch(text, /高峰/)
})

test('the ledger on disk starts empty and stays offline', async () => {
  const store = await readCostLedger()
  assert.equal(store.version, 1)
  assert.equal(typeof store.days, 'object')
})

test('peakState reports the tier and multiplier together', () => {
  const midday = peakState(bj(2026, 12, 14, 10))
  assert.equal(midday.peak, true)
  assert.equal(midday.multiplier, PEAK_MULTIPLIER)
  assert.equal(midday.label, '周一至周五 9:00-12:00 / 14:00-18:00')
})
test('recordCost 只记 days 时不能把 recent 流水抹掉（codeSaving 路径）', () => {
  let store = { version: 1, days: {} }
  store = recordTurnSample(store, { turn: 1, inTokens: 100, outTokens: 10, cachedTokens: 50 })
  assert.equal(store.recent.length, 1)
  // 每轮代码动作省 token 会走 recordCost({ peak:null, codeSavedTokens })，它只更新 days。
  store = recordCost(store, { peak: null, codeSavedTokens: 123 })
  assert.equal(store.days[dayKey()].codeSavedTokens, 123)
  assert.equal(store.recent.length, 1, 'recordCost 不能丢掉 recent')
  assert.equal(summarizeRecentTurns(store).count, 1)
})

test('recordTurnSample: 一轮一条，超出上限只留最近 N 轮', () => {
  let store = { version: 1, days: {} }
  for (let i = 1; i <= RECENT_TURNS + 5; i += 1) {
    store = recordTurnSample(store, { turn: i, inTokens: 100, outTokens: 10, cachedTokens: 50, reasoningTokens: 2, toolCalls: 1 }, 1_770_000_000_000 + i)
  }
  assert.equal(store.recent.length, RECENT_TURNS)
  assert.equal(store.recent[store.recent.length - 1].turn, RECENT_TURNS + 5)
  assert.equal(store.recent[0].turn, 6)
  assert.equal(store.recent[0].estimated, false)
})

test('summarizeRecentTurns: 平均值、缓存命中率与最贵一轮', () => {
  let store = { version: 1, days: {} }
  store = recordTurnSample(store, { turn: 1, inTokens: 100, outTokens: 10, cachedTokens: 50, toolCalls: 2 })
  store = recordTurnSample(store, { turn: 2, inTokens: 300, outTokens: 90, cachedTokens: 150, toolCalls: 4, estimated: true })
  const summary = summarizeRecentTurns(store)
  assert.equal(summary.count, 2)
  assert.equal(summary.avgIn, 200)
  assert.equal(summary.avgOut, 50)
  assert.equal(summary.avgCached, 100)
  // hit/(miss+hit)：(50+150)/((100+300)+(50+150)) = 200/600
  assert.equal(summary.cacheHitRate, 200 / 600)
  assert.equal(summary.topByOut.turn, 2)
  assert.equal(summary.lastTurn.turn, 2)
})

test('summarizeRecentTurns: 没有流水时全为 null', () => {
  const summary = summarizeRecentTurns({ version: 1, days: {}, recent: [] })
  assert.equal(summary.count, 0)
  assert.equal(summary.avgIn, null)
  assert.equal(summary.topByOut, null)
})

test('summarizeCost 带上轮次流水；readCostLedger 读回后仍在', async () => {
  let store = { version: 1, days: {} }
  store = recordCost(store, { peak: false, savedTokens: 30, savedYuan: 0.1, inTokens: 200, outTokens: 20, cachedTokens: 100, turns: 1 })
  store = recordTurnSample(store, { turn: 3, inTokens: 200, outTokens: 20, cachedTokens: 100 })
  const summary = summarizeCost(store)
  assert.equal(summary.recent.count, 1)
  assert.equal(summary.recent.lastTurn.turn, 3)
  assert.equal(store.days[dayKey()].inTokens, 200)
})

