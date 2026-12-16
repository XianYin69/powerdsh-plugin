/**
 * 记忆使用反馈：检索命中记台账、取全文记正反馈、长期「命中却不取全文」列为 stale 候选。
 * 纯逻辑 + 临时目录，不碰真实记忆库。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { loadUsage, recordGet, recordHit, saveUsage, usageFeedback } from '../host/memory.js'

let root
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-usage-'))
})
after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

const index = (overrides = {}) => [
  { id: 'n1', title: 'a', superseded: '', stale: '', ...overrides },
  { id: 'n2', title: 'b', superseded: '', stale: '', ...overrides },
]

test('命中记台账，取全文记正反馈', async () => {
  await recordHit(root, ['n1', 'n2'])
  await recordHit(root, ['n1'])
  const usage = await loadUsage(root)
  assert.equal(usage.nodes.n1.hits, 2)
  assert.equal(usage.nodes.n2.hits, 1)
  await recordGet(root, 'n1')
  const after = await loadUsage(root)
  assert.equal(after.nodes.n1.gets, 1)
  assert.ok(after.nodes.n1.lastGetAt)
})

test('长期命中却不取全文 → stale 候选', async () => {
  const usage = await loadUsage(root)
  usage.nodes.n1 = { hits: 5, gets: 0, lastHitAt: new Date(Date.now() - 20 * 86400000).toISOString(), lastGetAt: null }
  usage.nodes.n2 = { hits: 2, gets: 0, lastHitAt: new Date(Date.now() - 20 * 86400000).toISOString(), lastGetAt: null }
  await saveUsage(root, usage)
  const candidates = usageFeedback(index(), usage, { staleDays: 14, minUnreadHits: 3, now: Date.now() })
  const ids = candidates.map((row) => row.id)
  assert.ok(ids.includes('n1'))
  assert.ok(!ids.includes('n2'), 'n2 只有 2 次命中，未达 minUnreadHits=3，不应列为候选')
})

test('近期命中不列候选；取全文后回落', async () => {
  const usage = {
    nodes: {
      n1: { hits: 6, gets: 0, lastHitAt: new Date(Date.now() - 60 * 1000).toISOString(), lastGetAt: null },
      n2: { hits: 6, gets: 6, lastHitAt: new Date(Date.now() - 20 * 86400000).toISOString(), lastGetAt: new Date(Date.now() - 19 * 86400000).toISOString() },
    },
  }
  const recent = usageFeedback(index(), usage, { staleDays: 14, minUnreadHits: 3, now: Date.now() })
  assert.deepEqual(recent.map((row) => row.id), [])
})

test('superseded / 已 stale 的节点不参与反馈', async () => {
  const usage = {
    nodes: {
      n1: { hits: 6, gets: 0, lastHitAt: new Date(Date.now() - 20 * 86400000).toISOString(), lastGetAt: null },
      n2: { hits: 6, gets: 0, lastHitAt: new Date(Date.now() - 20 * 86400000).toISOString(), lastGetAt: null },
    },
  }
  const mixed = [{ id: 'n1', title: 'a' }, { id: 'n2', title: 'b', superseded: '2026-01-01' }]
  const candidates = usageFeedback(mixed, usage, { staleDays: 14, minUnreadHits: 3, now: Date.now() })
  assert.deepEqual(candidates.map((row) => row.id), ['n1'])
})

test('台账上限：按最近命中裁剪', async () => {
  const usage = { version: 1, nodes: {} }
  const far = new Date(Date.now() - 100 * 86400000).toISOString()
  for (let i = 0; i < 3000; i += 1) usage.nodes[`id-${i}`] = { hits: 1, gets: 0, lastHitAt: far, lastGetAt: null }
  await recordHit(root, ['keep-1', 'keep-2'])
  const after = await loadUsage(root)
  assert.ok(Object.keys(after.nodes).length <= 2002, `台账应被裁剪到上限，实际 ${Object.keys(after.nodes).length}`)
  assert.equal(after.nodes['keep-1'].hits, 1)
})
