/**
 * Auto-continue: the pure gate and the directive it queues.
 *
 * The live path (a `session/event` → timer → queue) stays impure; everything
 * that decides *whether* and *what* is a pure function, tested here.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { continueDecision, continuationDirective } from '../host/surface.js'
import { DEFAULT_CONFIG } from '../host/core.js'
import { cleanupAll } from './helpers.mjs'

after(cleanupAll)

const task = { id: 'task-007', goal: '接入支付回调', branch: 'PowerDSH-task-007' }
const root = 'C:/work/demo'

describe('continueDecision', () => {
  test('needs an open task', () => {
    assert.deepEqual(continueDecision({ activeTask: null, config: DEFAULT_CONFIG, rounds: 1 }), {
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

  test('stops at the round budget', () => {
    const config = { ...DEFAULT_CONFIG, autoContinueMaxRounds: 3 }
    assert.deepEqual(continueDecision({ activeTask: task, config, rounds: 4 }), {
      queue: false,
      why: 'round-budget',
      maxRounds: 3,
    })
    const last = continueDecision({ activeTask: task, config, rounds: 3 })
    assert.equal(last.queue, true)
    assert.equal(last.why, 'round-3')
    // a first round is 1, never 0
    assert.equal(continueDecision({ activeTask: task, config, rounds: 0 }).rounds, 0)
    assert.equal(continueDecision({ activeTask: task, config, rounds: undefined }).rounds, 1)
  })

  test('the default is now on, with a sane budget', () => {
    // this is the decision the user asked for: safe-by-default on the page
    assert.equal(DEFAULT_CONFIG.autoContinue, true)
    const decision = continueDecision({ activeTask: task, config: DEFAULT_CONFIG, reason: 'completed', rounds: 2 })
    assert.deepEqual(decision, { queue: true, why: 'round-2', rounds: 2, maxRounds: DEFAULT_CONFIG.autoContinueMaxRounds })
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
