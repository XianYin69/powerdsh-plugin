/**
 * 项目摘要（digest）：把成本 / 省调用 / 工单 / 记忆 / 时间线合成一页。
 *
 * 测的是断源隔离、内容覆盖与定时摘要到期判定，不依赖真实账本。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_WINDOW_DAYS,
  buildDigest,
  costSection,
  digestExists,
  digestPath,
  digestSummary,
  memorySection,
  projectSection,
  renderDigest,
  runScheduledDigest,
  saveDigest,
  shouldRunScheduledDigest,
  statsSection,
  ticketSection,
} from '../host/digest.js'
import { authorizeProject } from '../host/project.js'
import { createTicket, moveTicket } from '../host/tickets.js'
import { writeNode } from '../host/memory.js'
import { cleanupAll, isolateHome, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

const NOW = Date.parse('2026-12-24T12:00:00.000Z')

describe('数据源段落', () => {
  test('空项目也能算每段，不抛错', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    const cost = await costSection(root, { now: NOW })
    const stats = await statsSection(root, { now: NOW })
    const tickets = await ticketSection(root)
    const memory = await memorySection(root, { now: NOW })
    const project = await projectSection(root)
    assert.equal(cost.today.inTokens, 0)
    assert.equal(stats.modelCallsSaved, 0)
    assert.equal(tickets.total, 0)
    assert.equal(memory.nodes, 0)
    assert.equal(project.activeTask, null)
  })

  test('工单段按状态计数，只列未完成的明细', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    await createTicket(root, { text: '修回归', priority: 'P0' })
    const second = await createTicket(root, { text: '补文档' })
    await moveTicket(root, second.ticket.id, 'doing', { by: 'dev' })
    const section = await ticketSection(root)
    assert.equal(section.total, 2)
    assert.equal(section.byStatus.open, 1)
    assert.equal(section.byStatus.doing, 1)
    assert.equal(section.openCount, 2)
    assert.equal(section.active.length, 2)
  })

  test('记忆段统计现行/过时/矛盾，并带盲区', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    await writeNode(root, { id: 'n1', title: '一条经验', summary: '足够长的摘要内容', tags: ['scope'], created: '2026-12-24T00:00:00.000Z' })
    const section = await memorySection(root, { now: NOW })
    assert.equal(section.nodes, 1)
    assert.equal(section.active, 1)
    assert.equal(section.blindSpots.length, 1, '只有一个 tag 一条且无出处，算薄盲区')
    assert.deepEqual(section.recentTags, [{ tag: 'scope', count: 1 }])
  })
})

describe('整页摘要', () => {
  test('整合所有段并渲染出完整 Markdown', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    await createTicket(root, { text: '修摘要', priority: 'P1' })
    const digest = await buildDigest(root, {
      now: NOW,
      days: 3,
      timelineLimit: 5,
      sources: {
        cost: async () => ({ today: { inTokens: 100, outTokens: 50, cachedTokens: 20, savedYuan: 0.12, calls: 2 }, week: { inTokens: 700, outTokens: 350, savedTokens: 60, savedYuan: 0.8, codeSavedTokens: 10 }, cacheHitRate: 0.5, peak: true, label: '9:00-12:00' }),
        stats: async () => ({ modelCallsSaved: 7, mechanicalShare: 0.75, delivered: 3, queued: 4, deliveryRate: 0.75 }),
      },
    })
    assert.equal(digest.ok, true)
    assert.equal(digest.window.days, 3)
    assert.equal(digest.sources.length, 6)
    assert.equal(digest.tickets.total, 1)
    assert.ok(digest.markdown.includes('# 项目摘要'))
    assert.ok(digest.markdown.includes('缓存命中率：50.0%'))
    assert.ok(digest.markdown.includes('机械省调用 7 次'))
    assert.ok(digest.markdown.includes('修摘要'))
    assert.ok(digest.markdown.includes('过程时间线'))
    assert.deepEqual(digestSummary(digest).failedSources, [])
  })

  test('单个数据源炸了不影响其它段，错误写进缺口', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    const digest = await buildDigest(root, {
      now: NOW,
      sources: { cost: async () => { throw new Error('cost.json 损坏') } },
    })
    assert.equal(digest.ok, false)
    assert.equal(digest.cost.today.inTokens, 0)
    assert.equal(digest.tickets.total, 0)
    assert.ok(digest.markdown.includes('cost.json 损坏'))
    assert.deepEqual(digestSummary(digest).failedSources, ['cost'])
  })

  test('renderDigest 容忍空对象，不输出 NaN', async () => {
    const md = renderDigest({ generatedAt: '2026-12-24T00:00:00.000Z' })
    assert.ok(!md.includes('NaN'))
    assert.ok(md.includes('数据缺口') === false)
  })

  test('默认窗口 7 天，快照落在 .pdsh/digests/<日期>.md', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    assert.equal(DEFAULT_WINDOW_DAYS, 7)
    const digest = await buildDigest(root, { now: NOW })
    const file = await saveDigest(root, digest, { at: new Date(NOW) })
    assert.equal(file, digestPath(root, new Date(NOW)))
    assert.ok(file.endsWith('.pdsh/digests/2026-12-24.md'))
    assert.equal(await read(file), digest.markdown)
    assert.equal(await digestExists(root, new Date(NOW)), true)
  })
})

describe('定时摘要', () => {
  test('到期判定：首次跑、间隔内跳过、到点重跑', () => {
    const day = 86400000
    assert.equal(shouldRunScheduledDigest(0, NOW, day), true)
    assert.equal(shouldRunScheduledDigest(NOW - 3600000, NOW, day), false)
    assert.equal(shouldRunScheduledDigest(NOW - day, NOW, day), true)
    assert.equal(shouldRunScheduledDigest(NOW, NOW, 0), false)
  })

  test('到期才落盘并记状态，未到期不产生文件', async () => {
    await isolateHome()
    const { root } = await makeRepo()
    await authorizeProject(root)
    const first = await runScheduledDigest(root, { now: NOW, intervalMs: 86400000 })
    assert.equal(first.skipped, false)
    assert.ok(first.digest.ok)
    const content = await read(first.file)
    assert.ok(content.includes('# 项目摘要'))
    const stateFile = path.join(root, '.pdsh', 'digest-state.json')
    assert.equal(JSON.parse(await read(stateFile)).lastAt, NOW)

    const early = await runScheduledDigest(root, { now: NOW + 3600000, intervalMs: 86400000 })
    assert.equal(early.skipped, true)
    assert.equal(early.reason, 'within-interval')

    const later = await runScheduledDigest(root, { now: NOW + 86400000, intervalMs: 86400000 })
    assert.equal(later.skipped, false)
    assert.equal(later.digest.generatedAt, new Date(NOW + 86400000).toISOString())
  })
})
