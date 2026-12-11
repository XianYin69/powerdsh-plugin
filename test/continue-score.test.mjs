import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BAND_EDGES,
  SCORE_BIAS,
  SCORE_THRESHOLD,
  bandOf,
  calibratedProbability,
  calibrationReport,
  recordOutcome,
  scoreContinuation,
} from '../host/continue-score.js'

test('没有证据时不续推（先验立场就是「别空转」）', () => {
  const r = scoreContinuation({})
  assert.equal(r.decision, false)
  assert.equal(r.p < 0.5, true)
  assert.deepEqual(r.reasons, [])
  assert.equal(r.z, SCORE_BIAS)
})

test('自检红是最强证据：哪怕没开任务也判续推', () => {
  const r = scoreContinuation({ qualityRed: true })
  assert.equal(r.decision, true)
  assert.equal(r.reasons[0].id, 'quality-red')
})

test('待办未清、异常收尾、疑问抛回、承诺未履行都能单独触发', () => {
  for (const facts of [
    { openTodos: 2 },
    { turnError: true },
    { questionBack: true },
    { promiseUnmet: true },
  ]) {
    const r = scoreContinuation(facts)
    assert.equal(r.decision, true, JSON.stringify({ facts, r }))
    assert.ok(r.reasons.length >= 1)
  }
})

test('明确说没活干 / 在等你拍板 / 你主动中止都压得住正证据', () => {
  assert.equal(scoreContinuation({ activeTask: true, doneDeclared: true }).decision, false)
  assert.equal(scoreContinuation({ activeTask: true, openTodos: 1, decisionCard: true }).decision, false)
  assert.equal(scoreContinuation({ activeTask: true, turnError: true, stoppedByHuman: true }).decision, false)
})

test('干净收尾且只是有任务：不算需要续推（这条就是 1/8→2/8 空转的来源）', () => {
  const r = scoreContinuation({ activeTask: true, workedClean: true })
  assert.equal(r.decision, false)
  assert.ok(r.reasons.some((x) => x.id === 'active-task'))
  assert.ok(r.reasons.some((x) => x.id === 'worked-clean'))
})

test('同样的证据永远给同样的分数（纯函数）', () => {
  const facts = { activeTask: true, openTodos: 1, toolFailed: true }
  assert.deepEqual(scoreContinuation(facts), scoreContinuation(facts))
})

test('bandOf 分段左闭右开，边界值落到上一段', () => {
  assert.equal(bandOf(0), '0.0-0.2')
  assert.equal(bandOf(0.2), '0.2-0.4')
  assert.equal(bandOf(0.61), '0.6-0.8')
  assert.equal(bandOf(1), '0.8-1.0')
  assert.equal(BAND_EDGES.length, 6)
})

test('recordOutcome 只累加、不改入参；校准把先验往经验值上拉', () => {
  const empty = { version: 1, bands: {}, recent: [] }
  let store = recordOutcome(empty, { p: 0.72, worked: true })
  store = recordOutcome(store, { p: 0.72, worked: true })
  store = recordOutcome(store, { p: 0.72, worked: false })
  assert.deepEqual(empty.bands, {}, '入参不该被改')
  const band = bandOf(0.72)
  assert.equal(store.bands[band].n, 3)
  assert.equal(store.bands[band].worked, 2)
  const cal = calibratedProbability(store, 0.72)
  assert.equal(cal.band, band)
  assert.equal(cal.observed, Number((2 / 3).toFixed(4)))
  // 实测动手率 2/3 低于先验 0.72，Beta 平滑后应被往下拉，但不至于直落到 2/3。
  assert.ok(cal.adjusted < 0.72 && cal.adjusted > 2 / 3, `adjusted=${cal.adjusted}`)
  // 反向：实测高于先验时被往上拉。
  let high = recordOutcome({ version: 1, bands: {}, recent: [] }, { p: 0.31, worked: true })
  high = recordOutcome(high, { p: 0.31, worked: true })
  assert.ok(calibratedProbability(high, 0.31).adjusted > 0.31)
})

test('没有样本时校准原样返回先验', () => {
  const cal = calibratedProbability({ version: 1, bands: {}, recent: [] }, 0.31)
  assert.equal(cal.n, 0)
  assert.equal(cal.observed, null)
  assert.equal(cal.adjusted, 0.31)
})

test('calibrationReport 给出每段样本与实际动手率、阈值两侧对比', () => {
  let store = { version: 1, bands: {}, recent: [] }
  store = recordOutcome(store, { p: 0.72, worked: true })
  store = recordOutcome(store, { p: 0.72, worked: true })
  store = recordOutcome(store, { p: 0.31, worked: false })
  const report = calibrationReport(store)
  assert.equal(report.samples, 3)
  assert.equal(report.worked, 2)
  assert.equal(report.aboveRate, 1)
  assert.equal(report.belowRate, 0)
  const band = report.bands.find((row) => row.band === bandOf(0.72))
  assert.equal(band.n, 2)
  assert.equal(band.rate, 1)
})

test('阈值就是判定线：p 恰好到 0.5 也算续推', () => {
  assert.equal(SCORE_THRESHOLD, 0.5)
  // promise-unmet(-0.6+0.6=0) → 正好 0.5
  const r = scoreContinuation({ promiseUnmet: true })
  assert.equal(r.p, 0.5)
  assert.equal(r.decision, true)
})