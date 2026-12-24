/**
 * task-013 接线验收：七项能力在真实 surface 下真的通电。
 *
 * 各模块自己的契约由 timeline / digest / regression / task-cleanup / budget /
 * links / runbook 的单测覆盖。这里只回答另一个问题：**接进 surface.js 之后
 * 还通不通**——工具注册得到、HTTP 动作真的返回、聪明人不用重启就能用。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'

import { createHandler, createTools } from '../host/surface.js'
import { authorizeProject } from '../host/project.js'
import { startTask } from '../host/memory.js'
import { readTimeline } from '../host/timeline.js'
import { readRegressionLedger, setSatisfactionCriteria } from '../host/regression.js'
import { readBudgetLedger, writeBudgetLedger } from '../host/budget.js'
import { cleanupAll, isolateHome, makeRepo } from './helpers.mjs'

const NEW_TOOLS = ['pdsh_timeline', 'pdsh_digest', 'pdsh_regression', 'pdsh_task_abort', 'pdsh_budget', 'pdsh_links', 'pdsh_runbook']

let handler
const ctx = { logger: { warn() {}, info() {} } }

before(async () => {
  await isolateHome()
  handler = createHandler(ctx, {})
})
after(cleanupAll)

/** Call one HTTP action the way the GUI does. */
async function api(action, { method = 'GET', body, query = {} } = {}) {
  const qs = new URLSearchParams({ action, ...query })
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = `/pdsh/api?${qs.toString()}`
  req.headers = { host: '127.0.0.1:5544' }
  const captured = { status: 0, text: '' }
  const res = {
    writeHead(status) { captured.status = status },
    end(text) { captured.text = text ?? '' },
  }
  await handler(req, res)
  captured.json = captured.text ? JSON.parse(captured.text) : undefined
  return captured
}

/** Run one tool the way the runtime does. */
async function tool(name, args) {
  const definition = createTools(ctx).find((item) => item.name === name)
  assert.ok(definition, `${name} 应该存在`)
  const text = await definition.execute(args, {})
  return typeof text === 'string' ? text : JSON.stringify(text)
}

async function seed(name) {
  const { root } = await makeRepo({ name })
  await authorizeProject(root)
  return root
}

describe('工具面：7 个新工具都定义得到，默认关的会说清默认关', () => {
  test('createTools 包含全部 7 个', () => {
    const names = createTools(ctx).map((item) => item.name)
    for (const name of NEW_TOOLS) assert.ok(names.includes(name), `${name} 应该在工具面里`)
  })

  test('默认关的能力在描述里明说默认关/默认全关', () => {
    const byName = Object.fromEntries(createTools(ctx).map((item) => [item.name, item]))
    assert.match(byName.pdsh_regression.description, /默认关/)
    assert.match(byName.pdsh_budget.description, /默认全关/)
    assert.match(byName.pdsh_runbook.description, /默认关/)
  })
})

describe('过程时间线', () => {
  test('tool append 之后 read 能按 kind 与任务过滤读回', async () => {
    const root = await seed('feat-timeline')
    const appended = JSON.parse(await tool('pdsh_timeline', { action: 'append', root, kind: 'decision', summary: '决定用 A 方案', task: 'task-007' }))
    assert.equal(appended.ok, true)
    assert.equal(appended.event.kind, 'decision')
    const read = JSON.parse(await tool('pdsh_timeline', { action: 'read', root, kind: 'decision' }))
    assert.equal(read.total, 1)
    assert.equal(read.events[0].task, 'task-007')
    const status = JSON.parse(await tool('pdsh_timeline', { action: 'status', root }))
    assert.equal(status.total, 1)
  })

  test('HTTP timeline.append / timeline.read 双向可用', async () => {
    const root = await seed('feat-timeline-http')
    const appended = await api('timeline.append', { method: 'POST', body: { root, kind: 'note', summary: '面板写的一条' } })
    assert.equal(appended.status, 200)
    assert.equal(appended.json.ok, true)
    const read = await api('timeline.read', { query: { root, kind: 'note' } })
    assert.equal(read.json.total, 1)
  })

  test('摘要会脱敏：密钥不进盘', async () => {
    const root = await seed('feat-timeline-redact')
    await tool('pdsh_timeline', { action: 'append', root, kind: 'note', summary: 'token=sk-abcdefghijklmnopqrstuvwxyz012345' })
    const file = path.join(root, '.pdsh', 'timeline.jsonl')
    const text = await fs.readFile(file, 'utf8')
    assert.ok(!text.includes('sk-abcdefghijklmnopqrstuvwxyz012345'), '密钥不该以明文落盘')
  })
})

