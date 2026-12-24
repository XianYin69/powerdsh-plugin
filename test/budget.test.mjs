import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  BUDGET_OPTIONS,
  applyBudgetGate,
  budgetDecisionCard,
  budgetPath,
  budgetSummary,
  checkBudget,
  measureTurn,
  readBudgetLedger,
  writeBudgetLedger,
} from '../host/budget.js'
import { DEFAULT_PRICES } from '../host/cost.js'
import { cleanupAll, isolateHome, readJsonFile } from './helpers.mjs'

// 台账落在 DSH_HOME 下：每个测试文件一个独立 home，跑完整个目录清掉。
before(async () => {
  await isolateHome()
})
after(cleanupAll)

const turn = {
  inTokens: 1000,
  outTokens: 500,
  cachedTokens: 2000,
  reasoningTokens: 200,
  toolCalls: 3,
  found: true,
}

test('measureTurn: 三条量齐全，金额按三档单价折算并标 estimated', () => {
  const m = measureTurn(turn)
  // 总 token 不重复加 reasoning：多数 provider 的 completion_tokens 已含推理。
  assert.equal(m.tokens, 1000 + 500 + 2000)
  assert.equal(m.allTokens, 1000 + 500 + 2000 + 200)
  assert.equal(m.calls, 1)
  assert.equal(m.toolCalls, 3)
  assert.equal(
    m.yuan,
    (2000 * DEFAULT_PRICES.hit + 1000 * DEFAULT_PRICES.miss + 500 * DEFAULT_PRICES.output) / 1000000,
  )
  assert.equal(m.estimated, true)
})

test('measureTurn: 认宿主 usage 别名，缺字段归零不崩', () => {
  const m = measureTurn({ input: 10, completion_tokens: 20, cacheRead: 5 })
  assert.equal(m.inTokens, 10)
  assert.equal(m.outTokens, 20)
  assert.equal(m.cachedTokens, 5)
  // 总 token = 未命中输入 + 输出 + 命中输入：hit 与 miss 不重叠（口径同 summarizeRecentTurns）。
  assert.equal(m.tokens, 35)
  assert.equal(m.yuan, (5 * DEFAULT_PRICES.hit + 10 * DEFAULT_PRICES.miss + 20 * DEFAULT_PRICES.output) / 1000000)
  const empty = measureTurn()
  assert.deepEqual({ tokens: empty.tokens, calls: empty.calls, yuan: empty.yuan }, { tokens: 0, calls: 0, yuan: 0 })
})

test('measureTurn: calls 显式给值时优先，只有 found 时按 1 计', () => {
  assert.equal(measureTurn({ ...turn, calls: 4 }).calls, 4)
  assert.equal(measureTurn({ ...turn, calls: 4, modelCalls: 9 }).calls, 4)
  assert.equal(measureTurn({ ...turn, found: true }).calls, 1)
  assert.equal(measureTurn(turn).calls, 1)
  assert.equal(measureTurn({ ...turn, found: false, calls: undefined, modelCalls: undefined }).calls, 0)
})

test('checkBudget: 全关默认不拦，任一条到线即停', () => {
  const off = checkBudget({ tokens: 999999, calls: 999999, yuan: 999999 }, {})
  assert.equal(off.stop, false)
  assert.equal(off.blocked, false)
  assert.deepEqual(off.reasons, [])

  const at = checkBudget({ tokens: 100, calls: 2, yuan: 0.5 }, { budgetMaxTokens: 100, budgetMaxCalls: 2, budgetMaxYuan: 0.5 })
  assert.equal(at.stop, true)
  assert.equal(at.blocked, true)
  assert.deepEqual(at.reasons, ['tokens', 'calls', 'yuan'])

  const partial = checkBudget({ tokens: 99, calls: 2, yuan: 0.1 }, { budgetMaxTokens: 100, budgetMaxCalls: 2, budgetMaxYuan: 0.5 })
  assert.deepEqual(partial.reasons, ['calls'])
  assert.equal(partial.stop, true)
  assert.deepEqual(partial.remaining, { tokens: 1, calls: 0, yuan: 0.4 })
  assert.ok(partial.ratio.tokens < 1)
  assert.equal(partial.ratio.calls, 1)
})

test('checkBudget: 0 与负值一律当不设限，负用量归零', () => {
  const off = checkBudget({ tokens: -5, calls: -1, yuan: -1 }, { budgetMaxTokens: -10, budgetMaxCalls: 0, budgetMaxYuan: 0 })
  assert.equal(off.stop, false)
  assert.equal(off.blocked, false)
  assert.equal(off.used.tokens, 0)
})

test('applyBudgetGate: 未到线给空决策卡，台账记一笔', () => {
  const { store, check, decisionCard, used } = applyBudgetGate(
    { version: 1, rounds: [], stops: 0, grants: 0, lastStopAt: '' },
    turn,
    { budgetMaxTokens: 100000 },
    { root: '/r', taskId: 'T-1', round: 3 },
  )
  assert.equal(check.stop, false)
  assert.equal(decisionCard, null)
  assert.equal(used.tokens, 3500)
  assert.equal(store.stops, 0)
  assert.equal(store.rounds.length, 1)
  assert.equal(store.rounds[0].stop, false)
  assert.equal(store.rounds[0].round, 3)
  assert.equal(store.rounds[0].taskId, 'T-1')
  assert.equal(store.rounds[0].grant, false)
})

