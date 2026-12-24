/** 自动重试：配置收敛、死路判定、退避、接管与放手。 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { createRetryController, delayFor, isDeadFailure, normalizeRetry, RETRY_DEFAULTS } from '../host/retry.js'

describe('normalizeRetry', () => {
  test('0 attempts means infinite, bad numbers fall back', () => {
    assert.equal(normalizeRetry({ maxAttempts: 0 }).maxAttempts, 0)
    assert.equal(normalizeRetry({ maxAttempts: -5 }).maxAttempts, 0)
    assert.equal(normalizeRetry({ maxAttempts: 'abc' }).maxAttempts, RETRY_DEFAULTS.maxAttempts)
    assert.equal(normalizeRetry({}).enabled, true)
    assert.equal(normalizeRetry({ enabled: false }).enabled, false)
  })

  test('maxDelay never goes below the first delay', () => {
    const cfg = normalizeRetry({ initialDelayMs: 5000, maxDelayMs: 100 })
    assert.ok(cfg.maxDelayMs >= cfg.initialDelayMs)
  })
})

describe('isDeadFailure', () => {
  test('auth, subscription and balance failures are dead ends', () => {
    assert.equal(isDeadFailure({ status: 401 }), true)
    assert.equal(isDeadFailure({ status: 403 }), true)
    assert.equal(isDeadFailure({ code: 'AUTHENTICATION' }), true)
    assert.equal(isDeadFailure({ message: '订阅过期，请续费' }), true)
    assert.equal(isDeadFailure({ message: '余额不足' }), true)
  })

  test('an ordinary hiccup is not a dead end', () => {
    assert.equal(isDeadFailure({ status: 500, message: 'upstream reset' }), false)
    assert.equal(isDeadFailure({ code: 'HTTP_429', message: 'rate limited' }), false)
    assert.equal(isDeadFailure(null), false)
  })

  test('account pool exhaustion is retryable even with 401/403 + AUTH', () => {
    assert.equal(isDeadFailure({
      code: 'MISSING_CREDENTIAL',
      message: 'aggregate: 此刻没有可用账号（所有候选在尝试前都不可用）',
    }), false)
    assert.equal(isDeadFailure({
      code: 'AUTH',
      status: 403,
      message: 'aggregate: trae（mimo-v2.6-flash）上游失败：所有账号均不可用（code=4011 access_rejected [U002]） code=AUTH status=403',
    }), false)
    assert.equal(isDeadFailure({ code: 'MISSING_CREDENTIAL' }), false)
  })
})

describe('delayFor', () => {
  const cfg = normalizeRetry({ initialDelayMs: 1000, maxDelayMs: 5000, backoffFactor: 2, jitterRatio: 0, respectRetryAfter: true })
  test('exponential with a cap', () => {
    assert.equal(delayFor(1, cfg), 1000)
    assert.equal(delayFor(2, cfg), 2000)
    assert.equal(delayFor(5, cfg), 5000)
  })

  test('listens to provider hints', () => {
    assert.equal(delayFor(3, cfg, { providerRetryAfterMs: 700 }), 700)
    assert.equal(delayFor(3, cfg, { providerRetryAfterMs: 99 * 60 * 1000 }), 5000)
  })
})

describe('controller', () => {
  const build = ({ cfg, next }) => {
    let clock = 0
    const controller = createRetryController({
      readConfig: async () => normalizeRetry(cfg),
      now: () => clock,
      sleep: async (ms) => { clock += ms },
      random: () => 0.5,
    })
    return { controller, next, clockNow: () => clock }
  }

  test('takes over until the count budget runs out', async () => {
    const { controller } = build({ cfg: { maxAttempts: 2, initialDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 }, next: async () => ({ kind: 'error' }) })
    assert.deepEqual(await controller.handle({ agent: { id: 'a' }, failure: { status: 500 } }, async () => ({ kind: 'error' })), { kind: 'retry' })
    assert.deepEqual(await controller.handle({ agent: { id: 'a' }, failure: { status: 500 } }, async () => ({ kind: 'error' })), { kind: 'retry' })
    assert.deepEqual(await controller.handle({ agent: { id: 'a' }, failure: { status: 500 } }, async () => ({ kind: 'error' })), { kind: 'error' })
    assert.equal(controller.snapshot().exhausted, 1)
    assert.equal(controller.snapshot().takeovers, 2)
  })

  test('never fights the built-in retry and never chases a dead end', async () => {
    const { controller } = build({ cfg: {}, next: async () => ({ kind: 'retry' }) })
    assert.deepEqual(await controller.handle({ failure: { status: 500 } }, async () => ({ kind: 'retry' })), { kind: 'retry' })
    assert.equal(controller.snapshot().takeovers, 0)
    const dead = await controller.handle({ agent: { id: 'b' }, failure: { status: 401 } }, async () => ({ kind: 'error' }))
    assert.deepEqual(dead, { kind: 'error' })
    assert.equal(controller.snapshot().deadEnds, 1)
  })

  test('infinite mode keeps going until the total budget is spent', async () => {
    const { controller } = build({ cfg: { maxAttempts: 0, maxTotalMs: 100, initialDelayMs: 40, maxDelayMs: 40, jitterRatio: 0, incidentGapMs: 10_000 }, next: async () => ({ kind: 'error' }) })
    let result = await controller.handle({ agent: { id: 'c' }, failure: { status: 503 } }, async () => ({ kind: 'error' }))
    assert.deepEqual(result, { kind: 'retry' })
    for (let i = 0; i < 5 && result.kind === 'retry'; i += 1) {
      result = await controller.handle({ agent: { id: 'c' }, failure: { status: 503 } }, async () => ({ kind: 'error' }))
    }
    assert.deepEqual(result, { kind: 'error' }, 'the budget, not the count, stops it')
    assert.ok(controller.snapshot().overBudget >= 1)
  })

  test('disabled means hands off', async () => {
    const { controller } = build({ cfg: { enabled: false }, next: async () => ({ kind: 'error' }) })
    assert.deepEqual(await controller.handle({ failure: { status: 500 } }, async () => ({ kind: 'error' })), { kind: 'error' })
    assert.equal(controller.snapshot().takeovers, 0)
  })

  test('takeBudget shares the count budget and stops at maxAttempts', async () => {
    const { controller } = build({ cfg: { maxAttempts: 2, incidentGapMs: 10_000, initialDelayMs: 0 }, next: async () => ({ kind: 'error' }) })
    const a = await controller.takeBudget('s1')
    assert.equal(a.allow, true)
    assert.equal(a.round, 1)
    assert.equal(a.maxAttempts, 2)
    const b = await controller.takeBudget('s1')
    assert.equal(b.allow, true)
    assert.equal(b.round, 2)
    const c = await controller.takeBudget('s1')
    assert.equal(c.allow, false)
    assert.equal(c.reason, 'exhausted')
    assert.equal(controller.snapshot().lastCode, 'MAX_TOKENS')
  })

  test('takeBudget respects the total-time budget and enabled switch', async () => {
    // takeBudget 不 sleep，用一个每次调用自增 60ms 的时钟模拟时间流逝。
    let clock = 0
    const timed = createRetryController({
      readConfig: async () => normalizeRetry({ maxAttempts: 0, maxTotalMs: 100, incidentGapMs: 10_000 }),
      now: () => { clock += 60; return clock },
    })
    assert.equal((await timed.takeBudget('s2')).allow, true)
    assert.equal((await timed.takeBudget('s2')).allow, true)
    assert.equal((await timed.takeBudget('s2')).reason, 'over-budget')
    const off = build({ cfg: { enabled: false } })
    assert.equal((await off.controller.takeBudget('s3')).reason, 'disabled')
  })

  test('a request retry and a trunc continuation draw from the same budget', async () => {
    const { controller } = build({ cfg: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0, incidentGapMs: 10_000 }, next: async () => ({ kind: 'error' }) })
    await controller.handle({ agent: { id: 's4' }, failure: { status: 500 } }, async () => ({ kind: 'error' })) // 1
    assert.equal((await controller.takeBudget('s4')).round, 2) // 2
    assert.equal((await controller.takeBudget('s4')).reason, 'exhausted') // 用尽
  })

  test('interrupted retries are finite, independent, and reset on success', async () => {
    const { controller } = build({ cfg: { maxAttempts: 2, initialDelayMs: 0 }, next: async () => ({ kind: 'error' }) })
    // 请求重试与截断补完不挤占崩溃恢复的次数
    await controller.handle({ agent: { id: 's5' }, failure: { status: 500 } }, async () => ({ kind: 'error' }))
    await controller.takeBudget('s5')
    assert.equal((await controller.takeInterruptedBudget('s5')).round, 1)
    assert.equal((await controller.takeInterruptedBudget('s5')).round, 2)
    assert.equal((await controller.takeInterruptedBudget('s5')).reason, 'exhausted')
    assert.equal(controller.snapshot().interruptedExhausted, 1)
    assert.equal(controller.snapshot().interruptedTakeovers, 2)
    // 重试成功后归零，下次崩溃重新从第 1 次算
    controller.resetInterrupted('s5')
    assert.equal(controller.snapshot().interruptedReset, 1)
    assert.equal((await controller.takeInterruptedBudget('s5')).round, 1)
  })

  test('interrupted budget respects enabled and total-time caps', async () => {
    let clock = 0
    const timed = createRetryController({
      readConfig: async () => normalizeRetry({ maxAttempts: 0, maxTotalMs: 100, incidentGapMs: 10_000 }),
      now: () => { clock += 60; return clock },
    })
    assert.equal((await timed.takeInterruptedBudget('s6')).allow, true)
    assert.equal((await timed.takeInterruptedBudget('s6')).allow, true)
    assert.equal((await timed.takeInterruptedBudget('s6')).reason, 'over-budget')
    const off = build({ cfg: { enabled: false } })
    assert.equal((await off.controller.takeInterruptedBudget('s7')).reason, 'disabled')
  })
})
