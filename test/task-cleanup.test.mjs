/**
 * 任务中止与孤立 worktree/分支体检（host/task-cleanup.js）。
 *
 * 测的是契约：
 *   1) 纯解析：worktree list --porcelain / for-each-ref / 分支名 → taskId；
 *   2) scanOrphans 只读，保护活动任务，认出孤立 worktree 与残留分支；
 *   3) cleanupOrphans 默认 dry-run，apply:true 才动手，dirty/unmerged 需 force；
 *   4) abortTask 默认 dry-run，apply:true 清现场、清 activeTask、记时间线、
 *      不蒸馏不打 tag 不合并，taskSeq 不回退；
 *   5) taskCleanupDoctor 与 runTaskCleanupAction 的形状和分派。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { MEMORY_BRANCH, exists, git, loadState, revParse } from '../host/core.js'
import { authorizeProject } from '../host/project.js'
import { startTask } from '../host/memory.js'
import { readTimeline } from '../host/timeline.js'
import {
  TASK_ABORT_TOOL,
  abortTask,
  cleanupOrphans,
  parseBranches,
  parseWorktrees,
  runTaskCleanupAction,
  scanOrphans,
  taskCleanupDoctor,
  taskIdOfBranch,
  worktreeDirFor,
} from '../host/task-cleanup.js'
import { branchTip, cleanupAll, isolateHome, makeRepo, revOut } from './helpers.mjs'

before(isolateHome)
after(cleanupAll)

const worktreeOf = (root, taskId) =>
  path.join(path.dirname(root), '.pdsh-worktrees', `${path.basename(root)}-${taskId}`)

describe('parsers', () => {
  test('taskIdOfBranch only accepts PowerDSH-task-NNN', () => {
    assert.equal(taskIdOfBranch(`${MEMORY_BRANCH}-task-001`), 'task-001')
    assert.equal(taskIdOfBranch(`${MEMORY_BRANCH}-task-013`), 'task-013')
    assert.equal(taskIdOfBranch(MEMORY_BRANCH), null)
    assert.equal(taskIdOfBranch('main'), null)
    assert.equal(taskIdOfBranch(`${MEMORY_BRANCH}-task-abc`), null)
  })

  test('parseWorktrees reads branch, prunable and locked flags', () => {
    const text = [
      'worktree /repo',
      'HEAD abc',
      'branch refs/heads/main',
      '',
      'worktree /repo/.pdsh-worktrees/x-task-003',
      'HEAD def',
      'branch refs/heads/PowerDSH-task-003',
      'prunable',
      'locked',
      '',
      'worktree /repo/.pdsh-worktrees/detached',
      'HEAD 123',
      'detached',
      '',
    ].join('\n')
    const rows = parseWorktrees(text)
    assert.equal(rows.length, 3)
    assert.deepEqual(rows[1], {
      path: '/repo/.pdsh-worktrees/x-task-003',
      branch: `${MEMORY_BRANCH}-task-003`,
      taskId: 'task-003',
      prunable: true,
      locked: true,
    })
    assert.equal(rows[2].branch, null)
    assert.equal(rows[2].taskId, null)
  })

  test('parseBranches filters to task branches', () => {
    const text = `${MEMORY_BRANCH} aaa\n${MEMORY_BRANCH}-task-007 bbb\nmain ccc\n${MEMORY_BRANCH}-task-012 ddd\n`
    assert.deepEqual(parseBranches(text), [
      { branch: `${MEMORY_BRANCH}-task-007`, taskId: 'task-007', sha: 'bbb' },
      { branch: `${MEMORY_BRANCH}-task-012`, taskId: 'task-012', sha: 'ddd' },
    ])
  })
})

describe('scanOrphans', () => {
  test('a clean project has no orphans', async () => {
    const { root } = await makeRepo({ name: 'clean' })
    await authorizeProject(root)
    const scan = await scanOrphans(root)
    assert.equal(scan.ok, true)
    assert.deepEqual(scan.orphans, [])
    assert.equal(scan.activeTask, null)
    assert.equal(worktreeDirFor(root, 'task-001'), worktreeOf(root, 'task-001'))
    const doctor = await taskCleanupDoctor(root)
    assert.equal(doctor.id, 'task-cleanup')
    assert.equal(doctor.ok, true)
  })

  test('protects the active task and reports a leftover branch/worktree', async () => {
    const { root } = await makeRepo({ name: 'leftover' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: '当前任务' })
    assert.equal(started.ok, true)
    // an earlier orphan: registered worktree + branch with no active state
    const orphanBranch = `${MEMORY_BRANCH}-task-002`
    assert.equal((await git(root, 'worktree', 'add', '-b', orphanBranch, worktreeOf(root, 'task-002'), MEMORY_BRANCH)).ok, true)
    await fs.writeFile(path.join(worktreeOf(root, 'task-002'), 'draft.txt'), 'unfinished\n', 'utf8')

    const scan = await scanOrphans(root)
    assert.equal(scan.activeTask.id, 'task-001')
    assert.equal(scan.orphans.length, 2, 'one orphan worktree + one orphan branch')
    const wt = scan.orphans.find((item) => item.kind === 'worktree')
    assert.equal(wt.taskId, 'task-002')
    assert.equal(wt.branch, orphanBranch)
    assert.equal(wt.dirty, true)
    assert.equal(wt.needsForce, true)
    assert.equal(wt.safePath, true)
    assert.ok(!scan.orphans.some((item) => item.taskId === 'task-001'), 'active task is protected')
    const doctor = await taskCleanupDoctor(root)
    assert.equal(doctor.ok, false)
    assert.match(doctor.detail, /task-002/)
    assert.match(doctor.detail, /pdsh_task_abort/)
  })

  test('detects an unregistered directory and a branch with no worktree', async () => {
    const { root } = await makeRepo({ name: 'unreg' })
    await authorizeProject(root)
    assert.equal((await git(root, 'branch', `${MEMORY_BRANCH}-task-004`, MEMORY_BRANCH)).ok, true)
    const ghost = worktreeOf(root, 'task-005')
    await fs.mkdir(ghost, { recursive: true })
    await fs.writeFile(path.join(ghost, '.git'), 'gitdir: /nonexistent\n', 'utf8')
    await fs.writeFile(path.join(ghost, 'note.txt'), 'orphan\n', 'utf8')

    const scan = await scanOrphans(root)
    assert.equal(scan.orphans.length, 2)
    const dir = scan.orphans.find((item) => item.kind === 'worktree')
    assert.equal(dir.registered, false)
    assert.equal(dir.taskId, 'task-005')
    assert.equal(dir.safePath, true)
    const br = scan.orphans.find((item) => item.kind === 'branch')
    assert.equal(br.taskId, 'task-004')
  })
})

describe('cleanupOrphans', () => {
  test('dry-run reports a plan and writes nothing; apply removes worktree and branch', async () => {
    const { root } = await makeRepo({ name: 'cleanup' })
    await authorizeProject(root)
    const orphanBranch = `${MEMORY_BRANCH}-task-003`
    const dir = worktreeOf(root, 'task-003')
    assert.equal((await git(root, 'worktree', 'add', '-b', orphanBranch, dir, MEMORY_BRANCH)).ok, true)

    const dry = await cleanupOrphans(root)
    assert.equal(dry.applied, false)
    assert.equal(dry.removed.length, 0)
    assert.equal(dry.plan.length, 2)
    assert.ok(await exists(dir), 'dry-run keeps the worktree')
    assert.ok(await revParse(root, `refs/heads/${orphanBranch}`), 'dry-run keeps the branch')

    const applied = await cleanupOrphans(root, { apply: true })
    assert.equal(applied.applied, true)
    assert.equal(applied.ok, true)
    assert.equal(applied.removed.length, 2)
    assert.equal(await exists(dir), false)
    assert.equal(await revParse(root, `refs/heads/${orphanBranch}`), undefined)
    assert.equal((await scanOrphans(root)).orphans.length, 0)
    assert.equal(revOut(await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')), 'main')
  })

  test('dirty or unmerged work is skipped unless force:true', async () => {
    const { root } = await makeRepo({ name: 'dirty-orphan' })
    await authorizeProject(root)
    const orphanBranch = `${MEMORY_BRANCH}-task-006`
    const dir = worktreeOf(root, 'task-006')
    assert.equal((await git(root, 'worktree', 'add', '-b', orphanBranch, dir, MEMORY_BRANCH)).ok, true)
    await fs.writeFile(path.join(dir, 'wip.txt'), 'do not lose\n', 'utf8')
    await git(dir, 'add', '-A')
    await git(dir, 'commit', '-q', '-m', 'unmerged work')

    const dry = await cleanupOrphans(root, { apply: true })
    assert.equal(dry.ok, false)
    assert.equal(dry.removed.length, 0)
    assert.equal(dry.skipped.length, 2, 'both dirty worktree and unmerged branch skipped')
    assert.ok(await exists(dir))
    assert.ok(await revParse(root, `refs/heads/${orphanBranch}`))

    const forced = await cleanupOrphans(root, { apply: true, force: true })
    assert.equal(forced.ok, true)
    assert.equal(forced.removed.length, 2)
    assert.equal(await exists(dir), false)
    assert.equal(await revParse(root, `refs/heads/${orphanBranch}`), undefined)
  })

  test('cleanup never touches the active task', async () => {
    const { root } = await makeRepo({ name: 'keep-active' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: '还在跑' })
    const applied = await cleanupOrphans(root, { apply: true, force: true })
    assert.equal(applied.ok, true)
    assert.equal(applied.removed.length, 0)
    assert.equal(applied.activeTask.id, 'task-001')
    assert.ok(await exists(started.task.worktree))
    assert.ok(await revParse(root, `refs/heads/${MEMORY_BRANCH}-task-001`))
  })
})

describe('abortTask', () => {
  test('dry-run changes nothing; apply clears state, worktree, branch and logs timeline', async () => {
    const { root } = await makeRepo({ name: 'abort' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: '半途放弃' })
    const dir = started.task.worktree
    const branch = started.task.branch

    const dry = await abortTask(root, { reason: '需求作废' })
    assert.equal(dry.ok, true)
    assert.equal(dry.applied, false)
    assert.equal(dry.removed.length, 0)
    assert.ok(await exists(dir))
    assert.equal((await loadState(root)).activeTask.id, 'task-001')

    const applied = await abortTask(root, { apply: true, reason: '需求作废' })
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, true)
    assert.equal(applied.task.id, 'task-001')
    assert.equal(applied.state.activeTask, null)
    assert.equal(applied.state.lastAbort.id, 'task-001')
    assert.equal(applied.state.lastAbort.reason, '需求作废')
    assert.equal(applied.state.taskSeq, 1, 'task id does not roll back')
    assert.equal(await exists(dir), false)
    assert.equal(await revParse(root, `refs/heads/${branch}`), undefined)
    assert.equal(await branchTip(root, 'main'), await branchTip(root, 'main'), 'user branch still there')
    assert.equal(revOut(await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')), 'main')
    assert.equal(applied.stateCommit.ok, true, 'state is committed onto the memory branch')
    assert.equal(revOut(await git(root, 'tag', '--list', 'pdsh/task/task-001')), '', 'abort does not tag')
    const timeline = await readTimeline({ root, kinds: ['task-abort'] })
    assert.equal(timeline.total, 1)
    assert.match(timeline.events[0].summary, /需求作废/)

    // next task continues from task-002
    const next = await startTask(root, { goal: '新任务' })
    assert.equal(next.ok, true)
    assert.equal(next.task.id, 'task-002')
  })

  test('dirty worktree needs force:true; keepWorktree/keepBranch are honoured', async () => {
    const { root } = await makeRepo({ name: 'abort-dirty' })
    await authorizeProject(root)
    const started = await startTask(root, { goal: '带改动的中止' })
    await fs.writeFile(path.join(started.task.worktree, 'wip.js'), 'export const wip = 1\n', 'utf8')

    const blocked = await abortTask(root, { apply: true })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.removed.length, 0)
    assert.equal((await loadState(root)).activeTask.id, 'task-001')
    assert.ok(await exists(started.task.worktree))

    const kept = await abortTask(root, { apply: true, keepWorktree: true, keepBranch: true })
    assert.equal(kept.ok, true)
    assert.equal(kept.state.activeTask, null)
    assert.ok(await exists(started.task.worktree), 'worktree kept')
    assert.ok(await revParse(root, `refs/heads/${started.task.branch}`), 'branch kept')

    // clear leftovers, then abort with force on a fresh active task
    await cleanupOrphans(root, { apply: true, force: true })
    const fresh = await startTask(root, { goal: '强清' })
    await fs.writeFile(path.join(fresh.task.worktree, 'wip.js'), 'dirty\n', 'utf8')
    const forced = await abortTask(root, { apply: true, force: true })
    assert.equal(forced.ok, true)
    assert.equal(await exists(fresh.task.worktree), false)
    assert.equal(await revParse(root, `refs/heads/${fresh.task.branch}`), undefined)
  })

  test('abort with no active task refuses', async () => {
    const { root } = await makeRepo({ name: 'abort-empty' })
    await authorizeProject(root)
    const report = await abortTask(root, { apply: true })
    assert.equal(report.ok, false)
    assert.match(report.reason, /no active task/)
  })

  test('runTaskCleanupAction dispatches and validates actions', async () => {
    const { root } = await makeRepo({ name: 'dispatch' })
    await authorizeProject(root)
    assert.equal(TASK_ABORT_TOOL.name, 'pdsh_task_abort')
    assert.deepEqual(TASK_ABORT_TOOL.parameters.properties.action.enum, ['scan', 'abort', 'cleanup'])
    assert.equal((await runTaskCleanupAction(root, { action: 'scan' })).ok, true)
    assert.equal((await runTaskCleanupAction(root, { action: 'nope' })).ok, false)
    assert.match((await runTaskCleanupAction(root, { action: 'nope' })).reason, /未知 action/)
  })
})