test('applyBudgetGate: 到线产出决策卡载荷，选项与上下文可落 pdsh_issue', () => {
  const result = applyBudgetGate(
    { version: 1, rounds: [], stops: 0, grants: 0, lastStopAt: '' },
    { inTokens: 1000, outTokens: 0, cachedTokens: 0, reasoningTokens: 0, toolCalls: 0, calls: 8, found: true },
    { budgetMaxCalls: 8 },
    { root: '/r', taskId: 'T-2', at: '2026-12-24T00:00:00.000Z' },
  )
  assert.equal(result.check.stop, true)
  assert.equal(result.store.stops, 1)
  assert.equal(result.store.lastStopAt, '2026-12-24T00:00:00.000Z')
  const card = result.decisionCard
  assert.equal(card.title, '预算到线：继续、收尾还是停？')
  assert.deepEqual(card.options, [...BUDGET_OPTIONS])
  assert.match(card.question, /模型调用：8 \/ 8/)
  const ctx = JSON.parse(card.context)
  assert.equal(ctx.kind, 'budget-gate')
  assert.equal(ctx.taskId, 'T-2')
  assert.deepEqual(ctx.reasons, ['calls'])
  assert.equal(ctx.estimated, true)
  assert.match(ctx.reasons.join(','), /calls/)
})

test('applyBudgetGate: 同轮累计计数，不因每次判定清零', () => {
  let acc = { tokens: 400, calls: 0, yuan: 0 }
  let store = { version: 1, rounds: [], stops: 0, grants: 0, lastStopAt: '' }
  let result = applyBudgetGate(store, { inTokens: 300, outTokens: 0, calls: 1, found: true }, { budgetMaxTokens: 1000, budgetMaxCalls: 3 }, { accumulated: acc, root: '/r' })
  acc = { tokens: result.used.tokens, calls: result.used.calls, yuan: result.used.yuan }
  store = result.store
  assert.equal(result.check.stop, false)
  assert.equal(result.used.tokens, 700)

  result = applyBudgetGate(store, { inTokens: 400, outTokens: 0, calls: 3, found: true }, { budgetMaxTokens: 1000, budgetMaxCalls: 3 }, { accumulated: acc, root: '/r' })
  assert.equal(result.used.tokens, 1100)
  assert.deepEqual(result.check.reasons, ['tokens', 'calls'])
})

test('applyBudgetGate: 用户点卡选加预算时只记授权，闸门仍停', () => {
  const result = applyBudgetGate(
    { version: 1, rounds: [], stops: 0, grants: 0, lastStopAt: '' },
    turn,
    { budgetMaxTokens: 1000 },
    { root: '/r', grant: true },
  )
  assert.equal(result.store.grants, 1)
  assert.equal(result.check.stop, true)
  assert.equal(result.store.rounds[0].grant, true)
})

test('budgetSummary: 面板投影带线与停次数', () => {
  const store = {
    version: 1,
    rounds: [{ at: 'x', totalTokens: 900, totalCalls: 2, totalYuan: 0.2, stop: true, reasons: ['tokens'] }],
    stops: 3,
    grants: 1,
    lastStopAt: '2026-12-24T00:00:00.000Z',
  }
  const summary = budgetSummary(store, { budgetMaxTokens: 1000, budgetMaxYuan: 1 })
  assert.equal(summary.enabled, true)
  assert.deepEqual(summary.limits, { tokens: 1000, calls: 0, yuan: 1 })
  assert.deepEqual(summary.lastUsed, { tokens: 900, calls: 2, yuan: 0.2, estimated: true })
  assert.equal(summary.stops, 3)
  assert.equal(summary.grants, 1)
  const off = budgetSummary({ version: 1, rounds: [], stops: 0, grants: 0, lastStopAt: '' }, {})
  assert.equal(off.enabled, false)
  assert.equal(off.lastUsed.tokens, 0)
})

test('budget 台账：读坏文件收敛、写读往返、与网关同路径', async () => {
  const p = budgetPath()
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, '{ not json', 'utf8')
  const broken = await readBudgetLedger()
  assert.deepEqual(broken.rounds, [])
  assert.equal(broken.stops, 0)

  const store = applyBudgetGate(broken, turn, { budgetMaxTokens: 1000 }, { root: '/r', taskId: 'T-9' }).store
  await writeBudgetLedger(store)
  const back = await readBudgetLedger()
  assert.equal(back.rounds.length, 1)
  assert.equal(back.rounds[0].taskId, 'T-9')
  assert.equal(back.rounds[0].totalTokens, 3500)
  const file = await readJsonFile(p)
  // 3500 已超 1000 那条线：落盘的这一笔必须带 stop 与原因，台账才回答得了「为什么停」。
  assert.equal(file.rounds[0].stop, true)
  assert.deepEqual(file.rounds[0].reasons, ['tokens'])
})
