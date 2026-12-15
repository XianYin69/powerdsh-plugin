/** The whole loop: start a task in a worktree, finish it, land the distilled memory. */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { authorizeProject } from '../host/project.js'
import { MEMORY_BRANCH, git, journalDir, loadState, saveState, tasksDir } from '../host/core.js'
import { finishTask, loadIndex as loadIndexSafe, startTask } from '../host/memory.js'
import { branchTip, cleanupAll, isolateHome, listFiles, makeRepo, read, revOut, treeFiles } from './helpers.mjs'

before(isolateHome)
after(cleanupAll)

const worktreeOf = (root, taskId) =>
  path.join(path.dirname(root), '.pdsh-worktrees', `${path.basename(root)}-${taskId}`)

describe('startTask', () => {
  test('cuts an isolated worktree and journals the goal', async () => {
    const { root } = await makeRepo({ name: 'flow' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: '实现登录态检查', worktree: true })
    assert.equal(started.ok, true)
    assert.equal(started.task.id, 'task-001')
    assert.equal(started.task.branch, 'PowerDSH-task-001')
    assert.equal(started.task.worktree, worktreeOf(root, 'task-001'))
    assert.equal(started.task.baseCommit, await branchTip(root, MEMORY_BRANCH))

    // a real worktree, on its own branch, parked next to the project
    assert.ok(await fs.stat(path.join(started.task.worktree, '.git')))
    assert.equal(revOut(await git(started.task.worktree, 'rev-parse', '--abbrev-ref', 'HEAD')), 'PowerDSH-task-001')
    assert.equal(revOut(await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')), 'main', 'the user branch never moves')

    const state = await loadState(root)
    assert.equal(state.activeTask.id, 'task-001')
    assert.equal(state.taskSeq, 1)
    const journals = await listFiles(journalDir(root))
    assert.equal(journals.length, 1)
    assert.match(await read(path.join(journalDir(root), journals[0])), /实现登录态检查/)
  })

  test('refuses a second task while one is active, and refuses an unauthorized repo', async () => {
    const { root } = await makeRepo({ name: 'busy' })
    const unauthed = await startTask(root, { goal: 'x' })
    assert.equal(unauthed.ok, false)
    assert.match(unauthed.reason, /authorize the project first/)

    await authorizeProject(root)
    assert.equal((await startTask(root, { goal: 'first' })).ok, true)
    const second = await startTask(root, { goal: 'second' })
    assert.equal(second.ok, false)
    assert.match(second.reason, /already active/)
    assert.equal(second.task.id, 'task-001')
  })
})

describe('task worktree lifecycle', () => {
  test('a leftover task branch is attached, not recorded as a phantom worktree', async () => {
    const { root } = await makeRepo({ name: 'stale' })
    await authorizeProject(root)
    // a branch from an earlier task that was never closed: no worktree on disk
    assert.equal((await git(root, 'branch', 'PowerDSH-task-002', MEMORY_BRANCH)).ok, true)
    await saveState(root, { activeTask: null, taskSeq: 1, lastCommit: null, warnings: [] })

    const started = await startTask(root, { goal: '接管残留分支' })
    assert.equal(started.ok, true)
    assert.equal(started.task.id, 'task-002')
    assert.equal(started.reusedBranch, 'PowerDSH-task-002', 'the caller is told it reattached')
    assert.ok(await fs.stat(path.join(started.task.worktree, '.git')), 'the worktree really exists')
    assert.equal(
      revOut(await git(started.task.worktree, 'rev-parse', '--abbrev-ref', 'HEAD')),
      'PowerDSH-task-002',
      'attached to the existing branch, not a fresh one',
    )

    // and it closes like any other task
    const done = await finishTask(root, { summary: '接管后正常收尾' })
    assert.equal(done.ok, true)
    assert.equal(done.merge.ok, true)
  })

  test('a fresh task is not flagged as reused', async () => {
    const { root } = await makeRepo({ name: 'fresh' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: '全新任务' })
    assert.equal(started.ok, true)
    assert.equal(started.reusedBranch, undefined)
  })

  test('a vanished worktree is reported instead of "nothing to commit"', async () => {
    const { root } = await makeRepo({ name: 'gone' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: 'worktree 被删掉', worktree: true })
    await fs.rm(started.task.worktree, { recursive: true, force: true })

    const report = await finishTask(root, { summary: '收尾时 worktree 已不在' })
    assert.equal(report.ok, true, 'the task still closes')
    assert.equal(report.commits.code.ok, false, 'the failure is carried, not swallowed')
    assert.match(report.warnings.join('\n'), /worktree commit failed/)
  })
})

describe('finishTask', () => {
  test('distils nodes, deletes the journal, tags and merges the work', async () => {
    const { root } = await makeRepo({ name: 'done' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: '接入支付回调', worktree: true })
    const worktree = started.task.worktree

    // "development" happens inside the task worktree
    await fs.writeFile(path.join(worktree, 'callback.js'), 'export const ok = true\n', 'utf8')
    await fs.mkdir(path.join(worktree, 'src'), { recursive: true })
    await fs.writeFile(path.join(worktree, 'src', 'retry.js'), 'export const n = 3\n', 'utf8')

    const report = await finishTask(root, {
      summary: '回调幂等 + 重试三次',
      nodes: [
        { title: '回调幂等策略', summary: '按 event_id 去重', tags: ['pay', 'idempotent'], body: '细节正文' },
        { title: '重试上限', summary: '三次退避', tags: ['pay'] },
      ],
    })
    assert.equal(report.ok, true)
    assert.deepEqual(report.warnings, [])
    assert.equal(report.nodes.length, 2)
    assert.equal(report.merge.ok, true)
    assert.equal(report.merge.changed, true)
    assert.equal(report.tag, 'pdsh/task/task-001')
    assert.ok(report.commits.code.changed, 'the worktree was committed')
    assert.ok(report.commits.memory.changed)

    // journal consumed, task document written, project log appended
    assert.deepEqual(report.journalDeleted.length, 1)
    assert.deepEqual(await listFiles(journalDir(root)), [])
    const taskDoc = await read(path.join(tasksDir(root), 'task-001.md'))
    assert.match(taskDoc, /接入支付回调/)
    assert.match(taskDoc, /回调幂等策略/)
    const project = await read(path.join(root, '.pdsh', 'PROJECT.md'))
    assert.match(project, /### \d{4}-\d{2}-\d{2} · task-001 · 接入支付回调/)
    assert.match(project, /回调幂等 \+ 重试三次/)

    // the code really landed on the memory branch, and the tag points at it
    const tip = await branchTip(root, MEMORY_BRANCH)
    const files = await treeFiles(root, tip)
    for (const want of ['callback.js', 'src/retry.js', '.pdsh/nodes', '.pdsh/tasks/task-001.md']) {
      assert.ok(files.some((f) => f === want || f.startsWith(`${want}/`)), `${want} merged into ${MEMORY_BRANCH}`)
    }
    // annotated tag -> peel it to the commit it names
    assert.equal(revOut(await git(root, 'rev-parse', 'refs/tags/pdsh/task/task-001^{commit}')), tip)
    // ...while the user's checkout is untouched apart from the scaffolded README
    assert.equal(revOut(await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')), 'main')
    assert.equal((await git(root, 'ls-tree', '-r', '--name-only', 'HEAD')).stdout.includes('callback.js'), false)

    const state = await loadState(root)
    assert.equal(state.activeTask, null)
    assert.equal(state.taskSeq, 1)

    // a second finish has nothing to close
    const again = await finishTask(root, { summary: 'x' })
    assert.equal(again.ok, false)
    assert.match(again.reason, /no active task/)
  })

  test('requireDistinct refuses an empty close before writing anything', async () => {
    const { root } = await makeRepo({ name: 'empty-close' })
    await authorizeProject(root)
    await startTask(root, { goal: '什么都没做', worktree: false })
    const before = await loadState(root)
    const report = await finishTask(root, { summary: '空任务', requireDistinct: true })
    assert.equal(report.ok, false)
    assert.match(report.reason, /no-distinct-node/)
    const after = await loadState(root)
    assert.equal(after.activeTask.id, before.activeTask.id, 'task stays open so it can be closed with a real node')
  })

  test('without distilled nodes it still closes, with a fallback node and a warning', async () => {
    const { root } = await makeRepo({ name: 'fallback' })
    await authorizeProject(root)
    await startTask(root, { goal: '只写结论', worktree: false })
    const report = await finishTask(root, { summary: '结论一句话' })
    assert.equal(report.ok, true)
    assert.equal(report.nodes.length, 1)
    assert.match(report.warnings.join('\n'), /no nodes supplied/)
    const node = await read(path.join(root, '.pdsh', 'nodes', `${report.nodes[0]}.md`))
    assert.match(node, /只写结论/)
    assert.match(node, /结论一句话/)
    // no worktree -> no code commit, but memory still commits and merges
    assert.equal(report.commits.code, undefined)
    // no worktree -> no task branch -> nothing to merge, and no scary warning
    assert.equal(report.merge.ok, true)
    assert.equal(report.merge.note, 'no-task-branch')
    assert.doesNotMatch(report.warnings.join('\n'), /merge held/)
  })

  test('the distill hook runs only when no nodes were supplied', async () => {
    const { root } = await makeRepo({ name: 'distill-off' })
    await authorizeProject(root)
    await startTask(root, { goal: '带节点收尾', worktree: false })
    let called = 0
    const report = await finishTask(root, {
      summary: '自己给了节点',
      nodes: [{ title: '给定节点', summary: 's' }],
      distill: async () => {
        called += 1
        return [{ title: '不该出现', summary: 's' }]
      },
    })
    assert.equal(report.ok, true)
    assert.equal(called, 0, 'a supplied node list wins; no model call')
    assert.equal(report.nodes.length, 1)
    assert.equal(report.distilled, undefined)
  })

  test('distilled nodes are written as real nodes', async () => {
    const { root } = await makeRepo({ name: 'distill-on' })
    await authorizeProject(root)
    await startTask(root, { goal: '让模型蒸馏', worktree: false })
    const report = await finishTask(root, {
      summary: '蒸馏收尾',
      distill: async ({ task, summary, journal }) => {
        assert.equal(task.id, 'task-001')
        assert.equal(summary, '蒸馏收尾')
        assert.ok(typeof journal === 'string', 'the journal is handed over before deletion')
        return [{ title: '模型产出节点', summary: '一句话结论', tags: ['蒸馏'] }]
      },
    })
    assert.equal(report.ok, true)
    assert.equal(report.distilled, 1)
    assert.equal(report.nodes.length, 1)
    const ids = (await loadIndexSafe(root)).map((entry) => entry.id)
    assert.ok(ids.includes(report.nodes[0]))
  })

  test('a failing distill hook falls back to the auto node with a warning', async () => {
    const { root } = await makeRepo({ name: 'distill-fail' })
    await authorizeProject(root)
    await startTask(root, { goal: '蒸馏失败', worktree: false })
    const report = await finishTask(root, {
      summary: '还是收尾',
      distill: async () => {
        throw new Error('model said no')
      },
    })
    assert.equal(report.ok, true)
    assert.equal(report.nodes.length, 1, 'the fallback node keeps the task closed')
    assert.match(report.warnings.join('\n'), /distill failed: model said no/)
  })

  test('an empty distill result also falls back', async () => {
    const { root } = await makeRepo({ name: 'distill-empty' })
    await authorizeProject(root)
    await startTask(root, { goal: '蒸馏返回空', worktree: false })
    const report = await finishTask(root, { summary: '收尾', distill: async () => [] })
    assert.equal(report.nodes.length, 1)
    assert.match(report.warnings.join('\n'), /distill returned no nodes/)
  })

  test('task ids keep increasing across tasks', async () => {
    const { root } = await makeRepo({ name: 'seq' })
    await authorizeProject(root)
    await startTask(root, { goal: 'one', worktree: false })
    await finishTask(root, { summary: 'one', nodes: [{ title: '一', summary: 's' }] })
    const second = await startTask(root, { goal: 'two', worktree: false })
    assert.equal(second.task.id, 'task-002')
    assert.equal(second.task.branch, 'PowerDSH-task-002')
    const state = await loadState(root)
    assert.equal(state.taskSeq, 2)
  })
})
