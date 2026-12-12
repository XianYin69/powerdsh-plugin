/**
 * PowerDSH's own compaction backend: range selection, summarisation and the
 * four-event protocol. The session is faked here, so the *shape* of what we write
 * is asserted without touching a real conversation.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { checkpointNode, eventDelta, mechanicalCompactionSummary, performCompaction, pickCompactionRange, rangeText } from '../host/compaction.js'
import { distillTargetOf } from '../host/surface.js'
import { cleanupAll } from './helpers.mjs'

after(cleanupAll)

describe('checkpointNode（压缩后落一条记忆节点）', () => {
  const now = new Date('2026-12-12T05:00:00.000Z')
  const result = { summaryKind: 'mechanical', shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4200 }

  test('id is date-prefixed and tagged, so retrieval can find it', () => {
    const node = checkpointNode({ taskId: 'task-007', result, summary: '机械摘要：改了 a.js', now })
    assert.equal(node.id, '2026-12-12-压缩检查点-task-007')
    assert.equal(node.title, '压缩检查点 task-007')
    assert.deepEqual(node.tags, ['压缩检查点'])
    assert.match(node.summary, /折叠 3 条事件（约 4200 tokens）/)
    assert.match(node.body, /机械摘要：改了 a\.js/)
  })

  test('the same task on the same day maps to the same id (re-compaction overwrites)', () => {
    const first = checkpointNode({ taskId: 'task-007', result, summary: 'x', now })
    const second = checkpointNode({ taskId: 'task-007', result, summary: 'y', now: new Date('2026-12-12T09:30:00.000Z') })
    assert.equal(first.id, second.id, 'same day + same task = same node')
    const otherTask = checkpointNode({ taskId: 'task-008', result, now })
    const otherDay = checkpointNode({ taskId: 'task-007', result, now: new Date('2026-12-13T00:00:00.000Z') })
    assert.notEqual(first.id, otherTask.id)
    assert.notEqual(first.id, otherDay.id)
  })

  test('without a captured summary the node says so instead of pretending', () => {
    const node = checkpointNode({ taskId: 'ad-hoc', result: { summaryKind: 'llm' }, now })
    assert.match(node.summary, /0 条事件/)
    assert.match(node.body, /没有捕获到摘要文本/)
  })
})

const assistantWithTools = (n) => ({
  type: 'assistant/message',
  data: { message: { role: 'assistant', content: [...Array.from({ length: n }, (_, i) => ({ type: 'tool-call', id: `t${i}` })), { type: 'text', text: '干活' }] } },
})
const toolResult = { type: 'tool/result', data: {} }
const userSay = (text) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } })
const plainAssistant = { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } } }

describe('eventDelta (which events move the tool-pair balance)', () => {
  test('tool calls +n, results −1, everything else 0', () => {
    assert.equal(eventDelta(assistantWithTools(2)), 2)
    assert.equal(eventDelta(toolResult), -1)
    assert.equal(eventDelta(plainAssistant), 0)
    assert.equal(eventDelta(userSay('x')), 0)
    assert.equal(eventDelta(undefined), 0)
  })
})

describe('pickCompactionRange', () => {
  const seqs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]

  test('cuts only where the tool-pair balance returns to zero', () => {
    // a tool call at 5 stays open until 7: the fold must swallow both, and the
    // cut lands on the last balanced point before the retained tail
    const delta = new Map([[5, 1], [7, -1]])
    const range = pickCompactionRange({ seqs, delta, retainTail: 5, minNodes: 4 })
    assert.ok(range)
    assert.equal(range.end, 15, '20 nodes − 5 retained')
    assert.deepEqual(range.shadowedSeqs, seqs.slice(0, 15))
    // and when the open pair sits at the tail boundary, the cut moves earlier
    const tight = pickCompactionRange({ seqs, delta, retainTail: 12, minNodes: 4 })
    assert.equal(tight.end, 8, 'folds through the closed pair, then stops before the 12-event tail')
  })

  test('never eats into the retained tail', () => {
    const range = pickCompactionRange({ seqs, delta: new Map(), retainTail: 6, minNodes: 4 })
    assert.equal(range.end, 14, '20 nodes − 6 retained = fold the first 14')
  })

  test('refuses a range that is too small to be worth a model call', () => {
    assert.equal(pickCompactionRange({ seqs: [1, 2, 3], delta: new Map(), retainTail: 1, minNodes: 4 }), null)
    assert.equal(pickCompactionRange({ seqs: [], delta: new Map() }), null)
    assert.equal(pickCompactionRange({ seqs: undefined, delta: undefined }), null)
  })

  test('a long turn relaxes the retained tail instead of giving up', () => {
    // only one balanced cut, 2 events before the end: with retainTail 24 the old
    // rule returned null and the window overflowed anyway
    const seqs2 = Array.from({ length: 30 }, (_, i) => i + 1)
    const delta2 = new Map([[1, 1], [29, -1]])
    const range = pickCompactionRange({ seqs: seqs2, delta: delta2, retainTail: 24, minNodes: 4 })
    assert.ok(range, 'a relaxed tail still finds the balanced cut')
    assert.equal(range.end, 29)
    assert.equal(range.retained, 1)
  })

  test('an open tool pair at the cut boundary pushes the cut earlier', () => {
    const delta = new Map([[10, 1]])
    const range = pickCompactionRange({ seqs, delta, retainTail: 8, minNodes: 4 })
    assert.equal(range.end, 9, 'cannot fold 10 while its result is outside the range')
  })

  // Replayed from a real session log (the one whose /state showed compact.plan
  // {cut:null, fold:0} with selfReason "no-safe-range"): `protectedSeqs` had already
  // dropped the system head 4292, and what was left starts with the newest node. The old
  // rule hit the first balanced candidate, saw 4392 > 4320 and `return null`ed.
  const failingSurface = [4392, 4274, 4278, 4281, 4293, 4294, 4295, 4296, 4301, 4303, 4309, 4313, 4316, 4320, 4329, 4333, 4348, 4358, 4359, 4360, 4361, 4363, 4367, 4376, 4380, 4383, 4398, 4399, 4400, 4401, 4402, 4404, 4408, 4411, 4415, 4421, 4425, 4428]

  test('a newest node in front of the ascending run is skipped, not fatal', () => {
    const range = pickCompactionRange({ seqs: failingSurface, delta: new Map(), retainTail: 24, minNodes: 12 })
    assert.ok(range, 'a fold exists once the misordered prefix is skipped')
    assert.equal(range.start, 4274, 'the fold starts at the ascending run')
    assert.equal(range.end, 4320)
    assert.equal(range.shadowedSeqs.length, 13)
    assert.ok(!range.shadowedSeqs.includes(4392), 'the newest node in front stays visible')
    assert.equal(range.retained, 24)
  })

  test('a purely descending list still refuses (no ascending run worth folding)', () => {
    const descending = Array.from({ length: 30 }, (_, i) => 300 - i)
    assert.equal(pickCompactionRange({ seqs: descending, delta: new Map(), retainTail: 1, minNodes: 4 }), null)
  })
})

describe('rangeText', () => {
  test('keeps dialogue text and tool names, drops the rest', () => {
    const text = rangeText([userSay('把压缩做出来'), assistantWithTools(1), { type: 'tool/call', data: { name: 'Bash' } }, toolResult])
    assert.match(text, /用户：把压缩做出来/)
    assert.match(text, /助手：干活/)
    assert.match(text, /工具调用：Bash/)
    assert.doesNotMatch(text, /tool\/result/)
  })

  test('truncates absurd ranges', () => {
    const text = rangeText([userSay('x'.repeat(5000))], 100)
    assert.ok(text.length < 200)
    assert.match(text, /已截断/)
  })
})

describe('performCompaction (the four-event protocol)', () => {
  function fakeSession(events) {
    const log = []
    const list = events.map((event, index) => ({ ...event, seq: index + 1 }))
    return {
      log,
      seq: list.length,
      surface: { nodes: list.map((event) => event.seq) },
      snapshotEvents: () => list,
      append(type, data, opts) {
        // real sessions answer with the appended event, and its seq is what the
        // replace intent has to cite as provenance — so the log keeps the event
        const event = { type, data, opts, seq: list.length + log.length }
        log.push(event)
        return event
      },
    }
  }

  const manyEvents = () => [
    ...Array.from({ length: 20 }, (_, i) => userSay(`第 ${i} 轮`)),
    plainAssistant,
    userSay('最后一句'),
  ]

  test('writes start → summary → the replacing checkpoint → end, in that order', async () => {
    const session = fakeSession(manyEvents())
    const result = await performCompaction({
      session,
      summarize: async () => '这是摘要',
      provider: 'deepseek',
      model: 'v4',
      retainTail: 3,
      minNodes: 4,
      turn: 7,
    })
    assert.equal(result.ok, true)
    assert.equal(session.log[0].type, 'compaction/start')
    assert.equal(session.log[0].data.turn, 7)
    // The summary comes first on purpose: its shadowedSeqs must still be an
    // exact *current* surface span, which stops being true once the replace
    // lands. DSH's own backend commits in this order.
    assert.equal(session.log[1].type, 'compaction/summary')
    assert.equal(session.log[1].data.provider, 'deepseek')
    assert.ok(session.log[1].data.shadowedSeqs.length > 0)
    const replace = session.log[2]
    assert.equal(replace.type, 'user/message')
    assert.equal(replace.opts.surfaceOp.op, 'replace', 'the op must be wrapped in surfaceOp')
    assert.equal(replace.data.source.kind, 'compact-checkpoint')
    assert.match(replace.data.content[0].text, /这是摘要/)
    assert.equal(session.log[3].type, 'compaction/end')
    assert.equal(session.log[3].data.error, undefined)
    assert.equal(result.compactionId, session.log[0].data.compactionId, 'end carries the same id')
  })

  // Regression for the production failure: the append was refused with
  // "surface replace: sourceEventSeqs must include every shadowed surface node",
  // so the checkpoint silently never replaced anything.
  test('the replacing checkpoint cites every shadowed node plus the start and summary', async () => {
    const session = fakeSession(manyEvents())
    const result = await performCompaction({ session, summarize: async () => '摘要', provider: 'p', model: 'm', retainTail: 3, minNodes: 4 })
    assert.equal(result.ok, true)
    const start = session.log[0]
    const summary = session.log[1]
    const replace = session.log[2]
    const sources = replace.opts.sourceEventSeqs
    assert.ok(Array.isArray(sources) && sources.length > 0, 'sourceEventSeqs must be a non-empty array')
    assert.equal(new Set(sources).size, sources.length, 'no duplicates: the gate refuses them')
    for (const seq of session.log[1].data.shadowedSeqs) {
      assert.ok(sources.includes(seq), `shadowed node ${seq} must be cited`)
    }
    assert.ok(sources.includes(start.seq), 'the compaction/start event is cited too')
    assert.ok(sources.includes(summary.seq), 'the summary event is cited too')
    for (const seq of sources) assert.ok(seq < replace.seq, 'provenance must point at earlier events')
    assert.equal(result.shadowedSeqs.length, summary.data.shadowedSeqs.length)
  })

  test('a failing summariser closes the lock with the error and appends no summary', async () => {
    const session = fakeSession(manyEvents())
    const result = await performCompaction({
      session,
      summarize: async () => {
        throw new Error('model 503')
      },
      provider: 'p',
      model: 'm',
      retainTail: 3,
      minNodes: 4,
    })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'failed')
    assert.deepEqual(session.log.map((entry) => entry.type), ['compaction/start', 'compaction/end'])
    assert.match(session.log[1].data.error, /model 503/)
  })

  test('an empty summary is a failure, not an empty checkpoint', async () => {
    const session = fakeSession(manyEvents())
    const result = await performCompaction({ session, summarize: async () => '   ', provider: 'p', model: 'm', retainTail: 3, minNodes: 4 })
    assert.equal(result.ok, false)
    assert.deepEqual(session.log.map((entry) => entry.type), ['compaction/start', 'compaction/end'])
  })

  test('no safe range means no writes at all', async () => {
    const session = fakeSession([userSay('只有一句')])
    const result = await performCompaction({ session, summarize: async () => 'x', provider: 'p', model: 'm', retainTail: 20, minNodes: 12 })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'no-safe-range')
    assert.deepEqual(session.log, [], 'nothing may be appended when we cannot cut safely')
  })

  // DSH protects the first system/message: folding it makes the whole log
  // unloadable ("compaction cannot shadow the protected system head").
  test('never folds the protected system head, even when it sits at index 0', async () => {
    const session = fakeSession(manyEvents())
    const head = session.surface.nodes[0]
    const result = await performCompaction({
      session,
      summarize: async () => '摘要',
      provider: 'p',
      model: 'm',
      retainTail: 3,
      minNodes: 4,
      protectedSeqs: [head],
    })
    assert.equal(result.ok, true)
    const summary = session.log[1]
    assert.ok(!summary.data.shadowedSeqs.includes(head), 'the head is never shadowed')
    assert.ok(summary.data.shadowedRange.start !== head)
    assert.ok(summary.data.shadowedRange.start < summary.data.shadowedRange.end, 'the range ascends')
  })

  test('a range that would only fold the head is refused, not written', async () => {
    const session = fakeSession(manyEvents())
    const result = await performCompaction({
      session,
      summarize: async () => '摘要',
      provider: 'p',
      model: 'm',
      retainTail: 3,
      minNodes: 4,
      protectedSeqs: session.surface.nodes.map((seq) => seq),
    })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'no-safe-range')
    assert.deepEqual(session.log, [], 'nothing is appended when the head cannot be avoided')
  })

  // Regression for the live failure: `protectedSeqs` already drops the head, but a node
  // appended after it still sits in front of the ascending run — the picker must skip
  // both instead of declaring "no-safe-range".
  test('skips the head and the node in front of it, then folds the ascending run', async () => {
    const session = fakeSession(manyEvents())
    const nodes = session.surface.nodes
    const head = nodes[0]
    const newest = nodes[nodes.length - 1]
    session.surface.nodes = [head, newest, ...nodes.slice(1, -1)]
    const result = await performCompaction({
      session,
      summarize: async () => '摘要',
      provider: 'p',
      model: 'm',
      retainTail: 3,
      minNodes: 4,
      protectedSeqs: [head],
    })
    assert.equal(result.ok, true)
    const summary = session.log[1]
    assert.ok(!summary.data.shadowedSeqs.includes(head))
    assert.ok(!summary.data.shadowedSeqs.includes(newest))
    assert.ok(summary.data.shadowedRange.start < summary.data.shadowedRange.end)
  })

  test('missing session or summariser is reported, not thrown', async () => {
    assert.equal((await performCompaction({})).reason, 'no-session')
    assert.equal((await performCompaction({ session: fakeSession([]) })).reason, 'no-summarizer')
  })

  test('mechanicalFirst folds with the deterministic extract and calls no model', async () => {
    const session = fakeSession(manyEvents())
    let calls = 0
    const result = await performCompaction({
      session,
      summarize: async () => {
        calls += 1
        return '模型摘要'
      },
      fallback: ({ text }) => mechanicalCompactionSummary(text),
      mechanicalFirst: true,
      provider: 'deepseek',
      model: 'v4',
      retainTail: 3,
      minNodes: 4,
      turn: 1,
    })
    assert.equal(result.ok, true)
    assert.equal(calls, 0, 'the fold must not spend a model call')
    assert.equal(result.summaryKind, 'mechanical')
    const summary = session.log[1]
    assert.match(summary.data.summary[0].text, /机械摘要/)
    assert.equal(summary.data.provider, 'local', 'provenance must not claim the session route')
    assert.equal(summary.data.model, 'extractive')
  })

  test('a mechanical fold needs only the extract, never a summariser', async () => {
    const session = fakeSession(manyEvents())
    const ok = await performCompaction({
      session,
      fallback: ({ text }) => mechanicalCompactionSummary(text),
      mechanicalFirst: true,
      retainTail: 3,
      minNodes: 4,
    })
    assert.equal(ok.ok, true)
    // 机械摘要也缺时仍然明确报 no-summarizer，而不是静默不压
    const bare = await performCompaction({ session: fakeSession(manyEvents()), mechanicalFirst: true, retainTail: 3, minNodes: 4 })
    assert.equal(bare.reason, 'no-summarizer')
  })

  test('an empty mechanical extract fails loudly instead of writing an empty checkpoint', async () => {
    const session = fakeSession(manyEvents())
    const result = await performCompaction({
      session,
      fallback: () => '',
      mechanicalFirst: true,
      retainTail: 3,
      minNodes: 4,
    })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'failed')
    assert.deepEqual(session.log.map((entry) => entry.type), ['compaction/start', 'compaction/end'])
    assert.match(session.log[1].data.error, /mechanical summary was empty/)
  })
  test('outside a turn the log records turn: null, so the session stays loadable', async () => {
    const session = fakeSession(manyEvents())
    const result = await performCompaction({
      session,
      summarize: async () => '越线摘要',
      provider: 'p',
      model: 'm',
      retainTail: 3,
      minNodes: 4,
    })
    assert.equal(result.ok, true)
    // The turn/end hook compacts AFTER the turn closed: naming that turn makes
    // DSH's loader reject the whole session (compaction/start does not match
    // the open turn), which is exactly how a real session was lost.
    assert.equal(session.log[0].data.turn, null)
    assert.equal(session.log[3].data.turn, null)
  })
})

describe('mechanicalCompactionSummary (deterministic, no model)', () => {
  // 命令只在围栏块 / `$ ` 行里认，所以 fixture 里要真给一个围栏块
  const range = [
    '用户：把登录接口的失败路径补上测试。顺便看下超时。',
    '助手：改了 test/login.test.mjs，然后：',
    '```',
    '$ npm test',
    '```',
    '报错 TypeError: x is not a function。',
    '用户：决定先修超时，改用 AbortController。',
  ].join('\n')

  test('extracts the user asks and the action facts', () => {
    const summary = mechanicalCompactionSummary(range)
    assert.match(summary, /机械摘要/)
    assert.match(summary, /## 用户提过/)
    assert.match(summary, /把登录接口的失败路径补上测试。/)
    assert.match(summary, /文件 test\/login\.test\.mjs/)
    assert.match(summary, /命令 npm test/)
    assert.match(summary, /错误 .*TypeError/)
    assert.match(summary, /结论 .*改用 AbortController/)
  })

  test('keeps both ends of a long range', () => {
    const long = ['用户：开头那句', ...Array.from({ length: 200 }, (_, i) => `助手：中段 ${i} ${'x'.repeat(80)}`), '用户：结尾那句'].join('\n')
    const summary = mechanicalCompactionSummary(long, { maxChars: 4000 })
    assert.match(summary, /## 区间开头（原文）/)
    assert.match(summary, /## 区间结尾（原文）/)
    assert.match(summary, /开头那句/)
    assert.match(summary, /结尾那句/)
  })

  test('caps the result with the facts first', () => {
    const long = ['用户：开头那句', ...Array.from({ length: 200 }, (_, i) => `助手：中段 ${i} ${'x'.repeat(80)}`), '用户：结尾那句'].join('\n')
    const summary = mechanicalCompactionSummary(long, { maxChars: 500 })
    assert.ok(summary.length <= 520, `capped, got ${summary.length}`)
    const asked = summary.indexOf('## 用户提过')
    const tail = summary.indexOf('## 区间结尾（原文）')
    assert.ok(asked >= 0 && tail > asked, 'the facts and asks survive the cut first')
  })

  test('empty input returns empty, so the caller can treat it as a failure', () => {
    assert.equal(mechanicalCompactionSummary(''), '')
    assert.equal(mechanicalCompactionSummary(null), '')
  })
})

describe('distillTargetOf (who the pre-compaction distillation writes as)', () => {
  test('an active task distils under its own id', () => {
    const task = { id: 't-42', goal: '干点什么' }
    assert.equal(distillTargetOf(task), task)
  })

  test('an ad-hoc session still has a target, so compaction cannot bury it undigested', () => {
    assert.deepEqual(distillTargetOf(null), { id: 'ad-hoc', goal: '（没有开任务的会话）' })
    assert.equal(distillTargetOf(undefined).id, 'ad-hoc')
  })
})
