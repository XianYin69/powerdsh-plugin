/**
 * 反思增强的自动回归闭环（人在回路旁）：
 *   · 默认关；人设目标 + 满意判据后自动迭代，不逐轮点确认；
 *   · 每轮记录上次产出 / 判据结果 / 修正项 / 本轮判据；
 *   · 连续 N 轮全绿且无未修项 → 收敛；连续 M 轮无进展 / 反复红同一处 / 超轮次 → blocked + issue；
 *   · 人可随时叫停、改满意标准；不删数据、不自动回滚。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_REGRESSION_CONFIG,
  REGRESSION_FILE,
  REGRESSION_STATUSES,
  beginCheck,
  buildIssue,
  canTransition,
  collectTimeline,
  configureRegression,
  defaultCriteriaRunner,
  emptyLedger,
  failureSignature,
  finishCheck,
  normalizeCriteria,
  readRegressionLedger,
  regressionDirective,
  regressionPath,
  regressionSummary,
  renderTimeline,
  runRegressionRound,
  runUntilConverged,
  satisfactionCriteria,
  setSatisfactionCriteria,
  stopRegression,
  transitionRegression,
  writeRegressionLedger,
} from '../host/regression.js'
import { authorizeProject } from '../host/project.js'
import { cleanupAll, isolateHome, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

const NOW = Date.parse('2026-12-24T12:00:00.000Z')
const AT = new Date(NOW).toISOString()
const criteria = (overrides = {}) => satisfactionCriteria({
  regressionEnabled: true,
  regressionCommand: 'node --test test/digest.test.mjs',
  regressionMaxRounds: 6,
  regressionNoProgressRounds: 3,
  regressionConsecutiveGreen: 2,
  ...overrides,
})

const opened = (overrides = {}) => configureRegression(emptyLedger('/tmp/demo', { now: AT }), {
  goal: '让回归闭环跑通',
  config: { regressionEnabled: true, regressionCommand: 'node --test test/digest.test.mjs' },
  criteria: overrides,
  now: AT,
})

describe('默认关与人在回路旁设定', () => {
  test('默认关：不设 enabled 就不允许开跑', () => {
    assert.equal(DEFAULT_REGRESSION_CONFIG.regressionEnabled, false)
    assert.equal(satisfactionCriteria({}).enabled, false)
    const ledger = emptyLedger('/tmp/demo', { now: AT })
    assert.equal(beginCheck(ledger, { now: AT }).ok, false)
    assert.equal(ledger.status, 'open')
  })

  test('人设目标和满意判据后开启，参数可按人要求覆盖', () => {
    const ledger = opened({ regressionMaxRounds: 10, regressionNoProgressRounds: 2, regressionConsecutiveGreen: 3 })
    assert.equal(ledger.enabled, true)
    assert.equal(ledger.status, 'open')
    assert.equal(ledger.goal, '让回归闭环跑通')
    assert.equal(ledger.criteria.maxRounds, 10)
    assert.equal(ledger.criteria.noProgressRounds, 2)
    assert.equal(ledger.criteria.consecutiveGreen, 3)
    assert.equal(ledger.criteria.command, 'node --test test/digest.test.mjs')
    assert.ok(regressionDirective(ledger).includes('连续 3 轮全绿'))
    assert.deepEqual(regressionSummary(ledger).status, 'open')
  })

  test('状态机只走合法迁移，不允许 open 直跳 verified', () => {
    assert.deepEqual([...REGRESSION_STATUSES], ['open', 'checking', 'revising', 'verified', 'blocked', 'stopped'])
    assert.equal(canTransition('open', 'checking').ok, true)
    assert.equal(canTransition('open', 'verified').ok, false)
    assert.equal(canTransition('checking', 'revising').ok, true)
    assert.equal(canTransition('verified', 'checking').ok, false)
    assert.equal(canTransition('blocked', 'checking').ok, true)
    assert.equal(canTransition('stopped', 'checking').ok, true)
  })
})

describe('每轮记录与自动迭代', () => {
  test('每轮落四个字段：上次产出 / 判据结果 / 修正项 / 本轮判据', () => {
    const start = beginCheck(opened(), { now: AT }).ledger
    const step = finishCheck(start, {
      previousOutput: '改了 host/digest.js',
      criteriaResult: { ok: false, exitCode: 1, tail: 'AssertionError: expected 1 got 2\n  at test/a.test.mjs:10' },
      revision: ['把计数改成 2'],
      nextCriteria: '复跑 node --test',
      now: AT,
    })
    assert.equal(step.ok, true)
    assert.equal(step.ledger.status, 'revising')
    assert.equal(step.round.round, 1)
    assert.equal(step.round.previousOutput, '改了 host/digest.js')
    assert.equal(step.round.criteriaResult.ok, false)
    assert.ok(step.round.criteriaResult.signature.includes('AssertionError'))
    assert.deepEqual(step.round.revision, ['把计数改成 2'])
    assert.equal(step.round.nextCriteria, '复跑 node --test')
    assert.equal(step.ledger.nextCriteria, '复跑 node --test')
  })

  test('连续 N 轮判据全绿且无未修项 → 收敛 verified', () => {
    let ledger = opened({ regressionConsecutiveGreen: 2 })
    for (let i = 0; i < 2; i += 1) {
      ledger = beginCheck(ledger, { now: AT }).ledger
      const step = finishCheck(ledger, { criteriaResult: { ok: true, exitCode: 0 }, now: AT })
      ledger = step.ledger
      assert.equal(step.converged, i === 1)
    }
    assert.equal(ledger.status, 'verified')
    assert.equal(ledger.consecutiveGreen, 2)
    assert.equal(ledger.rounds.length, 2)
    assert.equal(ledger.issue, null)
  })

  test('绿了但仍有未修项（revision 非空）不算收敛', () => {
    let ledger = opened({ regressionConsecutiveGreen: 1 })
    ledger = beginCheck(ledger, { now: AT }).ledger
    const step = finishCheck(ledger, { criteriaResult: { ok: true, exitCode: 0 }, revision: ['清理临时文件'], now: AT })
    assert.equal(step.converged, false)
    assert.equal(step.ledger.status, 'revising')
  })

  test('连续 M 轮无进展 → blocked + pdsh_issue 拍板卡，不无限转', () => {
    let ledger = opened({ regressionNoProgressRounds: 3, regressionMaxRounds: 20 })
    for (let i = 0; i < 3; i += 1) {
      ledger = beginCheck(ledger, { now: AT }).ledger
      const step = finishCheck(ledger, {
        criteriaResult: { ok: false, exitCode: 1, tail: `Error: fail #${i}` },
        revision: [],
        now: AT,
      })
      ledger = step.ledger
    }
    assert.equal(ledger.status, 'blocked')
    assert.equal(ledger.noProgress, 3)
    assert.equal(stepOf(ledger).blocked, true)
    assert.equal(ledger.issue.action, 'ask')
    assert.ok(ledger.issue.title.includes('僵局'))
    assert.ok(ledger.issue.options.length >= 2)
  })

  test('判据反复红同一处 → 提前停下交卡', () => {
    let ledger = opened({ regressionNoProgressRounds: 5, regressionMaxRounds: 20 })
    const same = { ok: false, exitCode: 1, tail: 'AssertionError: same failure\n  at test/x.test.mjs:7' }
    for (let i = 0; i < 3; i += 1) {
      ledger = beginCheck(ledger, { now: AT }).ledger
      ledger = finishCheck(ledger, { criteriaResult: same, revision: [`尝试 ${i}`], now: AT }).ledger
    }
    assert.equal(ledger.status, 'blocked')
    assert.equal(ledger.sameSignature, 3)
    assert.ok(ledger.issue.question.includes('同一处'))
  })

  test('达到最大轮次也停下交卡', () => {
    let ledger = opened({ regressionMaxRounds: 2, regressionNoProgressRounds: 99 })
    for (let i = 0; i < 2; i += 1) {
      ledger = beginCheck(ledger, { now: AT }).ledger
      ledger = finishCheck(ledger, { criteriaResult: { ok: false, tail: `fail ${i}` }, revision: [`修 ${i}`], now: AT }).ledger
    }
    assert.equal(ledger.status, 'blocked')
    assert.ok(ledger.issue.question.includes('最大轮次'))
  })

  test('runUntilConverged 自动跑完，不需要逐轮确认', async () => {
    const ledger = opened({ regressionConsecutiveGreen: 2, regressionMaxRounds: 6 })
    let calls = 0
    const result = await runUntilConverged('/tmp/demo', ledger, {
      criteriaRunner: async () => ({ ok: ++calls >= 2, exitCode: calls >= 2 ? 0 : 1, tail: calls >= 2 ? '' : 'still red' }),
      revise: async () => ['按失败尾巴修'],
    })
    assert.equal(result.ok, true)
    assert.equal(result.converged, true)
    assert.equal(result.ledger.status, 'verified')
    assert.equal(result.history.length, 3, '1 红 + 2 绿')
    assert.equal(result.ledger.rounds[0].revision.length, 1)
    assert.equal(calls, 3)
  })
})

describe('判据执行器与 fail-open', () => {
  test('默认判据执行器跑真命令，异常收成失败结果不外抛', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    const ok = await defaultCriteriaRunner(root, { criteria: criteria({ regressionCommand: 'node -e "process.exit(0)"' }) })
    assert.equal(ok.ok, true)
    assert.equal(ok.exitCode, 0)
    const bad = await defaultCriteriaRunner(root, { criteria: criteria({ regressionCommand: 'node -e "process.exit(1)"' }) })
    assert.equal(bad.ok, false)
    assert.equal(bad.exitCode, 1)
    const boom = await defaultCriteriaRunner(root, {
      criteria: criteria({ regressionCommand: 'node -e "0"' }),
      exec: () => { throw new Error('exec exploded') },
    })
    assert.equal(boom.ok, false)
    assert.ok(boom.tail.includes('exec exploded'))
    const empty = await defaultCriteriaRunner(root, { criteria: satisfactionCriteria() })
    assert.equal(empty.ran, false)
    assert.equal(empty.ok, false)
  })

  test('状态归一：没命令、没结果、异常都不算绿', () => {
    assert.equal(normalizeCriteria(null).ok, false)
    assert.equal(normalizeCriteria({ ok: true, exitCode: undefined }).ok, true)
    assert.equal(normalizeCriteria({ ok: false, tail: 'x' }).ok, false)
    assert.equal(failureSignature({ ok: false, tail: '' }), 'exit:unknown')
    assert.equal(failureSignature({ ok: false, tail: 'FAIL test/a: expected 1 got 2\n  at test/a.test.mjs:9' }).includes('FAIL'), true)
    assert.equal(failureSignature({ ok: true }), '')
  })

  test('runRegressionRound 判据/修正抛异常也 fail-open 不中断', async () => {
    const result = await runRegressionRound('/tmp/demo', opened(), {
      criteriaRunner: async () => { throw new Error('runner died') },
      revise: async () => { throw new Error('revise died') },
    })
    assert.equal(result.ok, true)
    assert.equal(result.round.criteriaResult.ok, false)
    assert.ok(result.round.revision[0].includes('revise died'))
  })
})

describe('本地台账、人工叫停与改标准', () => {
  test('落盘往返，坏 JSON 留档不删数据', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    const ledger = opened()
    await writeRegressionLedger(root, ledger)
    const back = await readRegressionLedger(root)
    assert.equal(back.goal, ledger.goal)
    assert.equal(back.criteria.command, ledger.criteria.command)
    assert.equal(regressionPath(root), path.join(root, '.pdsh', REGRESSION_FILE))

    await fs.writeFile(regressionPath(root), '{broken', 'utf8')
    const recovered = await readRegressionLedger(root)
    assert.equal(recovered, null)
    await writeRegressionLedger(root, ledger)
    const backups = (await fs.readdir(path.join(root, '.pdsh'))).filter((name) => name.startsWith(`${REGRESSION_FILE}.broken-`))
    assert.equal(backups.length, 1, '坏文件改名留档，不删')
    assert.equal(await read(path.join(root, '.pdsh', backups[0])), '{broken')
  })

  test('人可随时叫停，不删历史轮次；改满意标准只覆盖标准', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    let ledger = opened({ regressionConsecutiveGreen: 2 })
    ledger = beginCheck(ledger, { now: AT }).ledger
    ledger = finishCheck(ledger, { criteriaResult: { ok: false, tail: 'red' }, revision: ['修'], now: AT }).ledger
    await writeRegressionLedger(root, ledger)

    const stopped = await stopRegression(root, { by: 'user', reason: '先手查', now: AT })
    assert.equal(stopped.ok, true)
    assert.equal(stopped.ledger.status, 'stopped')
    assert.equal(stopped.ledger.stoppedBy, 'user')
    assert.equal(stopped.ledger.rounds.length, 1)

    const reconfigured = await setSatisfactionCriteria(root, {
      goal: '新目标',
      criteria: { regressionMaxRounds: 3, regressionNoProgressRounds: 1 },
      now: AT,
    })
    assert.equal(reconfigured.ledger.goal, '新目标')
    assert.equal(reconfigured.ledger.criteria.maxRounds, 3)
    assert.equal(reconfigured.ledger.criteria.noProgressRounds, 1)
    assert.equal(reconfigured.ledger.rounds.length, 1, '历史不删')
  })

  test('transitionRegression 要带人，且非法迁移被拒', () => {
    const ledger = opened()
    assert.equal(transitionRegression(ledger, 'stopped', { now: AT }).ok, false)
    assert.equal(transitionRegression(ledger, 'stopped', { by: 'user', reason: '够了', now: AT }).ledger.stopReason, '够了')
    assert.equal(canTransition('stopped', 'verified').ok, false)
    assert.equal(buildIssue(ledger, '人工要求').title.includes('僵局'), true)
  })

  test('runUntilConverged 支持人工随时叫停', async () => {
    const result = await runUntilConverged('/tmp/demo', opened(), {
      shouldStop: ({ step }) => step >= 1,
      criteriaRunner: async () => ({ ok: false, tail: 'red' }),
    })
    assert.equal(result.stopped, true)
    assert.equal(result.ledger.status, 'stopped')
    assert.equal(result.history.length, 1)
  })

  test('过程时间线收集 journal / issues / tickets / regression，并渲染', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    await fs.mkdir(path.join(root, '.pdsh', 'journal'), { recursive: true })
    await fs.writeFile(path.join(root, '.pdsh', 'journal', '2026-12-24-task-013.md'), '# Journal\n\n### 第 1 轮\n\n修好了时间线\n', 'utf8')
    await writeRegressionLedger(root, opened())
    const events = await collectTimeline(root, { now: NOW, days: 7, limit: 20 })
    assert.ok(events.some((e) => e.kind === 'journal' && e.summary.includes('时间线')))
    assert.ok(events.some((e) => e.kind === 'regression' && e.source.includes(REGRESSION_FILE)))
    const md = renderTimeline(events)
    assert.ok(md.includes('journal'))
    assert.equal(renderTimeline([]).includes('没有过程事件'), true)
  })
})

function stepOf(ledger) {
  return { blocked: Boolean(ledger.issue) }
}
