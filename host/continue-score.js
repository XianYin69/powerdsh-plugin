/**
 * 本地离线的「这一轮之后还需要续推吗」概率判定。
 *
 * 为什么要有它：续推的旧口径是「干净结束 + 有活动任务 = 再排一轮」，于是模型被自己的
 * 「无未完成事项」逼出 1/8 → 2/8 → 3/8 的空转。真正该问的不是「有没有任务」，而是
 * 「有没有证据表明事没办完」。这里把能**离线拿到**的证据（自检结论、待办清单、收尾
 * 原因、工具结果、末尾文案、有没有真的动过手）加权成一个 0..1 的概率。
 *
 * 三条硬约束：
 *   1. 零网络、零模型调用——只做算术；
 *   2. 纯函数（分数部分）——同样的证据永远给同样的分数，可测试、可解释；
 *   3. 概率可被数据校验——按分数段记「下一轮是否真的动了手」，用 Beta 平滑校准。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, readJson, writeJson } from './core.js'

/** 先验偏置：没有证据时默认不续推（这是「别空转」的默认立场）。 */
export const SCORE_BIAS = -0.6
/** 判定阈值：p >= 0.5 才算「需要续推」。 */
export const SCORE_THRESHOLD = 0.5

/**
 * 特征表：每条只做一件事——把一份证据翻成权重。
 * weight 是 logistic 的线性项，不是概率本身。
 */
export const FEATURES = [
  { id: 'quality-red', weight: 0.9, label: '项目自检没过', test: (f) => f.qualityRed === true },
  { id: 'turn-error', weight: 0.8, label: '这一轮异常收尾', test: (f) => f.turnError === true },
  { id: 'todos-open', weight: 0.7, label: '待办清单还有未完成项', test: (f) => Number(f.openTodos) > 0 },
  { id: 'question-back', weight: 0.65, label: '把疑问抛回给你', test: (f) => f.questionBack === true },
  { id: 'promise-unmet', weight: 0.6, label: '说了要做却没动手', test: (f) => f.promiseUnmet === true },
  { id: 'tool-failed', weight: 0.45, label: '最后一个工具调用失败', test: (f) => f.toolFailed === true },
  { id: 'active-task', weight: 0.15, label: '有未收尾的任务', test: (f) => f.activeTask === true },
  { id: 'worked-clean', weight: -0.3, label: '这一轮动了手且干净收尾', test: (f) => f.workedClean === true },
  { id: 'stopped-by-human', weight: -0.7, label: '你主动中止', test: (f) => f.stoppedByHuman === true },
  { id: 'decision-card', weight: -0.8, label: '在等你拍板', test: (f) => f.decisionCard === true },
  { id: 'done-declared', weight: -0.9, label: '明确说了没活干', test: (f) => f.doneDeclared === true },
]

const sigmoid = (x) => 1 / (1 + Math.exp(-x))

/**
 * 算一个概率。facts 全是布尔/计数，取不到的证据当作「没有」，不猜。
 *
 * @returns {{p:number, z:number, threshold:number, decision:boolean, reasons:{id:string,label:string,weight:number}[]}}
 */
export function scoreContinuation(facts = {}) {
  const f = facts && typeof facts === 'object' ? facts : {}
  let z = SCORE_BIAS
  const reasons = []
  for (const feature of FEATURES) {
    let fired = false
    try {
      fired = feature.test(f) === true
    } catch {
      fired = false
    }
    if (!fired) continue
    z += feature.weight
    reasons.push({ id: feature.id, label: feature.label, weight: feature.weight })
  }
  const p = sigmoid(z)
  return {
    p: Number(p.toFixed(4)),
    z: Number(z.toFixed(4)),
    threshold: SCORE_THRESHOLD,
    decision: p >= SCORE_THRESHOLD,
    reasons: reasons.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
  }
}
// ------------------------------------------------------------------ 校准台账

/** 分数段（左闭右开，最后一段到 1）。 */
export const BAND_EDGES = [0, 0.2, 0.4, 0.6, 0.8, 1]
export const CALIBRATION_KEEP = 400
/** Beta 平滑的先验强度：段内样本少时更信先验概率。 */
export const PRIOR_STRENGTH = 4

