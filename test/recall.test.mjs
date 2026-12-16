/**
 * pdsh_recall：会话消息撤回的状态、序号解析与上下文过滤。
 * 全部离线（临时目录 + 注入 IO），不碰真实 session 日志。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import {
  DEFAULT_SNAPSHOT_LIMIT,
  RecallSnapshots,
  filterRecalled,
  loadRecall,
  mutateRecall,
  recallFile,
  setRecallIds,
} from '../host/recall.js'

let dir
before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-recall-'))
})
after(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const messages = [
  { id: 'm0', role: 'user', content: [{ type: 'text', text: '第一条' }] },
  { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '回复' }] },
  { id: 'm2', role: 'user', content: [{ type: 'text', text: '贴错了的日志\n第二行' }] },
]

test('recall.json 缺文件 / 坏文件都当空状态', async () => {
  assert.deepEqual(await loadRecall(path.join(dir, 'none')), {})
  const bad = path.join(dir, 'bad')
  await fs.mkdir(bad, { recursive: true })
  await fs.writeFile(recallFile(bad), 'not json', 'utf8')
  assert.deepEqual(await loadRecall(bad), {})
})

test('mutateRecall：撤回 / 恢复 / 清空，按 session 隔离', async () => {
  await mutateRecall(dir, 's1', { recall: ['m2'] })
  assert.deepEqual((await loadRecall(dir))['s1'].ids, ['m2'])
  await mutateRecall(dir, 's1', { recall: ['m0'], restore: ['m2'] })
  assert.deepEqual((await loadRecall(dir))['s1'].ids, ['m0'])
  await mutateRecall(dir, 's2', { recall: ['x'] })
  assert.equal((await loadRecall(dir))['s2'].ids.length, 1)
  await mutateRecall(dir, 's1', { clear: true })
  assert.equal((await loadRecall(dir))['s1'], undefined)
  assert.equal((await loadRecall(dir))['s2'].ids.length, 1)
})

test('setRecallIds 覆盖整份清单，空清单删掉该 session', async () => {
  await setRecallIds(dir, 's3', ['a', 'b', 'a'])
  assert.deepEqual((await loadRecall(dir))['s3'].ids, ['a', 'b'])
  await setRecallIds(dir, 's3', [])
  assert.equal((await loadRecall(dir))['s3'], undefined)
})

test('filterRecalled 只过滤命中的 id，保留顺序', () => {
  const { messages: kept, removed } = filterRecalled(messages, ['m2'])
  assert.equal(removed, 1)
  assert.deepEqual(kept.map((m) => m.id), ['m0', 'm1'])
  const all = filterRecalled(messages, ['m0', 'm1', 'm2'])
  assert.equal(all.removed, 3)
  assert.deepEqual(all.messages, [])
})

test('RecallSnapshots 记录消息、负数倒数解析序号、preview 去空白', () => {
  const snaps = new RecallSnapshots()
  snaps.record('s1', messages)
  assert.equal(snaps.list('s1').length, 3)
  assert.equal(snaps.list('s1')[2].preview, '贴错了的日志 第二行')
  assert.deepEqual(snaps.resolveIds('s1', [0, -1]), ['m0', 'm2'])
  assert.deepEqual(snaps.resolveIds('s1', [99]), [])
  snaps.clear('s1')
  assert.deepEqual(snaps.list('s1'), [])
})

test('Snapshots 按最近 limit 条截断，序号保留原始下标', () => {
  const snaps = new RecallSnapshots(2)
  snaps.record('s1', [
    { id: 'a', role: 'user', content: [] },
    { id: 'b', role: 'user', content: [] },
    { id: 'c', role: 'user', content: [] },
  ])
  assert.deepEqual(snaps.list('s1').map((r) => r.id), ['b', 'c'])
  assert.deepEqual(snaps.list('s1').map((r) => r.index), [1, 2])
  assert.equal(DEFAULT_SNAPSHOT_LIMIT, 200)
})
