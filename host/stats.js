/**
 * 省调用账本：按天累计"插件自己花了几次模型调用、机械产出占多少、续推投递成功率"。
 *
 * 为什么按增量记：surface.js 里的 reflectDebug / compactDebug / autoDebug 是进程内
 * 一直涨的计数器，直接读数只能看到"从启动到现在"。这里在每轮结束时取差值，落进
 * 当天那一桶，于是重启也不会把账清零。
 */
import { dshHome, readJson, writeJson, nowIso } from './core.js'
import path from 'node:path'

const KEEP_DAYS = 60

export function statsPath() {
  return path.join(dshHome(), 'powerdsh', 'stats.json')
}

/** 当天日期键（本地时区，跟人看到的一致）。 */
export function dayKey(at = Date.now()) {
  const d = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 只留数值字段：计数器的形状变了也不该让账本崩。 */
function numeric(src, keys) {
  const out = {}
  for (const key of keys) out[key] = Number(src?.[key]) || 0
  return out
}

// 键名必须和 host/surface.js 里的 reflectDebug / compactDebug / autoDebug 对齐：
// 对不上的键会恒为 0，账本看起来"没数据"。
const FIELDS = {
  reflect: ['checked', 'unfulfilled', 'forced', 'deferred', 'distilled', 'mechanical', 'skipped', 'errors'],
  compact: ['runs', 'preTurn', 'preTurnCompacted', 'distilled', 'mechanical', 'skipped', 'errors'],
  auto: ['scheduled', 'queued', 'fired', 'skipped', 'errors'],
}

export async function readStats() {
  const raw = await readJson(statsPath(), null)
  return raw && typeof raw === 'object' && raw.days ? raw : { version: 1, days: {} }
}

/** 计算 delta：把"当前计数器"与"上次快照"的差写进今天。没有变化就不落盘。 */
export function deltaOf(current, previous) {
  const out = {}
  let moved = false
  for (const [group, keys] of Object.entries(FIELDS)) {
    out[group] = numeric(current?.[group], keys)
    for (const key of keys) {
      const diff = (out[group][key] || 0) - (Number(previous?.[group]?.[key]) || 0)
      out[group][key] = diff > 0 ? diff : 0
      if (out[group][key] > 0) moved = true
    }
  }
  return moved ? out : null
}

export async function recordStats(current, previous, at = Date.now()) {
  const delta = deltaOf(current, previous)
  if (!delta) return null
  const store = await readStats()
  const key = dayKey(at)
  const bucket = store.days[key] ?? {}
  for (const [group, values] of Object.entries(delta)) {
    bucket[group] = bucket[group] ?? {}
    for (const [name, value] of Object.entries(values)) {
      bucket[group][name] = (Number(bucket[group][name]) || 0) + value
    }
  }
  bucket.updatedAt = nowIso()
  store.days[key] = bucket
  const days = Object.keys(store.days).sort()
  for (const old of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete store.days[old]
  await writeJson(statsPath(), store)
  return bucket
}

function sumBuckets(buckets) {
  const out = {}
  for (const [group, keys] of Object.entries(FIELDS)) {
    out[group] = {}
    for (const key of keys) out[group][key] = buckets.reduce((n, b) => n + (Number(b?.[group]?.[key]) || 0), 0)
  }
  return out
}

/**
 * 给人看的一页账：今天 / 最近 7 天 / 最近 30 天，外加两个比率。
 *
 * @returns {{today: string, days: object, window: object, derived: object}}
 */
export function summarizeStats(store, at = Date.now()) {
  const days = store?.days ?? {}
  const todayKey = dayKey(at)
  const recent = (n) => {
    const keys = []
    for (let i = 0; i < n; i += 1) keys.push(dayKey(at - i * 86400000))
    return keys.map((key) => days[key]).filter(Boolean)
  }
  const today = days[todayKey] ?? null
  const week = sumBuckets(recent(7))
  const month = sumBuckets(recent(30))
  const reflectCallsSaved = week.reflect.mechanical
  const compactCallsSaved = week.compact.mechanical
  const distilled = week.reflect.distilled
  const mechanicalShare = distilled > 0 ? Number((reflectCallsSaved / Math.max(distilled, reflectCallsSaved)).toFixed(3)) : null
  const queued = week.auto.queued
  const delivered = week.auto.fired
  const deliveryRate = queued > 0 ? Number((delivered / queued).toFixed(3)) : null
  return {
    today: todayKey,
    days: Object.keys(days).sort().slice(-14).map((key) => ({ day: key, ...days[key] })),
    window: { today, week, month },
    derived: { modelCallsSaved: reflectCallsSaved + compactCallsSaved, mechanicalShare, deliveryRate, delivered, queued },
  }
}