export function bandOf(p) {
  const value = Math.min(1, Math.max(0, Number(p) || 0))
  // 最后一条边是上界，不是新段的起点。
  for (let i = BAND_EDGES.length - 2; i >= 0; i -= 1) {
    if (value >= BAND_EDGES[i]) {
      const upper = BAND_EDGES[i + 1] ?? 1
      return BAND_EDGES[i].toFixed(1) + '-' + upper.toFixed(1)
    }
  }
  return '0.0-0.2'
}

export function scoreLedgerPath() {
  return path.join(dshHome(), 'powerdsh', 'continue-scores.json')
}

export async function readScoreLedger() {
  const raw = await readJson(scoreLedgerPath(), null)
  if (!raw || typeof raw !== 'object' || typeof raw.bands !== 'object' || !raw.bands) {
    return { version: 1, bands: {}, recent: [] }
  }
  return { version: 1, bands: raw.bands, recent: Array.isArray(raw.recent) ? raw.recent : [] }
}

export async function writeScoreLedger(store) {
  await fs.mkdir(path.dirname(scoreLedgerPath()), { recursive: true })
  await writeJson(scoreLedgerPath(), store)
}

/**
 * 记一次判定结果：p 是当时算出的概率，worked 是下一轮真的动了手没有。
 * 纯函数（不改入参），方便测试。
 */
export function recordOutcome(store, { p, worked, at } = {}, { keep = CALIBRATION_KEEP } = {}) {
  const usable = store && typeof store === 'object' && typeof store.bands === 'object' && store.bands
  const base = usable ? store : { version: 1, bands: {}, recent: [] }
  const band = bandOf(p)
  const bucket = base.bands[band] ?? { n: 0, worked: 0 }
  const bands = {
    ...base.bands,
    [band]: { n: Number(bucket.n || 0) + 1, worked: Number(bucket.worked || 0) + (worked === true ? 1 : 0) },
  }
  const recent = [...(Array.isArray(base.recent) ? base.recent : []), { at: at ?? null, p: Number(p) || 0, worked: worked === true }].slice(-keep)
  return { version: 1, bands, recent }
}

/**
 * 用历史结果校准一次概率：同一分数段里「真的动了手」的比例，就是经验概率。
 * 样本少时靠 PRIOR_STRENGTH 把先验拉回来，避免一两票就翻盘。
 */
export function calibratedProbability(store, p, { priorStrength = PRIOR_STRENGTH } = {}) {
  const band = bandOf(p)
  const bucket = store?.bands?.[band]
  const n = Number(bucket?.n || 0)
  const worked = Number(bucket?.worked || 0)
  const prior = Math.min(1, Math.max(0, Number(p) || 0))
  if (!n) return { band, n: 0, observed: null, p: prior, adjusted: prior }
  const observed = worked / n
  const adjusted = (worked + priorStrength * prior) / (n + priorStrength)
  return { band, n, observed: Number(observed.toFixed(4)), p: prior, adjusted: Number(adjusted.toFixed(4)) }
}

/** 给面板/state 的报告：每段多少样本、实际动手率多少，以及阈值两侧的对比。 */
export function calibrationReport(store) {
  const bands = BAND_EDGES.slice(0, -1).map((edge, index) => {
    const upper = BAND_EDGES[index + 1] ?? 1
    const key = edge.toFixed(1) + '-' + upper.toFixed(1)
    const bucket = store?.bands?.[key]
    const n = Number(bucket?.n || 0)
    const worked = Number(bucket?.worked || 0)
    return { band: key, n, worked, rate: n ? Number((worked / n).toFixed(4)) : null }
  })
  const totals = bands.reduce((acc, row) => ({ n: acc.n + row.n, worked: acc.worked + row.worked }), { n: 0, worked: 0 })
  const rateOf = (rows) => {
    const sum = rows.reduce((acc, row) => ({ n: acc.n + row.n, worked: acc.worked + row.worked }), { n: 0, worked: 0 })
    return sum.n ? Number((sum.worked / sum.n).toFixed(4)) : null
  }
  const above = bands.filter((row) => Number(row.band.slice(0, 3)) >= SCORE_THRESHOLD)
  const below = bands.filter((row) => Number(row.band.slice(0, 3)) < SCORE_THRESHOLD)
  return {
    bands,
    samples: totals.n,
    worked: totals.worked,
    aboveRate: rateOf(above),
    belowRate: rateOf(below),
  }
}