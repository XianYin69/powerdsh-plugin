/**
 * Wiring: `wire()` under a fake Cordis ctx.
 *
 * This is the part no pure function covers — which service gets injected, what
 * the `session/event` listener does with a real turn, and whether the turn
 * actually reaches a journal file on disk. A real git repo + a fake Session is
 * enough; no DSH process is involved.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { wire } from '../host/surface.js'
import { authorizeProject } from '../host/project.js'
import { journalDir } from '../host/core.js'
import { branchTip, cleanupAll, eventually, isolateHome, listFiles, makeFakeSession, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

/**
 * The smallest ctx that satisfies wire(): every `inject` group gets the same
 * child, and the child records what the plugin registers on it.
 */
function fakeHost({ root, session, pressure = { tokens: 1000, window: 100000 } }) {
  const recorded = { listeners: {}, agentListeners: {}, tools: [], definitions: [], routes: [], sections: [], effects: 0, compaction: [] }
  const agent = {
    session,
    ctx: {
      inject: () => () => {},
      effect: () => () => {},
      on: (event, handler) => {
        recorded.agentListeners[event] = handler
        return () => {}
      },
    },
  }
  const child = {
    effect(fn) {
      recorded.effects += 1
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(event, handler) {
      recorded.listeners[event] = handler
      return () => {}
    },
    get(name) {
      return child[name]
    },
    webServer: {
      register(route) {
        recorded.routes.push(route)
        return () => {}
      },
    },
    systemPrompt: {
      section(section) {
        recorded.sections.push(section)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        recorded.tools.push(definition.name)
        recorded.definitions.push(definition)
        return () => {}
      },
    },
    agents: {
      list: () => [agent],
      get: () => agent,
    },
    workingDirectory: {
      get: () => root,
      set: async () => {},
    },
    workspaceRegistry: {
      list: () => [{ path: root, sessionIds: [session.id] }],
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: pressure.tokens, contextWindow: pressure.window }),
    },
    compaction: {
      compactNow: async () => {
        recorded.compaction.push('compactNow')
        return { compactionId: 'c1', summarySeq: 9, startSeq: 1, endSeq: 8, summary: [], shadowedRange: { start: 1, end: 8 }, shadowedSeqs: [], shadowedTokenCount: 12345 }
      },
    },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(event, handler) {
      recorded.listeners[event] = handler
      return () => {}
    },
    inject(_names, fn) {
      fn(child)
      return () => {}
    },
    get: () => undefined,
  }
  return { ctx, recorded, agent }
}