describe('项目摘要', () => {
  test('build 回一页 markdown 与多段数据源', async () => {
    const root = await seed('feat-digest')
    await startTask(root, { goal: '摘要要看得到任务' })
    const built = JSON.parse(await tool('pdsh_digest', { action: 'build', root, days: 3 }))
    assert.equal(built.ok, true)
    assert.match(built.markdown, /项目/)
    assert.ok(built.sources.length >= 5, '至少五段数据源')
  })

  test('save 落盘并记状态，status 看得到 lastAt', async () => {
    const root = await seed('feat-digest-save')
    const saved = JSON.parse(await tool('pdsh_digest', { action: 'save', root }))
    assert.equal(saved.skipped, false)
    const file = path.resolve(root, saved.state.lastFile)
    assert.ok((await fs.readFile(file, 'utf8')).includes('#'))
    const status = JSON.parse(await tool('pdsh_digest', { action: 'status', root }))
    assert.ok(status.state.lastAt > 0)
  })
})

describe('自动回归闭环（人在回路旁）', () => {
  test('set 记下满意判据；round 真跑命令并把轮次落到台账', async () => {
    const root = await seed('feat-regression')
    const set = JSON.parse(await tool('pdsh_regression', { action: 'set', root, goal: '让判据变绿', command: 'true', maxRounds: 3, consecutiveGreen: 1 }))
    assert.equal(set.summary.criteria.command, 'true')
    const round = JSON.parse(await tool('pdsh_regression', { action: 'round', root }))
    assert.equal(round.ok, true)
    assert.ok(['verified', 'revising', 'checking'].includes(round.summary.status), round.summary.status)
    const ledger = await readRegressionLedger(root)
    assert.equal(ledger.round, 1)
  })

  test('判据一直红到阈值就 blocked，并留一张可点选的拍板卡', async () => {
    const root = await seed('feat-regression-blocked')
    await setSatisfactionCriteria(root, {
      goal: '永远绿不了',
      criteria: { command: 'false', maxRounds: 5, noProgressRounds: 2, consecutiveGreen: 2 },
      config: { regressionEnabled: true },
    })
    for (let i = 0; i < 3; i += 1) await tool('pdsh_regression', { action: 'round', root })
    const ledger = await readRegressionLedger(root)
    assert.equal(ledger.status, 'blocked')
    assert.ok(ledger.issue, '僵局要留一张决策卡')
    assert.ok(ledger.issue.options.length >= 2)
  })

  test('stop 让人随时叫停，不删历史轮次', async () => {
    const root = await seed('feat-regression-stop')
    await tool('pdsh_regression', { action: 'set', root, command: 'true' })
    await tool('pdsh_regression', { action: 'round', root })
    const stopped = JSON.parse(await tool('pdsh_regression', { action: 'stop', root, reason: '不想跑了' }))
    assert.equal(stopped.ok, true)
    assert.equal(stopped.ledger.status, 'stopped')
    assert.ok(Array.isArray(stopped.ledger.rounds) && stopped.ledger.rounds.length >= 1)
  })

  test('HTTP regression.set / round 与工具走同一份台账', async () => {
    const root = await seed('feat-regression-http')
    const set = await api('regression.set', { method: 'POST', body: { root, command: 'true', goal: '面板设的' } })
    assert.equal(set.status, 200)
    const round = await api('regression.round', { method: 'POST', body: { root } })
    assert.equal(round.status, 200)
    assert.equal(round.json.ok, true)
    const status = await api('regression.status', { query: { root } })
    assert.equal(status.json.summary.goal, '面板设的')
  })
})

