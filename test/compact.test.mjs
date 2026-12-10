/**
 * Forced compaction at the pressure line, and the distillation that must happen
 * before it. The backend compaction service is faked here; what it *would*
 * summarise is not this plugin's business, but when we ask it and what we save
 * first is.
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { shouldCompact } from '../host/surface.js'
import { appendJournal, distillJournalNow, distillTurnNow, loadIndex } from '../host/memory.js'
import { journalDir, MEMORY_BRANCH } from '../host/core.js'
import { authorizeProject } from '../host/project.js'
import { branchTip, cleanupAll, isolateHome, listFiles, makeRepo, read } from './helpers.mjs'

before(isolateHome) // authorizeProject writes a registry: keep it in a temp DSH_HOME
before(cleanupAll)
after(cleanupAll)

describe('shouldCompact (the 50% rule)', () => {
  test('fires at or above the line, not below it', () => {
    assert.equal(shouldCompact({ pressure: { ratio: 0.49 }, threshold: 0.5 }), false)
    assert.equal(shouldCompact({ pressure: { ratio: 0.5 }, threshold: 0.5 }), true)
    assert.equal(shouldCompact({ pressure: { ratio: 0.83 }, threshold: 0.5 }), true)
  })

  test('a threshold outside (0,1) turns the rule off, and undefined means the 0.5 default', () => {
    assert.equal(shouldCompact({ pressure: { ratio: 0.9 }, threshold: undefined }), true)
    for (const threshold of [0, 1, -0.2, 1.5, 'x']) {
      assert.equal(shouldCompact({ pressure: { ratio: 0.9 }, threshold }), false, `threshold ${threshold}`)
    }
  })

  test('unknown pressure never compacts', () => {
    for (const pressure of [undefined, null, {}, { ratio: 'x' }]) {
      assert.equal(shouldCompact({ pressure, threshold: 0.5 }), false, `pressure ${JSON.stringify(pressure)}`)
    }
  })

  test('a compaction that bought nothing does not repeat every turn', () => {
    // 0.60 -> compacted -> next turn 0.61: not worth another model call
    assert.equal(shouldCompact({ pressure: { ratio: 0.61 }, threshold: 0.5, lastRatio: 0.6 }), false)
    // it climbed meaningfully -> compact again
    assert.equal(shouldCompact({ pressure: { ratio: 0.72 }, threshold: 0.5, lastRatio: 0.6 }), true)
  })
})

describe('distillJournalNow (save the facts before the history is folded)', () => {
  async function withJournal(name) {
    const { root } = await makeRepo({ name })
    await authorizeProject(root) // commitPathsToBranch needs the PowerDSH branch
    await appendJournal(
      root,
      'task-001',
      '## 任务开始\n\n目标：验收\n\n### 第 1 轮 · 2026-12-07T00:00:00.000Z · completed\n\n**用户**：\n\n把这件事做完\n',
    )
    return root
  }

  test('writes nodes, rebuilds the index, commits — and keeps the journal', async () => {
    const root = await withJournal('compact-distill')
    const before = await branchTip(root, 'PowerDSH')
    const report = await distillJournalNow(root, { id: 'task-001', goal: '验收' }, async ({ journal }) => {
      assert.match(journal, /把这件事做完/, 'the journal is handed over as raw material')
      return [{ title: '压缩前蒸馏的节点', summary: '一句话结论', tags: ['压缩'] }]
    })
    assert.equal(report.ok, true)
    assert.equal(report.nodes.length, 1)
    assert.equal(report.commit.changed, true)
    assert.notEqual(await branchTip(root, MEMORY_BRANCH), before)

    const index = await loadIndex(root)
    assert.ok(index.some((entry) => entry.title === '压缩前蒸馏的节点'))
    // the journal is NOT deleted mid-task: only closing the task does that
    const journals = await listFiles(journalDir(root))
    assert.equal(journals.length, 1)
    assert.match(await read(`${journalDir(root)}/${journals[0]}`), /把这件事做完/)
  })

  test('no distiller, an empty journal, or an empty answer are all non-events', async () => {
    const root = await withJournal('compact-skip')
    assert.equal((await distillJournalNow(root, { id: 'task-001' }, undefined)).reason, 'no-task-or-distiller')
    assert.equal((await distillJournalNow(root, undefined, async () => [])).reason, 'no-task-or-distiller')
    assert.equal((await distillJournalNow(root, { id: 'task-999' }, async () => [])).reason, 'empty-journal')
    assert.equal((await distillJournalNow(root, { id: 'task-001' }, async () => [])).reason, 'no-nodes')
    // nothing was written by any of those
    assert.deepEqual(await loadIndex(root), [])
  })

  test('a throwing distiller is reported, not thrown', async () => {
    const root = await withJournal('compact-throw')
    const report = await distillJournalNow(root, { id: 'task-001' }, async () => {
      throw new Error('model unavailable')
    })
    assert.equal(report.ok, false)
    assert.match(report.warnings.join('\n'), /mid-task distill failed: model unavailable/)
    assert.deepEqual(await loadIndex(root), [])
  })

  test('mechanicalFirst distils the journal without a model call', async () => {
    const { root } = await makeRepo({ name: 'compact-mechanical' })
    await authorizeProject(root)
    await appendJournal(root, 'task-001', [
      '### 第 1 轮 · 2026-12-07T00:00:00.000Z · completed',
      '',
      '**用户**：',
      '',
      '把登录接口的失败路径补上测试',
      '',
      '**助手**：',
      '',
      '改了 test/login.test.mjs',
      '',
      '报错 TypeError: x is not a function。',
      '',
    ].join('\n'))
    let calls = 0
    const report = await distillJournalNow(root, { id: 'task-001', goal: '验收' }, async () => {
      calls += 1
      return [{ title: '模型节点', summary: 'x', tags: ['压缩'] }]
    }, { mechanicalFirst: true })
    assert.equal(report.ok, true)
    assert.equal(calls, 0, 'the journal carried facts, so no model call')
    assert.equal(report.mechanical, true)
    assert.equal(report.nodes.length, 1)
    const index = await loadIndex(root)
    assert.match(index[0].title, /中途蒸馏：第 1 轮/)
    assert.deepEqual(index[0].tags, ['中途蒸馏'])
  })

  test('mechanicalFirst still upgrades to the model when the journal has no facts', async () => {
    const root = await withJournal('compact-prose')
    let calls = 0
    const report = await distillJournalNow(root, { id: 'task-001' }, async () => {
      calls += 1
      return [{ title: '模型节点', summary: 'x', tags: ['压缩'] }]
    }, { mechanicalFirst: true })
    assert.equal(report.ok, true)
    assert.equal(calls, 1, 'prose-only journal goes to the model')
    assert.equal(report.mechanical, undefined)
    assert.equal(report.nodes.length, 1)
  })
})
describe('distillTurnNow (机械优先：有事实就不调模型)', () => {
  const rich = [
    '### 第 2 轮 · 2026-12-10T20:00:00.000Z · completed',
    '',
    '**用户**：',
    '',
    '把 A1 落地',
    '',
    '**助手**：',
    '',
    '改了 host/memory.js，跑 npm test，结论：没问题。',
    '',
    '工具：edit_file, bash',
  ].join('\n')

  test('一轮里捞够行动事实就写节点，模型函数一次都不调', async () => {
    const { root } = await makeRepo({ name: 'turn-mechanical' })
    await authorizeProject(root)
    let calls = 0
    const report = await distillTurnNow(
      root,
      { id: 'task-001', goal: '落地 A1' },
      async () => { calls += 1; return [{ title: '来自模型', summary: '不该被调用' }] },
      { markdown: rich, mechanicalFirst: true, mechanicalMinFacts: 2, fallbackTitle: '反思：落地 A1' },
    )
    assert.equal(calls, 0, 'the model must not be called')
    assert.equal(report.ok, true)
    assert.equal(report.mechanical, true)
    assert.equal(report.mechanicalSkippedModel, true)
    assert.equal(report.nodes.length, 1)
    const index = await loadIndex(root)
    assert.equal(index.length, 1)
    assert.equal(index[0].title, '反思：落地 A1')
  })

  test('捞不出事实的轮次仍然升级到模型', async () => {
    const { root } = await makeRepo({ name: 'turn-thin' })
    await authorizeProject(root)
    let calls = 0
    const markdown = ['### 第 1 轮 · X · question', '', '**用户**：', '', '这个方案行不行？', '', '**助手**：', '', '要不要我接着做？'].join('\n')
    const report = await distillTurnNow(
      root,
      { id: 'task-001', goal: '聊方案' },
      async () => { calls += 1; return [{ title: '模型节点', summary: '模型摘要' }] },
      { markdown, mechanicalFirst: true, mechanicalMinFacts: 2 },
    )
    assert.equal(calls, 1)
    assert.equal(report.ok, true)
    assert.equal(report.mechanical, undefined)
    assert.equal(report.nodes.length, 1)
  })
})