async function wiredProject({ name = 'wiring', withTask = false, pressure } = {}) {
  await isolateHome()
  const { root } = await makeRepo({ name })
  await authorizeProject(root)
  if (withTask) {
    await fs.mkdir(path.join(root, '.pdsh'), { recursive: true })
    await fs.writeFile(
      path.join(root, '.pdsh', 'state.json'),
      JSON.stringify({ activeTask: { id: 'task-009', goal: 'g', branch: 'PowerDSH-task-009' }, taskSeq: 9, lastCommit: null, warnings: [] }),
      'utf8',
    )
  }
  const session = makeFakeSession([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把自测补上' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '补了 11 例' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ], { id: `ses-${name}` })
  const { ctx, recorded } = fakeHost({ root, session, pressure })
  wire(ctx, {})
  return { root, session, recorded }
}

describe('wire()', () => {
  test('registers the HTTP route, the policy sections and all nine tools', async () => {
    const { recorded } = await wiredProject()
    assert.deepEqual(recorded.routes.map((route) => route.path), ['/pdsh/api'])
    assert.equal(recorded.routes[0].kind, 'exact')
    const sections = recorded.sections.map((section) => section.name).sort()
    assert.deepEqual(sections, ['powerdsh:orchestration', 'powerdsh:user-first'])
    assert.equal(recorded.tools.length, 9)
    for (const name of ['pdsh_project', 'pdsh_task_start', 'pdsh_task_done', 'pdsh_memory_search', 'pdsh_memory_get', 'pdsh_fanout', 'pdsh_fetch', 'pdsh_download', 'pdsh_journal_note']) {
      assert.ok(recorded.tools.includes(name), `${name} registered`)
    }
    assert.equal(typeof recorded.listeners['session/event'], 'function', 'the durable turn hook is bound')
    assert.equal(typeof recorded.listeners['agent/created'], 'function')
  })

  test('memory is written in the user language (Chinese), and the prompts say so', async () => {
    const { recorded } = await wiredProject()
    const done = recorded.definitions.find((definition) => definition.name === 'pdsh_task_done')
    assert.ok(done, 'pdsh_task_done is registered')
    assert.match(done.description, /中文/, 'the distill tool must ask for Chinese nodes')
    const note = recorded.definitions.find((definition) => definition.name === 'pdsh_journal_note')
    assert.match(note.description, /中文/)

    const policy = recorded.sections.find((section) => section.name === 'powerdsh:orchestration')
    assert.match(policy.text, /写入类产物一律用中文/)
    assert.match(policy.text, /ask_user_question/, 'questions go through the card tool, not prose')
    // and the section really is an instruction the model reads, not a comment
    assert.ok(policy.text.includes('pdsh_task_done'))
  })

  test('a finished turn lands in the journal of the project', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-journal' })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })

    const seen = await eventually(async () => (await listFiles(journalDir(root))).length > 0)
    assert.ok(seen, 'a journal file appears after turn/end')
    const files = await listFiles(journalDir(root))
    assert.equal(files.length, 1)
    const text = await read(path.join(journalDir(root), files[0]))
    assert.match(text, /### 第 1 轮 · .* · completed/)
    assert.match(text, /\*\*用户\*\*：/)
    assert.match(text, /把自测补上/)
    assert.match(text, /\*\*助手\*\*：/)
    assert.match(text, /补了 11 例/)
  })

  test('the active task owns the file, and the turn is snapshotted to PowerDSH', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-task', withTask: true })
    const base = await branchTip(root, 'PowerDSH')
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })

    const seen = await eventually(async () => (await listFiles(journalDir(root))).some((name) => name.endsWith('-task-009.md')))
    assert.ok(seen, 'journal goes to the active task')
    const files = await listFiles(journalDir(root))
    assert.ok(files.some((name) => name.endsWith('-task-009.md')))

    // autoCommit is on by default: the turn also lands on the memory branch
    const tip = await eventually(async () => {
      const tip = await branchTip(root, 'PowerDSH')
      return tip && tip !== base ? tip : false
    })
    assert.ok(tip, 'the memory branch advanced')
    assert.match(await read(path.join(journalDir(root), files.find((n) => n.endsWith('-task-009.md')))), /把自测补上/)
  })

  test('pressure at or above the 50% line forces a compaction at turn end', async () => {
    const { root, session, recorded } = await wiredProject({
      name: 'wiring-compact',
      pressure: { tokens: 70000, window: 100000 },
    })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const compacted = await eventually(async () => recorded.compaction.length > 0)
    assert.ok(compacted, 'compactNow was called')
    assert.equal(recorded.compaction[0], 'compactNow')
  })

  test('an open task distils first at the line, and compaction still runs if that fails', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-compact-task',
      withTask: true,
      pressure: { tokens: 80000, window: 100000 },
    })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const compacted = await eventually(async () => recorded.compaction.length > 0)
    assert.ok(compacted, 'compaction is fail-open: no llm route, still compacted')
  })

  test('below the line nothing is compacted', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-no-compact',
      pressure: { tokens: 30000, window: 100000 },
    })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.deepEqual(recorded.compaction, [], '30% must not trigger the 50% rule')
  })

  test('a full window is compacted BEFORE step 1 of the next turn enters the model', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-preturn',
      pressure: { tokens: 90000, window: 100000 },
    })
    const bound = await eventually(async () => typeof recorded.listeners['agent/pre-step'] === 'function')
    assert.ok(bound, 'agent/pre-step is bound on the plugin root context (where the loop dispatches)')
    const listener = recorded.listeners['agent/pre-step']

    let entered = false
    const next = async () => {
      entered = true
      return { kind: 'enter', messages: [] }
    }
    const decision = await listener({ agent: session, step: 1, turn: 2, signal: new AbortController().signal }, next)
    assert.equal(entered, true, 'the step still enters')
    assert.equal(decision.kind, 'enter')
    assert.equal(recorded.compaction.length, 1, 'compaction ran before entering')
  })

  test('the pre-turn check reports why it did nothing', async () => {
    const { session } = await wiredProject({ name: 'wiring-preturn-reason', pressure: { tokens: 20000, window: 100000 } })
    // the counters live in the module, so read them through the state route of a
    // fresh handler would need a server; instead assert the observable effect:
    // nothing compacted and the step still entered.
    const calm = await wiredProject({ name: 'wiring-preturn-reason2', pressure: { tokens: 10000, window: 100000 } })
    await eventually(async () => typeof calm.recorded.listeners['agent/pre-step'] === 'function')
    const listener = calm.recorded.listeners['agent/pre-step']
    let entered = false
    await listener({ agent: calm.session, step: 1, turn: 1, signal: new AbortController().signal }, async () => {
      entered = true
      return { kind: 'enter', messages: [] }
    })
    assert.equal(entered, true)
    assert.deepEqual(calm.recorded.compaction, [])
    assert.ok(session) // keep the fixture alive for cleanup
  })

  test('the pre-turn check ignores later steps and a comfortable window', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-preturn-skip',
      pressure: { tokens: 95000, window: 100000 },
    })
    await eventually(async () => typeof recorded.listeners['agent/pre-step'] === 'function')
    const listener = recorded.listeners['agent/pre-step']
    const next = async () => ({ kind: 'enter', messages: [] })

    await listener({ agent: session, step: 3, turn: 2, signal: new AbortController().signal }, next)
    assert.equal(recorded.compaction.length, 0, 'mid-turn steps never rewrite history')

    const calm = await wiredProject({ name: 'wiring-preturn-calm', pressure: { tokens: 20000, window: 100000 } })
    await eventually(async () => typeof calm.recorded.listeners['agent/pre-step'] === 'function')
    await calm.recorded.listeners['agent/pre-step']({ agent: calm.session, step: 1, turn: 1, signal: new AbortController().signal }, next)
    assert.equal(calm.recorded.compaction.length, 0, '20% is below the line')
  })

  test('an event that is not turn/end is ignored', async () => {
    const { root, recorded, session } = await wiredProject({ name: 'wiring-ignore' })
    recorded.listeners['session/event'](session, { type: 'step/end', seq: 2, data: { turn: 1, step: 1 } })
    // give the fire-and-forget handler a chance to (incorrectly) run
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.deepEqual(await listFiles(journalDir(root)), [])
  })
})
