/**
 * Auto-continue: the pure gate and the directive it queues.
 *
 * The live path (a `session/event` → timer → queue) stays impure; everything
 * that decides *whether* and *what* is a pure function, tested here.
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import {
  autoCloseDirective,
  continueBudget,
  continueDecision,
  continueQueueVerdict,
  continuationDirective,
  detectPromise,
  detectQuestion,
  interruptedRetryDirective,
  maxTokensContinueDirective,
  nextQuestionStreak,
  questionPenalty,
  proposalConsent,
  reflectionDirective,
  reflectOnTurn,
  reflectReasonLabel,
} from '../host/surface.js'
import { DEFAULT_CONFIG, continueQueuePath, readContinueQueue, writeContinueQueue } from '../host/core.js'
import { cleanupAll, isolateHome } from './helpers.mjs'

before(isolateHome)
after(cleanupAll)

const task = { id: 'task-007', goal: '接入支付回调', branch: 'PowerDSH-task-007' }
const root = 'C:/work/demo'

describe('continueDecision', () => {
  test('no open task still continues by default', () => {
    // "不用我一遍遍喊继续": without this the plugin only nudged inside tasks
    assert.equal(continueDecision({ activeTask: null, config: DEFAULT_CONFIG, rounds: 0 }).queue, true)
    assert.equal(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 1 }).queue, true)
    // 面板只留「自动续推」一个开关：没有任务不再单独拦，改由续推概率决定。
    const strict = { ...DEFAULT_CONFIG, autoContinueWithoutTask: false }
    assert.equal(continueDecision({ activeTask: null, config: strict, rounds: 0 }).queue, true)
  })

  test('续推概率不到阈值就不排轮次（这条治的是 1/8→2/8 空转）', () => {
    assert.deepEqual(
      continueDecision({
        activeTask: task,
        config: DEFAULT_CONFIG,
        reason: 'completed',
        rounds: 1,
        reflect: { unfulfilled: false, why: 'fulfilled', forceContinue: false, score: { p: 0.32, decision: false } },
      }),
      { queue: false, why: 'low-signal', score: 0.32 },
    )
  })

  test('概率过阈值就排轮次，哪怕启发式没判出没办完', () => {
    const decision = continueDecision({
      activeTask: task,
      config: DEFAULT_CONFIG,
      reason: 'completed',
      rounds: 1,
      reflect: { unfulfilled: true, why: 'score', forceContinue: false, score: { p: 0.61, decision: true } },
    })
    assert.equal(decision.queue, true)
    assert.equal(decision.round, 2)
  })

  test('反思强制续推不看概率（自检红/异常收尾这类已经走 forceContinue）', () => {
    const decision = continueDecision({
      activeTask: task,
      config: DEFAULT_CONFIG,
      reason: 'completed',
      rounds: 1,
      reflect: { unfulfilled: true, why: 'question', forceContinue: true, score: { p: 0.2, decision: false } },
    })
    assert.equal(decision.queue, true)
    assert.equal(decision.forced, true)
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
    for (const step of ['先 `pdsh_project`', '`pdsh_fanout`', '`pdsh_task_done {summary, nodes}`', '卡住就说明卡点']) {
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

  test('deferring the next step to the human counts even without a question mark', () => {
    assert.equal(detectQuestion('回一句「做」我按 1 开工；要 2 也告诉我。'), true)
    assert.equal(detectQuestion('要继续就说一声。'), true)
    assert.equal(detectQuestion('说声继续，我再往下做。'), true)
    for (const text of ['回一句收到就结束。', '先这样，我去做下一步。']) {
      assert.equal(detectQuestion(text), false, `input ${JSON.stringify(text)}`)
    }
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

describe('proposalConsent (every auto-continue waits for the user)', () => {
  test('on by default, and the finish route never asks again', () => {
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG }), true)
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG, kind: 'continue' }), true)
    // The user already picked the finish route by declining / turning it off.
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG, kind: 'close' }), false)
  })

  test('an abnormal turn end retries without waiting for consent', () => {
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG, reason: 'error' }), false)
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG, reason: 'interrupted' }), false)
    // Completed / human-cancelled turns still ask before continuing.
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG, reason: 'completed' }), true)
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG, reason: 'cancelled' }), true)
    assert.equal(proposalConsent({ config: DEFAULT_CONFIG, reason: 'aborted' }), true)
  })

  test('the per-project switch restores the old fire-and-forget behaviour', () => {
    const config = { ...DEFAULT_CONFIG, continueConsent: false }
    assert.equal(proposalConsent({ config }), false)
    // ...and an explicit true still asks
    assert.equal(proposalConsent({ config: { ...config, continueConsent: true } }), true)
  })

  test('the default config asks: the button is the opt-out, not the opt-in', () => {
    assert.equal(DEFAULT_CONFIG.continueConsent, true)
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

describe('reflectOnTurn (反思：没把用户的事办完就不许停)', () => {
  test('a closing question is "unfinished": it forces continuation past the awaiting-user gate', () => {
    const reflect = reflectOnTurn({ lastAssistant: '要我先跑一遍回归吗？', tools: ['run_command'], reason: 'completed', config: DEFAULT_CONFIG })
    assert.deepEqual(reflect, { unfulfilled: true, why: 'question', forceContinue: true, distill: true })

    // the same turn without reflection still pauses (the old rule is the fallback)
    assert.equal(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 2, askedUser: true }).why, 'awaiting-user')
    // 反思熔断只数「反思强制」的链：上一轮事已办完（completed）打破链条，轮次重置
    const forced = continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 2, reason: 'completed', askedUser: true, reflect })
    assert.equal(forced.queue, true)
    assert.equal(forced.forced, true)
    assert.equal(forced.round, 1, 'completed 打破链条，轮次重置')
    assert.equal(forced.rounds, 0)
    assert.equal(forced.maxRounds, 12)
    assert.equal(forced.reflect, 'question')
    // 事没办完（异常收尾 error）的链条接着数，熔断不重置
    const chained = continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 4, reason: 'error', reflect: { ...reflect, why: 'turn-error' } })
    assert.equal(chained.round, 5, 'error 链接着数')
    assert.equal(chained.maxRounds, 12)
    // 没办完但没异常（reason 未传）也接着数
    const plain = continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 3, reflect })
    assert.equal(plain.round, 4)
  })

  test('a decision card is the human call: still pause, but distil', () => {
    const reflect = reflectOnTurn({
      lastAssistant: '这两个方案你要哪个？',
      tools: ['ask_user_question'],
      reason: 'completed',
      config: DEFAULT_CONFIG,
    })
    assert.deepEqual(reflect, { unfulfilled: true, why: 'decision-card', forceContinue: false, distill: true })
    assert.equal(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 1, askedUser: true, reflect }).why, 'awaiting-user')
  })

  test('决策卡无限期等待：轮次闸门 / 熔断 / 自检 / 概率都压不住它', () => {
    const reflect = reflectOnTurn({ tools: ['ask_user_question'], reason: 'completed', config: DEFAULT_CONFIG })
    // 卡片文案不带问号、askedUser=false 也必须停（靠工具判定，不靠猜文案）。
    const base = { activeTask: task, config: DEFAULT_CONFIG, rounds: 99, askedUser: false, reflect, decisionCard: true }
    assert.deepEqual(continueDecision(base), { queue: false, why: 'awaiting-user', decisionCard: true })
    // reflectMaxRounds 熔断（12 轮）到线也不能把它收掉。
    assert.equal(continueDecision({ ...base, rounds: 12, reason: 'error' }).why, 'awaiting-user')
    // 概率说续推、或自检红，也不能抢在用户拍板前排轮次。
    assert.equal(continueDecision({ ...base, reflect: { ...reflect, score: { p: 0.9, decision: true }, forceContinue: true } }).why, 'awaiting-user')
    // 只有用户亲手关掉续推（close）才压在它上面。
    assert.equal(continueDecision({ ...base, continueMode: 'close' }).why, 'session-close')
    // 没弹决策卡的普通一轮仍旧照常续推（改动没误伤）。
    assert.equal(continueDecision({ activeTask: task, config: DEFAULT_CONFIG, rounds: 1, reason: 'completed', reflect: { score: { p: 0.8, decision: true } } }).queue, true)
  })

  test('an error turn counts as unfinished; a turn the human cancelled does not', () => {
    assert.equal(reflectOnTurn({ reason: 'error', config: DEFAULT_CONFIG }).forceContinue, true)
    assert.equal(reflectOnTurn({ reason: 'max-steps', config: DEFAULT_CONFIG }).why, 'turn-max-steps')
    for (const reason of ['cancelled', 'aborted']) {
      assert.equal(reflectOnTurn({ reason, config: DEFAULT_CONFIG }).unfulfilled, false, reason)
    }
    assert.equal(reflectOnTurn({ lastAssistant: '做完了，tag 已打。', reason: 'completed', config: DEFAULT_CONFIG }).unfulfilled, false)
  })

  test('both halves can be turned off independently', () => {
    assert.equal(reflectOnTurn({ lastAssistant: '要我继续吗？', config: { ...DEFAULT_CONFIG, reflectEnabled: false } }).unfulfilled, false)
    const quiet = reflectOnTurn({ lastAssistant: '要我继续吗？', config: { ...DEFAULT_CONFIG, reflectDistill: false } })
    assert.equal(quiet.forceContinue, true)
    assert.equal(quiet.distill, false)
    const soft = reflectOnTurn({ lastAssistant: '要我继续吗？', config: { ...DEFAULT_CONFIG, reflectForceContinue: false } })
    assert.equal(soft.forceContinue, false)
    assert.equal(soft.distill, true)
  })

  test('the forced path uses the wider fuse, then stops for the human', () => {
    const config = { ...DEFAULT_CONFIG, autoContinueMaxRounds: 2, reflectMaxRounds: 5 }
    const reflect = { unfulfilled: true, why: 'question', forceContinue: true, distill: true }
    // the normal gate is already spent...
    assert.deepEqual(continueDecision({ activeTask: task, config, rounds: 2, askedUser: true }), { queue: false, why: 'awaiting-user' })
    assert.equal(continueDecision({ activeTask: task, config, rounds: 2, askedUser: false }).why, 'round-budget')
    // ...reflection keeps going up to its own cap（事没办完 → 链条内接着数）
    assert.deepEqual(continueDecision({ activeTask: task, config, rounds: 4, reason: 'error', reflect }), {
      queue: true,
      why: 'round-5',
      rounds: 4,
      round: 5,
      maxRounds: 5,
      forced: true,
      reflect: 'question',
    })
    assert.deepEqual(continueDecision({ activeTask: task, config, rounds: 5, reason: 'error', reflect }), {
      queue: false,
      why: 'round-budget',
      maxRounds: 5,
    })
    // 事办完的那一轮（completed）打破链条，熔断重新从 0 起
    assert.equal(continueDecision({ activeTask: task, config, rounds: 5, reason: 'completed', reflect }).round, 1, 'completed 断链，熔断重置')
    // a project that switched auto-continue off still wins
    assert.equal(continueDecision({ activeTask: task, config: { ...config, autoContinue: false }, rounds: 0, reflect }).why, 'disabled')
  })

  test('the default is on, with the documented numbers', () => {
    assert.equal(DEFAULT_CONFIG.reflectEnabled, true)
    assert.equal(DEFAULT_CONFIG.reflectForceContinue, true)
    assert.equal(DEFAULT_CONFIG.reflectDistill, true)
    assert.equal(DEFAULT_CONFIG.reflectMaxRounds, 12)
  })
})

describe('detectPromise (给了建议却没动手)', () => {
  const offered = '三条里最该补的是发布纪律。\n\n如果只做三件：\n1. boot 信息 + tag\n2. 会话自检\n3. 拆 surface.js'

  test('a closing plan with no work done counts as a promise', () => {
    assert.equal(detectPromise(offered), true)
    assert.equal(detectPromise('下一步：A → B → C'), true)
    assert.equal(detectPromise('我建议先把闸门收敛成一个 policy()'), true)
  })

  test('statements and results are not promises', () => {
    for (const text of ['已完成：3 个提交、226 测试全绿。', '结论就是上面这些。', '', undefined, '这个函数返回一个数字。']) {
      assert.equal(detectPromise(text), false, 'input ' + JSON.stringify(text))
    }
    const buried = offered + '\n\n' + ('补充说明。\n'.repeat(8)).trim()
    assert.equal(detectPromise(buried), false, '待办被后面的正文挤出了结尾就不再算承诺')
  })

  test('work already done turns the same ending into a review, not a promise', () => {
    const base = { lastAssistant: offered, reason: 'completed', config: DEFAULT_CONFIG }
    assert.equal(reflectOnTurn(base).why, 'promise')
    assert.equal(reflectOnTurn({ ...base, mutated: true }).unfulfilled, false)
    assert.equal(reflectOnTurn({ ...base, tools: ['ops_edit_file'] }).unfulfilled, false)
    assert.equal(reflectOnTurn({ ...base, config: { ...DEFAULT_CONFIG, reflectPromise: false } }).unfulfilled, false)
  })

  test('a clean closing that declares no work is NOT unfulfilled (no empty continuation)', () => {
    // 事办完了、并且明说「无待办/无未完成事项」——这种收尾不该再被追问
    for (const text of ['无待办事项，结束。', '没有未完成事项，模型选型建议已交付完毕。', '任务已完成，tag 已打，结束。']) {
      const r0 = reflectOnTurn({ lastAssistant: text, reason: 'completed', config: DEFAULT_CONFIG })
      assert.equal(r0.unfulfilled, false, 'input ' + JSON.stringify(text))
      assert.equal(r0.why, 'no-work')
      // 连普通续推的「没有开任务但还有事没做完」也不该为它排
      const d = continueDecision({ activeTask: null, config: DEFAULT_CONFIG, reason: 'completed', rounds: 1, reflect: r0 })
      assert.equal(d.queue, true, 'no-work 不是 unfulfilled，走普通闸门')
    }
    // 异常收尾 + 「无未完成事项」仍算没办完（事没做完就 error，不能当没活）
    const errNoWork = reflectOnTurn({ lastAssistant: '没有未完成事项。', reason: 'error', config: DEFAULT_CONFIG })
    assert.equal(errNoWork.unfulfilled, true, 'error 不能靠文案脱身')
    assert.equal(errNoWork.why, 'turn-error')
  })

  test('任务做完了就自动收尾，不把任务永久挂着（用户报的「任务开了不收尾」）', () => {
    const done = '无待办事项，全部改完，测试通过，结束。'
    const decision = continueDecision({
      activeTask: task,
      config: DEFAULT_CONFIG,
      reason: 'completed',
      rounds: 1,
      lastAssistant: done,
    })
    assert.equal(decision.queue, true, '有任务 + 说做完了 => 走收尾，而不是停下')
    assert.equal(decision.kind, 'close')
    assert.equal(decision.why, 'auto-close')
    // 同一任务只问一次收尾：问过就不再重排，避免收尾指令空转成新循环
    const again = continueDecision({
      activeTask: task,
      config: DEFAULT_CONFIG,
      reason: 'completed',
      rounds: 1,
      lastAssistant: done,
      closeAskedForTask: true,
    })
    assert.deepEqual(again, { queue: false, why: 'no-work' })
    // 关掉开关退回旧行为（任务挂着等手动收尾）
    const off = continueDecision({
      activeTask: task,
      config: { ...DEFAULT_CONFIG, autoCloseTask: false },
      reason: 'completed',
      rounds: 1,
      lastAssistant: done,
    })
    assert.deepEqual(off, { queue: false, why: 'no-work' })
    // 没有活动任务就没有可收的，仍然不排
    const none = continueDecision({
      activeTask: null,
      config: DEFAULT_CONFIG,
      reason: 'completed',
      rounds: 1,
      lastAssistant: done,
    })
    assert.deepEqual(none, { queue: false, why: 'no-work' })
  })

  test('autoCloseDirective 指向 pdsh_task_done 且要求给节点', () => {
    const text = autoCloseDirective({ task })
    assert.match(text, /PowerDSH 自动收尾/)
    assert.match(text, /task-007/)
    assert.match(text, /pdsh_task_done/)
    assert.match(text, /nodes/)
    assert.match(text, /不要反问要不要蒸馏/)
  })

  test('the label is human, and the directive carries it', () => {
    assert.equal(reflectReasonLabel('question'), '抛疑问')
    assert.equal(reflectReasonLabel('promise'), '只给了建议/待办却没动手')
    assert.equal(reflectReasonLabel('turn-error'), '异常结束（error）')
    const text = reflectionDirective({ root, round: 1, maxRounds: 12, why: 'promise' })
    assert.match(text, /只给了建议\/待办却没动手/)
  })
})

describe('reflectionDirective (反思续推说什么)', () => {
  test('names the round, the reason and the task, and tells it to answer itself', () => {
    const text = reflectionDirective({ task, root, round: 2, maxRounds: 12, why: 'question' })
    assert.match(text, /\[PowerDSH 反思续推 2\/12\]/)
    assert.match(text, /「抛疑问」/)
    assert.match(text, /task-007/)
    assert.match(text, /接入支付回调/)
    assert.match(text, new RegExp(`项目根：${root}`))
    assert.match(text, /不要用提问换进度/)
    assert.match(text, /pdsh_issue/)
    assert.doesNotMatch(text, /\n\s*\n\s*\n/)
  })

  test('demands real work, not a polished empty conclusion', () => {
    const text = reflectionDirective({ root, round: 1, maxRounds: 12, why: 'promise' })
    assert.match(text, /逐条核对该做的事项/)
    assert.match(text, /一条都不能省/)
    assert.match(text, /可复核的实证/)
    assert.match(text, /金玉其外败絮其中/)
    assert.doesNotMatch(text, /不要复述过程/)
  })

  test('survives no task, no reason and unknown pressure', () => {
    const text = reflectionDirective({ root, round: 1, maxRounds: 12 })
    assert.match(text, /没有开任务/)
    assert.match(text, /「抛疑问」/, 'an unknown reason falls back to question')
    assert.doesNotMatch(text, /上下文压力/)
    const hot = reflectionDirective({ root, round: 3, maxRounds: 12, pressure: { ratio: 0.83 } })
    assert.match(hot, /上下文压力：83%/)
  })
})

describe('连续提问惩罚 (反复用提问换进度，成本递增)', () => {
  test('streak: 连续提问加一，动手/决策卡/非提问清零', () => {
    assert.equal(nextQuestionStreak({ previous: 0, question: true }), 1)
    assert.equal(nextQuestionStreak({ previous: 2, question: true }), 3)
    assert.equal(nextQuestionStreak({ previous: 3, question: true, worked: true }), 0)
    assert.equal(nextQuestionStreak({ previous: 3, question: true, decisionCard: true }), 0)
    assert.equal(nextQuestionStreak({ previous: 3, question: false }), 0)
  })

  test('penalty: 第 1 次免罚，之后预算与等级逐级递增并封顶', () => {
    assert.deepEqual(questionPenalty(1), { penalty: 0, level: 0 })
    assert.deepEqual(questionPenalty(2), { penalty: 1, level: 2 })
    assert.deepEqual(questionPenalty(3), { penalty: 2, level: 3 })
    assert.equal(questionPenalty(99).penalty, 6, '预算惩罚封顶 6')
    assert.equal(questionPenalty(99).level, 3, '强硬等级封顶 3')
  })

  test('reflectionDirective 随等级越来越强硬，最高级仍给不可逆决定留 pdsh_issue 卡', () => {
    const base = { root, round: 2, maxRounds: 12, why: 'question' }
    assert.doesNotMatch(reflectionDirective({ ...base, penalty: { level: 0 } }), /连续/)
    assert.match(reflectionDirective({ ...base, penalty: { level: 1 } }), /上一轮你把问题抛了回来/)
    assert.match(reflectionDirective({ ...base, penalty: { level: 2 } }), /连续两轮/)
    const hard = reflectionDirective({ ...base, penalty: { level: 3 } })
    assert.match(hard, /禁止以任何疑问句收尾/)
    assert.match(hard, /真正不可逆\/花钱\/删数据的决定，仍必须用 `pdsh_issue` 提卡/)
  })

  test('génuine decision goes to the card, factual doubt is verified by the agent', () => {
    const text = reflectionDirective({ root, round: 1, maxRounds: 12, why: 'question' })
    assert.match(text, /真正需要我拍板的（要不要做、选哪个方案、是否继续、花钱\/不可逆）——用 `pdsh_issue` 提一张输入框上方的可点选卡/)
    assert.match(text, /不要用文字问我，也不要自己替我做决定/)
  })
})

describe('continueQueueVerdict (关页面/重启之后还算不算数)', () => {
  const entry = (over) => ({ text: '继续', taskId: 'task-007', round: 1, at: 1000, issuedAt: 1000, kind: 'continue', ...over })

  test('fresh inside the TTL, stale past it', () => {
    assert.equal(continueQueueVerdict(entry(), 1000 + 60_000), 'fresh')
    assert.equal(continueQueueVerdict(entry(), 1000 + 120_000), 'stale')
    assert.equal(continueQueueVerdict(entry(), 1000 + 3_600_000), 'stale')
  })

  test('max age counts from the first queueing, not from the last nudge', () => {
    // 陈旧条目在 /state 里会被刷新 at（投递时钟），首次入队时间不动：不能因为
    // 这根时钟被拨过就一直留着它。
    const refreshed = entry({ at: 9_999_999, issuedAt: 1000 })
    assert.equal(continueQueueVerdict(refreshed, 9_999_999 + 60_000), 'fresh')
    assert.equal(continueQueueVerdict(refreshed, 1000 + 24 * 60 * 60 * 1000), 'expired')
  })

  test('falls back to at when issuedAt is missing (the in-memory shape)', () => {
    const legacy = { text: '继续', at: 5000 }
    assert.equal(continueQueueVerdict(legacy, 5100), 'fresh')
    assert.equal(continueQueueVerdict(legacy, 5000 + 24 * 60 * 60 * 1000), 'expired')
  })

  test('garbage is gone or expired, never fresh', () => {
    assert.equal(continueQueueVerdict(null), 'gone')
    assert.equal(continueQueueVerdict({}), 'expired')
    assert.equal(continueQueueVerdict({ at: 'nope' }), 'expired')
  })
})

describe('continue queue on disk (关页面/重启不丢)', () => {
  test('readContinueQueue returns what writeContinueQueue wrote', async () => {
    const written = await writeContinueQueue({
      s1: { text: '接着做', taskId: 'task-007', round: 2, at: 111, issuedAt: 111, kind: 'continue', needConsent: true },
    })
    assert.equal(written.s1.needConsent, true)
    const back = await readContinueQueue()
    assert.equal(back.s1.text, '接着做')
    assert.equal(back.s1.taskId, 'task-007')
    assert.equal(back.s1.needConsent, true)
  })

  test('caps the file at the newest 200 sessions', async () => {
    const many = {}
    for (let i = 0; i < 205; i += 1) many[`cap-${i}`] = { text: `t${i}`, taskId: '__session__', at: i, issuedAt: i }
    const capped = await writeContinueQueue(many)
    assert.equal(Object.keys(capped).length, 200)
    assert.equal(capped['cap-4'], undefined)
    assert.ok(capped['cap-204'])
    assert.equal(Object.keys(await readContinueQueue()).length, 200)
  })

  test('writes <DSH_HOME>/powerdsh/continue-queue.json', async () => {
    await writeContinueQueue({ s9: { text: 'x', at: 1, issuedAt: 1 } })
    assert.match(continueQueuePath(), /continue-queue\.json$/)
    const fs = await import('node:fs/promises')
    assert.ok(await fs.stat(continueQueuePath()))
  })

  test('a missing file is an empty queue, not a crash', async () => {
    const fs = await import('node:fs/promises')
    await fs.rm(continueQueuePath(), { force: true })
    assert.deepEqual(await readContinueQueue(), {})
  })
})

describe('maxTokensContinueDirective (max-tokens 截断补完指令)', () => {
  test('names the budget and tells it to continue from the break, not restate', () => {
    const text = maxTokensContinueDirective({ round: 1, maxAttempts: 3 })
    assert.match(text, /输出 token 上限/)
    assert.match(text, /第 1\/3 次补完/)
    assert.match(text, /从断开处接着写/)
    assert.match(text, /不要复述开头/)
    assert.match(text, /一条都不能省/)
  })

  test('infinite mode says the total-time cap instead of a count', () => {
    const text = maxTokensContinueDirective({ round: 2, maxAttempts: 0 })
    assert.match(text, /第 2 次补完，无限模式受总时长约束/)
    assert.doesNotMatch(text, /\/0 次/)
  })

  test('does not borrow the reflection wording', () => {
    const text = maxTokensContinueDirective({ round: 1, maxAttempts: 2 })
    assert.doesNotMatch(text, /反思续推/)
    assert.doesNotMatch(text, /不要复述过程/)
  })
})

describe('interruptedRetryDirective (进程退出中断后的自动重试)', () => {
  test('names the budget, warns tool results are unknown, and asks to verify first', () => {
    const text = interruptedRetryDirective({ round: 1, maxAttempts: 3 })
    assert.match(text, /第 1\/3 次重试/)
    assert.match(text, /进程在本轮完成前退出/)
    assert.match(text, /未完成的工具调用结果未知/)
    assert.match(text, /核对已经落盘的事实与改动/)
    assert.match(text, /不要把已做的事重做一遍/)
  })

  test('infinite mode says the total-time cap instead of a count', () => {
    const text = interruptedRetryDirective({ round: 4, maxAttempts: 0 })
    assert.match(text, /第 4 次重试，无限模式受总时长约束/)
    assert.doesNotMatch(text, /\/0 次/)
  })
})

