/**
 * Auto-continue: the pure gate and the directive it queues.
 *
 * The live path (a `session/event` → timer → queue) stays impure; everything
 * that decides *whether* and *what* is a pure function, tested here.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { continueBudget, continueDecision, continuationDirective, detectQuestion } from '../host/surface.js'
import { DEFAULT_CONFIG } from '../host/core.js'
import { cleanupAll } from './helpers.mjs'

after(cleanupAll)

const task = { id: 'task-007', goal: '接入支付回调', branch: 'PowerDSH-task-007' }
const root = 'C:/work/demo'

describe('continueDecision', () => {
  test('no open task still continues by default (and can be turned off)', () => {
    // "不用我一遍遍喊继续": without this the plugin only nudged inside tasks
    assert.equal(continueDecision({ activeTask: null, config: DEFAULT_CONFIG, rounds: 0 }).queue, true)
    const strict = { ...DEFAULT_CONFIG, autoContinueWithoutTask: false }
    assert.deepEqual(continueDecision({ activeTask: null, config: strict, rounds: 0 }), {
      queue: false,
      why: 'no-active-task',
    })
    assert.equal(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 1 }).queue, true)
  })

  test('respects the per-project switch', () => {
    const off = { ...DEFAULT_CONFIG, autoContinue: false }
    assert.deepEqual(continueDecision({ activeTask: task, config: off, rounds: 1 }), {
      queue: false,
      why: 'disabled',
    })
    // an explicit true still queues
    assert.equal(continueDecision({ activeTask: task, config: { ...off, autoContinue: true }, rounds: 1 }).queue, true)
  })

  test('only continues a clean turn', () => {
    for (const reason of ['aborted', 'error', 'cancelled']) {
      assert.deepEqual(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, reason, rounds: 1 }), {
        queue: false,
        why: `turn-${reason}`,
      })
    }
    assert.equal(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, reason: 'completed', rounds: 1 }).queue, true)
    assert.equal(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, reason: undefined, rounds: 1 }).queue, true)
  })

  test('stops at the round budget (rounds = rounds already burned)', () => {
    const config = { ...DEFAULT_CONFIG, autoContinueMaxRounds: 3 }
    assert.deepEqual(continueDecision({ activeTask: task, config, rounds: 3 }), {
      queue: false,
      why: 'round-budget',
      maxRounds: 3,
    })
    // 2 burned -> the third round is still allowed, and it reports 3/3
    const last = continueDecision({ activeTask: task, config, rounds: 2 })
    assert.equal(last.queue, true)
    assert.equal(last.why, 'round-3')
    assert.equal(last.round, 3)
    // nothing burned yet -> round 1, never 0
    assert.equal(continueDecision({ activeTask: task, config, rounds: 0 }).round, 1)
    assert.equal(continueDecision({ activeTask: task, config, rounds: undefined }).round, 1)
  })

  test('the default is now on, with a sane budget', () => {
    // this is the decision the user asked for: safe-by-default on the page
    assert.equal(DEFAULT_CONFIG.autoContinue, true)
    const decision = continueDecision({ activeTask: task, config: DEFAULT_CONFIG, reason: 'completed', rounds: 2 })
    assert.deepEqual(decision, { queue: true, why: 'round-3', rounds: 2, round: 3, maxRounds: DEFAULT_CONFIG.autoContinueMaxRounds })
  })
})

describe('continuationDirective', () => {
  test('names the task, the branch and the root', () => {
    const text = continuationDirective(task, root, 2, 8, undefined)
    assert.match(text, /\[PowerDSH 自动续推 2\/8\]/)
    assert.match(text, /task-007/)
    assert.match(text, /接入支付回调/)
    assert.match(text, new RegExp(`项目根：${root}`))
    assert.match(text, /PowerDSH-task-007/)
  })

  test('carries the four steps and no empty lines', () => {
    const text = continuationDirective(task, root, 1, 8, undefined)
    for (const step of ['先 `pdsh_project`', '`pdsh_fanout`', '`pdsh_task_done`', '卡住就说明卡点']) {
      assert.ok(text.includes(step), `missing: ${step}`)
    }
    assert.doesNotMatch(text, /\n\s*\n\s*\n/)
    assert.doesNotMatch(text, /上下文压力/, 'no pressure line when pressure is unknown')
  })

  test('adds the pressure reading, and an extra warning past 80%', () => {
    const calm = continuationDirective(task, root, 1, 8, { ratio: 0.42, tokens: 4200, window: 10000 })
    assert.match(calm, /上下文压力：42%（4200\/10000 tokens）/)
    assert.doesNotMatch(calm, /已超 80%/)
    const hot = continuationDirective(task, root, 1, 8, { ratio: 0.91, tokens: 9100, window: 10000 })
    assert.match(hot, /上下文压力：91%/)
    assert.match(hot, /已超 80%/)
  })

  test('survives a task without a goal', () => {
    const text = continuationDirective({ id: 'task-001', goal: '', branch: 'PowerDSH-task-001' }, root, 1, 8, undefined)
    assert.match(text, /（未填写目标）/)
  })
})

describe('detectQuestion (a question pauses continuation, it does not end the task)', () => {
  test('a closing question mark is enough', () => {
    assert.equal(detectQuestion('要我先跑测试吗？'), true)
    assert.equal(detectQuestion('两个方案你选哪个?'), true)
  })

  test('plain statements are not questions', () => {
    for (const text of ['收尾完成。', '先这样，我去做下一步。', '', undefined, '任务已收尾，tag 已打。']) {
      assert.equal(detectQuestion(text), false, `input ${JSON.stringify(text)}`)
    }
  })

  test('a question after a code fence still counts (the fence is ignored)', () => {
    assert.equal(detectQuestion('```js\nconsole.log(1)\n```\n要我改吗？'), true)
  })

  test('"A 还是 B" in a short closing line is a decision for the human', () => {
    assert.equal(detectQuestion('要继续还是先收尾'), true)
    // ...but not when it is buried in a long paragraph
    assert.equal(detectQuestion('这一段比较长，'.repeat(20) + '还是先这样吧'), false)
  })
})

describe('continueDecision: pausing for the human', () => {
  test('a turn that asked something does not queue another directive', () => {
    assert.deepEqual(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, reason: 'completed', rounds: 3, askedUser: true }), {
      queue: false,
      why: 'awaiting-user',
    })
  })

  test('the pause wins over an exhausted budget (the answer comes first)', () => {
    const config = { ...DEFAULT_CONFIG, autoContinueMaxRounds: 2 }
    assert.equal(continueDecision({ activeTask: task, config, reason: 'completed', rounds: 9, askedUser: true }).why, 'awaiting-user')
  })

  test('the next turn without a question resumes normally', () => {
    const decision = continueDecision({ activeTask: task, config: DEFAULT_CONFIG, reason: 'completed', rounds: 4, askedUser: false })
    assert.equal(decision.queue, true)
    assert.equal(decision.why, 'round-5', 'rounds counts what is already burned')
  })
})

describe('continueBudget (interjections do not eat the round budget)', () => {
  const prev = (rounds, taskId = 'task-007') => ({ taskId, rounds })

  test('the first user-driven turn burns nothing and queues round 1', () => {
    const budget = continueBudget({ previous: undefined, taskId: 'task-007', wasAutonomous: false, maxRounds: 8 })
    assert.deepEqual(budget, { used: 0, exhausted: false, round: 1, maxRounds: 8 })
  })

  test('a directive-driven turn burns exactly one round', () => {
    assert.equal(continueBudget({ previous: prev(2), taskId: 'task-007', wasAutonomous: true, maxRounds: 8 }).round, 3)
  })

  test('a human interjection RESETS the budget instead of shrinking it', () => {
    // five autonomous rounds burned, then the user typed: the task is being
    // steered by a human, so "am I spinning?" starts over
    const budget = continueBudget({ previous: prev(5), taskId: 'task-007', wasAutonomous: false, maxRounds: 8 })
    assert.equal(budget.used, 0)
    assert.equal(budget.round, 1)
    assert.equal(budget.exhausted, false)
  })

  test('the budget is spent only after maxRounds autonomous rounds', () => {
    assert.equal(continueBudget({ previous: prev(7), taskId: 'task-007', wasAutonomous: true, maxRounds: 8 }).exhausted, false)
    assert.equal(continueBudget({ previous: prev(8), taskId: 'task-007', wasAutonomous: true, maxRounds: 8 }).exhausted, true)
  })

  test('a different task starts from zero', () => {
    const budget = continueBudget({ previous: prev(6, 'task-001'), taskId: 'task-002', wasAutonomous: true, maxRounds: 8 })
    assert.equal(budget.used, 0)
    assert.equal(budget.round, 1)
  })

  test('junk previous state degrades to a fresh budget', () => {
    for (const previous of [null, {}, { taskId: 'task-007' }, { taskId: 'task-007', rounds: 'x' }]) {
      const budget = continueBudget({ previous, taskId: 'task-007', wasAutonomous: true, maxRounds: 8 })
      assert.equal(budget.used, 0, `previous ${JSON.stringify(previous)}`)
    }
    assert.equal(continueBudget({ maxRounds: 0 }).maxRounds, 8, 'a non-positive cap falls back to 8')
  })
})