describe('预算真闸门', () => {
  test('三条线全 0 时报告它关着，不拦任何东西', async () => {
    const root = await seed('feat-budget-off')
    const status = JSON.parse(await tool('pdsh_budget', { action: 'status', root }))
    assert.equal(status.enabled, false)
  })

  test('开了 token 线后 check 会 stop 并给决策卡载荷', async () => {
    const root = await seed('feat-budget-on')
    await fs.writeFile(path.join(root, '.pdsh', 'config.json'), JSON.stringify({ budgetMaxTokens: 1000 }), 'utf8')
    const checked = JSON.parse(await tool('pdsh_budget', { action: 'check', root, tokens: 5000 }))
    assert.equal(checked.check.stop, true)
    assert.deepEqual(checked.check.reasons, ['tokens'])
    assert.match(checked.card.question, /预算到线/)
    assert.ok(checked.card.options.length >= 2)
  })

  test('台账坏掉收敛成空账，不让闸门把东西弄挂', async () => {
    await writeBudgetLedger({ version: 1, rounds: 'nope', stops: 'x' })
    const ledger = await readBudgetLedger()
    assert.ok(Number.isFinite(ledger.stops))
    assert.deepEqual(ledger.rounds, [])
  })
})

describe('记忆双向链接', () => {
  test('graph 认出 [[id]]，backlinks 能反查来源', async () => {
    const root = await seed('feat-links')
    const base = await api('memory.save', { method: 'POST', body: { root, title: '基线结论', summary: '一句话', body: '正文没有链接' } })
    assert.equal(base.status, 200)
    const baseId = base.json.node.id
    await api('memory.save', { method: 'POST', body: { root, title: '依赖基线', summary: '引用它', body: `参见 [[${baseId}]] 这条` } })
    const graph = JSON.parse(await tool('pdsh_links', { action: 'digest', root }))
    assert.ok(graph.digest.edgeCount >= 1, '应该至少有一条边')
    const back = JSON.parse(await tool('pdsh_links', { action: 'backlinks', root, id: baseId }))
    assert.equal(back.count, 1, '基线结论应该有一条反向链接')
    assert.equal(back.sources[0].title, '依赖基线')
  })
})

describe('失败 → runbook', () => {
  test('同一失败到阈值才沉淀，find 能取回且认得出指纹', async () => {
    const root = await seed('feat-runbook')
    // 用默认阈值（2）：第一次 capture 只计数，不建手册；第二次才沉淀成草稿。
    const text = 'Error: listen EADDRINUSE 127.0.0.1:9222'
    const first = JSON.parse(await tool('pdsh_runbook', { action: 'capture', root, text, summary: '端口被占' }))
    assert.equal(first.graded, false, '第一次不该建手册')
    assert.equal(first.hits, 1)
    const early = JSON.parse(await tool('pdsh_runbook', { action: 'find', root, text }))
    assert.equal(early.runbook, null, '没到阈值不返回手册')
    const second = JSON.parse(await tool('pdsh_runbook', { action: 'capture', root, text, summary: '端口被占' }))
    assert.equal(second.graded, true, '第二次到阈值应该沉淀')
    assert.equal(second.hits, 2)
    const found = JSON.parse(await tool('pdsh_runbook', { action: 'find', root, text }))
    assert.ok(found.runbook, '到阈值后同类失败应能取回')
    assert.match(found.runbook.summary, /EADDRINUSE/)
    const listed = JSON.parse(await tool('pdsh_runbook', { action: 'list', root }))
    assert.equal(listed.books.length, 1)
  })
})

describe('任务生命周期出口', () => {
  test('task.scan 保护活动任务；abort 清现场、清状态、不打 tag', async () => {
    const root = await seed('feat-abort')
    const started = await startTask(root, { goal: '半途放弃' })
    const scan = JSON.parse(await tool('pdsh_task_abort', { action: 'scan', root }))
    assert.equal(scan.activeTask.id, started.task.id)
    assert.equal(scan.orphans.length, 0, '活动任务不算孤立')
    const aborted = JSON.parse(await tool('pdsh_task_abort', { action: 'abort', root, apply: true, reason: '需求作废' }))
    assert.equal(aborted.ok, true)
    assert.equal(aborted.state.activeTask, null)
  })
})
