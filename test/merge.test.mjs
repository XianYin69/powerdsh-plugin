/**
 * 记忆合并与遗忘：跨天重复的节点会堆叠，这里把同一件事并成一个。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { describePlan, mergeKey, mergedBody, planMerges, planPrunes, runMerge } from '../host/merge.js'
import { loadIndex, readNode, writeNode } from '../host/memory.js'
import { authorizeProject } from '../host/project.js'
import { cleanupAll, isolateHome, makeRepo } from './helpers.mjs'

before(isolateHome)
after(cleanupAll)

describe('mergeKey', () => {
  test('the date prefix and punctuation do not split one topic into many nodes', () => {
    const keys = ['2026-12-10-1 注入预算太紧', '2026-12-11 注入 预算太紧', '注入预算太紧！'].map(mergeKey)
    assert.equal(new Set(keys).size, 1)
    assert.equal(mergeKey('2026-12-10 完全不同的话题').includes('注入'), false)
  })
})

describe('planMerges', () => {
  test('groups same-topic nodes and keeps the newest as the keeper', () => {
    const plan = planMerges([
      { id: 'a', title: '注入预算太紧', created: '2026-12-09T10:00:00.000Z' },
      { id: 'b', title: '2026-12-10 注入预算太紧', created: '2026-12-10T10:00:00.000Z' },
      { id: 'c', title: '命令超时', created: '2026-12-10T11:00:00.000Z' },
    ])
    assert.equal(plan.length, 1)
    assert.equal(plan[0].keeper.id, 'b')
    assert.deepEqual(plan[0].merged.map((node) => node.id), ['a'])
    assert.equal(plan[0].key, mergeKey('注入预算太紧'))
  })

  test('a single node per topic plans nothing', () => {
    assert.deepEqual(planMerges([{ id: 'a', title: '只有一条', created: '2026-12-10T10:00:00.000Z' }]), [])
  })
})

describe('planPrunes', () => {
  test('forgetting is off unless a day count is given', () => {
    assert.deepEqual(planPrunes([{ id: 'old', created: '2020-01-01T00:00:00.000Z' }], { pruneDays: 0 }), [])
    const pruned = planPrunes([{ id: 'old', created: '2020-01-01T00:00:00.000Z' }], { pruneDays: 30, now: Date.parse('2026-12-11T00:00:00.000Z') })
    assert.equal(pruned.length, 1)
  })
})

describe('runMerge', () => {
  test('dry run reports the plan and touches nothing', async () => {
    const { root } = await makeRepo({ name: 'merge-dry' })
    await authorizeProject(root)
    await writeNode(root, { title: '2026-12-09 注入预算太紧', summary: '旧', tags: ['预算'] }, 't1')
    await writeNode(root, { title: '2026-12-10 注入预算太紧', summary: '新', tags: ['预算'] }, 't2')
    const before = (await loadIndex(root)).length
    const plan = await runMerge(root)
    assert.equal(plan.applied, false)
    assert.equal(plan.groups.length, 1)
    assert.equal((await loadIndex(root)).length, before, '只报告，不删')
    assert.match(describePlan(plan), /1 组可合并/)
  })

  test('apply merges the bodies into the newest node and removes the rest', async () => {
    const { root } = await makeRepo({ name: 'merge-apply' })
    await authorizeProject(root)
    const older = await writeNode(root, { title: '2026-12-09 注入预算太紧', summary: '旧摘要', tags: ['预算'] }, 't1')
    const newer = await writeNode(root, { title: '2026-12-10 注入预算太紧', summary: '新摘要', tags: ['预算', '注入'] }, 't2')
    const before = (await loadIndex(root)).length
    const result = await runMerge(root, { apply: true })
    assert.equal(result.applied, true)
    assert.equal(result.mergedNodes, 1)
    assert.equal((await loadIndex(root)).length, before - 1)
    assert.equal(await readNode(root, older.id), null, '旧节点被并走')
    const keeper = await readNode(root, newer.id)
    assert.ok(keeper, '保留的是最新那条')
    assert.match(keeper.body, new RegExp('合并自 ' + older.id))
    assert.deepEqual([...keeper.tags].sort(), ['注入', '预算'].sort(), '两边的标签并成一组')
    assert.match(keeper.summary, /旧摘要/)
  })

  test('mergedBody keeps the keeper body first and labels every source', () => {
    const body = mergedBody('保留者正文', ['旧正文'], ['2026-12-09-x'])
    assert.match(body, /保留者正文/)
    assert.match(body, /合并自 2026-12-09-x/)
    assert.match(body, /旧正文/)
  })
})
