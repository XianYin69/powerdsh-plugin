/**
 * 写入时查重：同一件事只该有一条记忆。
 *
 * 事后合并（consolidate）是补救；写入时就收敛才是习惯。这里测的是「第二次蒸馏
 * 不新建节点，而是改写已有的那条」——节点数不涨，正文把新证据接在后面。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { finishTask, loadIndex, readNodeBody, rewriteNode, upsertNode, writeNode } from '../host/memory.js'
import { authorizeProject } from '../host/project.js'
import { cleanupAll, isolateHome, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

async function emptyRepo(name) {
  await isolateHome()
  const { root } = await makeRepo({ name })
  await authorizeProject(root)
  return root
}

describe('upsertNode', () => {
  test('没有相似节点就新建', async () => {
    const root = await emptyRepo('dedupe-create')
    const result = await upsertNode(root, { title: '跑测试用 pwsh', summary: 'a', body: 'a\n' }, 'task-1')
    assert.equal(result.action, 'created')
    assert.equal((await loadIndex(root)).length, 1)
  })

  test('相似节点改写而不是新建：id 不变、正文接在后面、节点数不涨', async () => {
    const root = await emptyRepo('dedupe-rewrite')
    const first = await writeNode(root, { title: 'Windows 下跑测试要用 pwsh', summary: '第一版', body: '第一版的证据\n' }, 'task-1')
    const result = await upsertNode(
      root,
      { title: 'Windows 下跑测试要用 pwsh 脚本', summary: '第二版', body: '第二版的证据\n' },
      'task-2',
    )
    assert.equal(result.action, 'rewrote')
    assert.equal(result.id, first.id, 'id 不变（id 与标题 slug 绑着）')
    const nodes = await loadIndex(root)
    assert.equal(nodes.length, 1, '节点数没有涨')
    const entry = nodes[0]
    assert.equal(entry.rewrites, 1)
    assert.equal(entry.summary, '第二版', '摘要用最新理解')
    assert.equal(entry.lastTask, 'task-2')
    assert.ok(entry.updated)
    const body = await readNodeBody(root, entry)
    assert.match(body, /第二版的证据/, '新证据在前')
    assert.match(body, /早先的记录/, '旧正文保留在下面')
    assert.match(body, /第一版的证据/)
    const raw = await read(path.join(root, '.pdsh', 'nodes', `${entry.id}.md`))
    assert.match(raw, /rewrites: 1/)
  })

  test('阈值 0 = 关掉查重，永远新建', async () => {
    const root = await emptyRepo('dedupe-off')
    await writeNode(root, { title: '同一条经验 A', summary: 'a', body: 'a\n' }, 'task-1')
    const result = await upsertNode(root, { title: '同一条经验 B', summary: 'b', body: 'b\n' }, 'task-2', { threshold: 0 })
    assert.equal(result.action, 'created')
    assert.equal((await loadIndex(root)).length, 2)
  })

  test('被取代或有冲突的节点不作为改写目标', async () => {
    const root = await emptyRepo('dedupe-skip')
    const old = await writeNode(root, { title: 'Windows 下跑测试要用 pwsh', summary: 'a', body: 'a\n' }, 'task-1')
    const file = path.join(root, '.pdsh', 'nodes', `${old.id}.md`)
    const text = await read(file)
    await fs.writeFile(file, text.replace('created:', 'superseded: x\ncreated:'), 'utf8')
    const { buildIndex } = await import('../host/memory.js')
    await buildIndex(root, { force: true })
    const result = await upsertNode(root, { title: 'Windows 下跑测试要用 pwsh 脚本', summary: 'b', body: 'b\n' }, 'task-2')
    assert.equal(result.action, 'created', '被取代的节点不该被改写')
  })
})

describe('不复活被取代的节点', () => {
  test('同一天同标题不会再覆盖 superseded 的那条（覆盖等于复活）', async () => {
    const root = await emptyRepo('dedupe-resurrect')
    const first = await writeNode(root, { title: '同一条经验', summary: 'a', body: 'a\n' }, 'task-1')
    const file = path.join(root, '.pdsh', 'nodes', `${first.id}.md`)
    const text = await read(file)
    await fs.writeFile(file, text.replace('created:', 'superseded: x\ncreated:'), 'utf8')
    const { buildIndex } = await import('../host/memory.js')
    await buildIndex(root, { force: true })
    const again = await writeNode(root, { title: '同一条经验', summary: 'b', body: 'b\n' }, 'task-2')
    assert.notEqual(again.id, first.id, '换一个 id，不覆盖')
    const old = (await loadIndex(root)).find((entry) => entry.id === first.id)
    assert.equal(old.superseded, 'x', '旧节点仍然是被取代状态')
  })

  test("mode: 'replace' 不追加「早先的记录」", async () => {
    const root = await emptyRepo('dedupe-replace')
    await writeNode(root, { title: '每轮的反思', summary: 'v1', body: '第一版\n' }, 'task-1')
    const result = await upsertNode(root, { title: '每轮的反思', summary: 'v2', body: '第二版\n' }, 'task-2', { mode: 'replace' })
    assert.equal(result.action, 'rewrote')
    const body = await readNodeBody(root, result.entry)
    assert.match(body, /第二版/)
    assert.doesNotMatch(body, /第一版/, '反思是同一件事的最新结论，不累积旧正文')
    assert.doesNotMatch(body, /早先的记录/)
  })
})

describe('finishTask 走查重', () => {
  test('两次收尾写同一件事，节点数仍然是 1', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'dedupe-task' })
    await authorizeProject(root)
    const statePath = path.join(root, '.pdsh', 'state.json')
    const arm = async () =>
      fs.writeFile(
        statePath,
        JSON.stringify({ activeTask: { id: 'task-001', goal: 'g', branch: 'PowerDSH-task-001' }, taskSeq: 1, lastCommit: null, warnings: [] }),
        'utf8',
      )
    const node = { title: 'Windows 下跑测试要用 pwsh', summary: '走 pwsh', body: '走 pwsh\n', tags: ['windows'] }

    await arm()
    const first = await finishTask(root, { summary: '第一次', nodes: [node], merge: false, commitWorktree: false })
    assert.equal(first.rewritten.length, 0, '第一次是新建')
    await arm()
    const second = await finishTask(root, { summary: '第二次', nodes: [node], merge: false, commitWorktree: false })
    assert.equal(second.rewritten.length, 1, '第二次改写了已有的那条')
    assert.equal((await loadIndex(root)).length, 1, '节点数没有涨')
  })

  test('创作闸开启：纯复述旧结论被拒，任务不关；首次节点放行', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'dedupe-gate' })
    await authorizeProject(root)
    const statePath = path.join(root, '.pdsh', 'state.json')
    const arm = async () =>
      fs.writeFile(
        statePath,
        JSON.stringify({ activeTask: { id: 'task-001', goal: 'g', branch: 'PowerDSH-task-001' }, taskSeq: 1, lastCommit: null, warnings: [] }),
        'utf8',
      )
    const old = { title: 'Windows 下跑测试要用 pwsh', summary: '走 pwsh', body: '走 pwsh\n', tags: ['windows'] }

    await arm()
    await finishTask(root, { summary: '第一次', nodes: [old], merge: false, commitWorktree: false })

    // 同一件事再收尾：闸门挡住，任务还在，节点数没动
    await arm()
    const blocked = await finishTask(root, {
      summary: '复述', nodes: [old], merge: false, commitWorktree: false, requireDistinct: true,
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'no-distinct-node')
    assert.ok((await loadIndex(root)).length >= 1)
    assert.ok((await fs.readFile(statePath, 'utf8')).includes('task-001'), '任务没有被关闭')

    // 补一条首次结论：放行
    const fresh = { title: '新发现的独立规律', summary: '首次', body: '首次得出\n', tags: ['new'] }
    await arm()
    const passed = await finishTask(root, {
      summary: '带新结论', nodes: [old, fresh], merge: false, commitWorktree: false, requireDistinct: true,
    })
    assert.equal(passed.ok, true)
    assert.equal(passed.distinct, 1)
  })
})
