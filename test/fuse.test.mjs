import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { GLOBAL_SCOPE } from '../host/core.js'
import { distillMeeting, distillTicket, workbenchSection } from '../host/fuse.js'
import { loadIndex } from '../host/memory.js'
import { search } from '../host/memory.js'

async function home() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-fuse-'))
  return dir
}

test('会议收敛 → 记忆节点：决议与行动项都进正文，项目作用域', async () => {
  const project = await home()
  const meeting = {
    id: '2026-12-12-拆分',
    topic: '拆分重构',
    summary: '按模块拆',
    decisions: ['先拆 reader', '再拆 writer'],
    actions: [{ owner: 'dev', text: '写拆解方案' }],
    status: 'closed',
  }
  try {
    const result = await distillMeeting(project, meeting, 'project')
    assert.equal(result.ok, true)
    assert.equal(result.scope, 'project')
    const index = await loadIndex(project)
    assert.equal(index.length, 1)
    const hits = await search(project, '拆分重构', 5)
    assert.ok(hits.length >= 1, '新节点可被检索到')
    const node = await fs.readFile(path.join(project, '.pdsh', 'nodes', `${result.id}.md`), 'utf8')
    assert.match(node, /先拆 reader/)
    assert.match(node, /写拆解方案/)
    assert.match(node, /meeting:2026-12-12-拆分|会议/)
  } finally {
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('会议 → 全局记忆：写进 ~/.dsh/powerdsh，不碰项目', async () => {
  const project = await home()
  const previous = process.env.DSH_HOME
  const dshHome = await home()
  process.env.DSH_HOME = dshHome
  try {
    const result = await distillMeeting(project, { id: 'm1', topic: '通用约定', decisions: ['以后都用 pwsh'], actions: [] }, 'global')
    assert.equal(result.ok, true)
    assert.equal(result.scope, 'global')
    assert.equal((await loadIndex(project)).length, 0, '项目里没有节点')
    assert.equal((await loadIndex(GLOBAL_SCOPE)).length, 1, '全局里有节点')
    const file = await fs.readFile(path.join(dshHome, 'powerdsh', 'nodes', `${result.id}.md`), 'utf8')
    assert.match(file, /以后都用 pwsh/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(project, { recursive: true, force: true })
    await fs.rm(dshHome, { recursive: true, force: true })
  }
})

test('空会议不写垃圾节点', async () => {
  const project = await home()
  try {
    const result = await distillMeeting(project, { id: 'm2', topic: '空会', decisions: [], actions: [] })
    assert.equal(result.ok, false)
    assert.equal((await loadIndex(project)).length, 0)
  } finally {
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('工单 done → 记忆节点：带处理记录与出处', async () => {
  const project = await home()
  const ticket = {
    id: 'T-3',
    text: '把 reader 拆出来',
    status: 'done',
    owner: 'dev',
    priority: 'P1',
    notes: [
      { at: '2026-12-12T10:00:00Z', text: '开始' },
      { at: '2026-12-12T12:00:00Z', text: '拆完并通过测试' },
    ],
  }
  try {
    const result = await distillTicket(project, ticket, 'project')
    assert.equal(result.ok, true)
    const node = await fs.readFile(path.join(project, '.pdsh', 'nodes', `${result.id}.md`), 'utf8')
    assert.match(node, /拆完并通过测试/)
    assert.match(node, /T-3/)
    assert.match(node, /P1/)
  } finally {
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('工作台段：只报未完成的，空的时候返回空字符串', () => {
  assert.equal(workbenchSection({}), '')
  assert.equal(workbenchSection({ meetings: [{ status: 'closed', topic: '旧会' }], tickets: [{ status: 'done' }] }), '')

  const text = workbenchSection({
    meetings: [{ status: 'open', topic: '拆分重构' }],
    tickets: [{ status: 'open' }, { status: 'doing' }, { status: 'done' }],
    globalNodes: 7,
  })
  assert.match(text, /未收敛会议 1/)
  assert.match(text, /拆分重构/)
  assert.match(text, /未完成工单 2/)
  assert.match(text, /open 1 · doing 1/)
  assert.match(text, /全局记忆 7 条/)
  assert.doesNotMatch(text, /旧会/, '已结束的会不再占行')
})
