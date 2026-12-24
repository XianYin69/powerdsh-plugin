/**
 * 任务中止与孤立 worktree / 分支体检（pdsh_task_abort）。
 *
 * pdsh_task_start 会切出 `PowerDSH-task-NNN` 分支与
 * `<父目录>/.pdsh-worktrees/<仓库名>-task-NNN` worktree；pdsh_task_done 负责
 * 合并收尾，但任务被放弃、宿主崩溃或手工清理后，worktree 与分支会永久残留。
 * 本模块补上这条生命周期的出口：
 *
 *   - scanOrphans：只读体检，列出孤立 worktree / 分支，保护当前活动任务；
 *   - cleanupOrphans：按清单清理，默认 dry-run，apply:true 才动手；
 *   - abortTask：中止当前活动任务（ dry-run / apply 两档），不蒸馏、不打 tag、
 *     不合并，只清现场、清活动状态、记一条 task-abort 时间线；
 *   - taskCleanupDoctor：给 pdsh_doctor 用的一项检查形状。
 *
 * 安全约定：
 *   1) 默认 dry-run；apply 只删匹配 `PowerDSH-task-NNN` 的任务分支和落在
 *      `.pdsh-worktrees/` 下的任务 worktree，绝不碰用户当前分支与其它分支。
 *   2) 有未提交改动（dirty）或未并入 PowerDSH（unmerged）的残留默认跳过，
 *      必须 force:true 才真的丢弃，避免把用户还没验收的代码悄悄删掉。
 *   3) 清理只走本地 git，不推远端、不改用户 HEAD / 索引；状态提交走
 *      commitPathsToBranch 落到记忆分支。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  MEMORY_BRANCH,
  commitPathsToBranch,
  exists,
  git,
  loadState,
  nowIso,
  revParse,
  saveState,
} from './core.js'
import { appendEvent } from './timeline.js'

const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 任务分支名：`PowerDSH-task-001`（与 host/memory.js 的 startTask 一致）。 */
export const TASK_BRANCH_RE = new RegExp(`^${escapeRe(MEMORY_BRANCH)}-task-(\\d{3,})$`)
export const TASK_BRANCH_GLOB = `refs/heads/${MEMORY_BRANCH}-task-*`

export function taskIdOfBranch(branch) {
  const match = TASK_BRANCH_RE.exec(String(branch ?? '').trim())
  return match ? `task-${match[1]}` : null
}

/** startTask 停放 worktree 的目录与命名规则。 */
export function parkingDir(root) {
  return path.join(path.dirname(path.resolve(root)), '.pdsh-worktrees')
}

export function worktreeDirFor(root, taskId) {
  return path.join(parkingDir(root), `${path.basename(path.resolve(root))}-${taskId}`)
}

/** 解析 `git worktree list --porcelain`；纯函数，便于单测。 */
export function parseWorktrees(text) {
  const out = []
  for (const block of String(text ?? '').split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const head = lines.find((line) => line.startsWith('worktree '))
    if (!head) continue
    const branchLine = lines.find((line) => line.startsWith('branch '))
    const branch = branchLine ? branchLine.slice('branch '.length).trim() : null
    const ref = branch?.startsWith('refs/heads/') ? branch.slice('refs/heads/'.length) : branch
    out.push({
      path: head.slice('worktree '.length).trim(),
      branch: ref,
      taskId: taskIdOfBranch(ref),
      prunable: lines.includes('prunable'),
      locked: lines.some((line) => line.startsWith('locked')),
    })
  }
  return out
}

/** 解析 `git for-each-ref --format='%(refname:short) %(objectname)'`；纯函数。 */
export function parseBranches(text) {
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [branch, sha] = trimmed.split(/\s+/)
    const name = branch.startsWith('refs/heads/') ? branch.slice('refs/heads/'.length) : branch
    if (!TASK_BRANCH_RE.test(name)) continue
    out.push({ branch: name, taskId: taskIdOfBranch(name), sha: sha || null })
  }
  return out
}

const isInside = (child, parent) => {
  const c = path.resolve(child)
  const p = path.resolve(parent)
  return c === p || c.startsWith(`${p}${path.sep}`)
}

/** 只删任务停放区里的路径，不把注册信息里异常的绝对路径交给 fs.rm。 */
function safeWorktreePath(root, item) {
  const target = path.resolve(String(item?.path ?? ''))
  const parking = parkingDir(root)
  const expected = item?.taskId ? worktreeDirFor(root, item.taskId) : null
  if (!target || !isInside(target, parking)) return false
  if (expected && target !== path.resolve(expected)) return false
  return true
}

async function hasUncommittedWork(worktreePath) {
  if (!worktreePath || !(await exists(path.join(worktreePath, '.git')))) return false
  const status = await git(worktreePath, 'status', '--porcelain=v1')
  return status.ok ? Boolean(status.stdout.trim()) : true
}

/** 分支是否没有并入记忆分支（= 有会被丢弃的提交）。 */
async function isUnmergedBranch(root, branch) {
  if (!branch || !(await revParse(root, `refs/heads/${branch}`))) return false
  const merged = await git(root, 'merge-base', '--is-ancestor', branch, MEMORY_BRANCH)
  return !merged.ok
}

/**
 * 只读体检：列出所有孤立任务 worktree 与分支。
 *
 * 孤立的判据：属于 `PowerDSH-task-NNN`，且不是 state.json 里的活动任务。
 * 活动任务始终受保护；即使它的 worktree 暂时不在盘上，也由 abortTask 处理。
 */
export async function scanOrphans(root) {
  const base = path.resolve(String(root ?? ''))
  const state = await loadState(base)
  const active = state?.activeTask ?? null
  const activeTaskId = active?.id ?? null
  const parking = parkingDir(base)
  const prefix = `${path.basename(base)}-`

  const [wtRes, brRes] = await Promise.all([
    git(base, 'worktree', 'list', '--porcelain'),
    git(base, 'for-each-ref', '--format=%(refname:short) %(objectname)', TASK_BRANCH_GLOB),
  ])
  const registered = wtRes.ok ? parseWorktrees(wtRes.stdout) : []
  const branches = brRes.ok ? parseBranches(brRes.stdout) : []
  const branchNames = new Set(branches.map((item) => item.branch))
  const claimed = new Set(registered.map((item) => item.branch).filter(Boolean))

  const worktrees = []
  const seenPaths = new Set()
  // 活动任务的 worktree 也必须先占位，否则下面的停放区补扫会把它当成
  // 「未注册的孤立目录」重新捞回来——活动任务永远不能被清理。
  if (active?.worktree) seenPaths.add(path.resolve(active.worktree))
  for (const item of registered) {
    if (!item.taskId || item.taskId === activeTaskId) {
      seenPaths.add(path.resolve(item.path))
      continue
    }
    const key = path.resolve(item.path)
    seenPaths.add(key)
    const onDisk = await exists(path.join(item.path, '.git'))
    worktrees.push({
      ...item,
      registered: true,
      missing: !onDisk,
      dirty: onDisk ? await hasUncommittedWork(item.path) : false,
      unmerged: await isUnmergedBranch(base, item.branch),
      safePath: safeWorktreePath(base, item),
    })
  }

  // 注册信息被 prune 掉但目录还在（或反过来）：按停放区命名补扫。
  const dirs = await fs.readdir(parking, { withFileTypes: true }).catch(() => [])
  for (const entry of dirs) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !/^task-\d{3,}$/.test(entry.name.slice(prefix.length))) continue
    const full = path.join(parking, entry.name)
    if (seenPaths.has(path.resolve(full))) continue
    if (!(await exists(path.join(full, '.git')))) continue
    seenPaths.add(path.resolve(full))
    const taskId = entry.name.slice(prefix.length)
    worktrees.push({
      path: full,
      branch: branchNames.has(`${MEMORY_BRANCH}-${taskId}`) ? `${MEMORY_BRANCH}-${taskId}` : null,
      taskId,
      registered: false,
      missing: false,
      prunable: false,
      locked: false,
      dirty: await hasUncommittedWork(full),
      unmerged: false,
      safePath: safeWorktreePath(base, { path: full, taskId }),
    })
  }

  const orphans = []
  for (const item of worktrees) {
    const branch = item.branch && branchNames.has(item.branch) ? item.branch : null
    const unmerged = branch ? (item.unmerged || (await isUnmergedBranch(base, branch))) : false
    const needsForce = Boolean(item.dirty || unmerged)
    orphans.push({
      kind: 'worktree',
      taskId: item.taskId,
      branch,
      path: item.path,
      registered: item.registered,
      missing: item.missing,
      prunable: item.prunable,
      dirty: item.dirty,
      unmerged,
      safePath: item.safePath,
      needsForce,
      // 分支由下面的 branch 循环单独列项，避免 plan 里重复删同一个分支。
      actions: [item.registered || item.missing ? 'remove-worktree' : 'remove-dir'],
    })
  }
  for (const item of branches) {
    // 分支由这里单独列项，与 worktree 项一一对应（worktree 项只负责目录，
    // 分支项只负责分支）；活动任务的分支永远不列。
    if (item.taskId === activeTaskId) continue
    const unmerged = await isUnmergedBranch(base, item.branch)
    orphans.push({
      kind: 'branch',
      taskId: item.taskId,
      branch: item.branch,
      path: null,
      registered: false,
      missing: false,
      prunable: false,
      dirty: false,
      unmerged,
      safePath: false,
      needsForce: unmerged,
      actions: ['remove-branch'],
    })
  }

  return {
    ok: true,
    action: 'scan',
    root: base,
    parking,
    activeTask: active ? { id: active.id, branch: active.branch, worktree: active.worktree } : null,
    worktrees,
    branches,
    orphans,
    summary: {
      orphanWorktrees: worktrees.length,
      orphanBranches: orphans.filter((item) => item.kind === 'branch').length,
      total: orphans.length,
      needsForce: orphans.filter((item) => item.needsForce).length,
    },
  }
}

/** 执行（或预演）一组清理动作；同一个 plan 同时支持 dry-run 与 apply。 */
async function executePlan(root, plan, { apply = false, force = false } = {}) {
  const results = []
  const warnings = []
  const removed = []
  const skipped = []
  let pruned = false

  for (const step of plan) {
    if (step.needsForce && !force) {
      results.push({ ...step, applied: false, skipped: true, reason: step.forceReason || '有未提交改动或未并入的记忆分支，需 force:true' })
      skipped.push(step)
      continue
    }
    if (!apply) {
      results.push({ ...step, applied: false, skipped: false, dryRun: true })
      continue
    }
    let outcome
    try {
      if (step.action === 'remove-worktree') {
        if (!step.safePath) {
          outcome = { ok: false, reason: `worktree 路径不在停放区内，拒绝删除：${step.target}` }
        } else {
          const res = step.missing
            ? await git(root, 'worktree', 'prune')
            : await git(root, 'worktree', 'remove', '--force', '--', step.target)
          if (res.ok) {
            pruned = true
            outcome = { ok: true }
          } else {
            // 目录已不在但 git 仍登记：prune 收尾；绝不盲目 fs.rm 异常路径。
            if (step.missing) outcome = { ok: true, note: 'git worktree prune' }
            else outcome = { ok: false, reason: res.stderr.trim() || res.stdout.trim() || 'git worktree remove failed' }
          }
        }
      } else if (step.action === 'remove-dir') {
        if (!step.safePath) outcome = { ok: false, reason: `目录不在停放区内，拒绝删除：${step.target}` }
        else {
          await fs.rm(step.target, { recursive: true, force: true })
          pruned = true
          outcome = { ok: true }
        }
      } else if (step.action === 'remove-branch') {
        if (!TASK_BRANCH_RE.test(String(step.target ?? '')) || step.target === MEMORY_BRANCH) {
          outcome = { ok: false, reason: `不是任务分支，拒绝删除：${step.target}` }
        } else {
          const res = await git(root, 'branch', '-D', '--', step.target)
          outcome = res.ok ? { ok: true } : { ok: false, reason: res.stderr.trim() || res.stdout.trim() || 'git branch -D failed' }
        }
      } else {
        outcome = { ok: false, reason: `未知清理动作：${step.action}` }
      }
    } catch (error) {
      outcome = { ok: false, reason: String(error?.message ?? error) }
    }
    if (!outcome.ok) {
      warnings.push(`${step.action} ${step.target}: ${outcome.reason}`)
      skipped.push(step)
    } else {
      removed.push(step)
    }
    results.push({ ...step, applied: true, ok: outcome.ok, ...(outcome.note ? { note: outcome.note } : {}), ...(outcome.reason ? { reason: outcome.reason } : {}) })
  }
  if (apply && pruned) await git(root, 'worktree', 'prune')
  return { results, removed, skipped, warnings }
}

function planOfOrphans(orphans) {
  const plan = []
  for (const item of orphans) {
    for (const action of item.actions) {
      plan.push({
        action,
        target: action === 'remove-branch' ? item.branch : item.path,
        taskId: item.taskId,
        kind: item.kind,
        needsForce: item.needsForce,
        forceReason: item.dirty
          ? 'worktree 有未提交改动，需 force:true 才丢弃'
          : item.unmerged
            ? `分支 ${item.branch} 尚未并入 ${MEMORY_BRANCH}，需 force:true 才丢弃`
            : '',
        safePath: item.safePath,
        missing: item.missing,
      })
    }
  }
  return plan
}

/**
 * 清理孤立残留。默认 dry-run（只给清单，不动盘）；apply:true 才执行。
 * dirty / unmerged 的条目默认跳过，force:true 才真的丢弃。
 */
export async function cleanupOrphans(root, { apply = false, force = false } = {}) {
  const scan = await scanOrphans(root)
  const plan = planOfOrphans(scan.orphans)
  const run = await executePlan(scan.root, plan, { apply, force })
  return {
    // 有步骤被拦下（dirty / 未并入，需要 force）就不算成功：调用方必须能看到
    // 「没清干净」，不能因为无异常就当清理完成。
    ok: run.warnings.length === 0 && !(apply && run.skipped.length > 0),
    action: 'cleanup',
    applied: apply === true,
    force: force === true,
    root: scan.root,
    activeTask: scan.activeTask,
    orphans: scan.orphans,
    summary: scan.summary,
    plan: run.results,
    removed: run.removed,
    skipped: run.skipped,
    warnings: run.warnings,
  }
}

/**
 * 中止当前活动任务：不蒸馏、不打 tag、不合并。
 *
 * 默认 dry-run；apply:true 时清 worktree/分支、清 state.activeTask、写一条
 * task-abort 时间线并把状态提交到记忆分支。taskSeq 不回退，下一个任务继续递增。
 */
export async function abortTask(root, { apply = false, force = false, reason = '', keepWorktree = false, keepBranch = false } = {}) {
  const base = path.resolve(String(root ?? ''))
  const state = await loadState(base)
  const task = state?.activeTask
  if (!task) return { ok: false, action: 'abort', reason: 'no active task' }

  const scan = await scanOrphans(base)
  const cleanReason = String(reason ?? '').replace(/\s+/g, ' ').trim()
  const plan = []
  const worktreeItem = scan.worktrees.find((item) => item.taskId === task.id) ?? (task.worktree
    ? {
        path: task.worktree,
        branch: task.branch,
        taskId: task.id,
        registered: true,
        missing: !(await exists(path.join(task.worktree, '.git'))),
        prunable: false,
        dirty: await hasUncommittedWork(task.worktree),
        safePath: safeWorktreePath(base, { path: task.worktree, taskId: task.id }),
      }
    : null)
  if (!keepWorktree && worktreeItem) {
    const needsForce = Boolean(worktreeItem.dirty)
    plan.push({
      action: worktreeItem.registered || worktreeItem.missing ? 'remove-worktree' : 'remove-dir',
      target: worktreeItem.path,
      taskId: task.id,
      kind: 'worktree',
      needsForce,
      forceReason: worktreeItem.dirty ? 'worktree 有未提交改动，需 force:true 才丢弃' : '',
      safePath: worktreeItem.safePath,
      missing: worktreeItem.missing,
    })
  }
  if (!keepBranch && task.branch && (await revParse(base, `refs/heads/${task.branch}`))) {
    const unmerged = await isUnmergedBranch(base, task.branch)
    // 分支还挂在 worktree 上时 git 拒不删分支：worktree 这一步被 force 拦住，
    // 分支必须一并算作「需要 force」，否则会出现「worktree 留下、分支报错」的半截清理。
    const blockedByWorktree = Boolean(worktreeItem && worktreeItem.needsForce && !keepWorktree && !force)
    plan.push({
      action: 'remove-branch',
      target: task.branch,
      taskId: task.id,
      kind: 'branch',
      needsForce: unmerged || blockedByWorktree,
      forceReason: blockedByWorktree
        ? '所属 worktree 有未提交改动需先 force 清掉，分支随它一起保留'
        : unmerged
          ? `分支 ${task.branch} 尚未并入 ${MEMORY_BRANCH}，需 force:true 才丢弃`
          : '',
      safePath: false,
    })
  }
  plan.push({ action: 'clear-active-task', target: task.id, taskId: task.id, kind: 'state', needsForce: false })
  plan.push({ action: 'commit-state', target: MEMORY_BRANCH, taskId: task.id, kind: 'state', needsForce: false })

  const report = {
    ok: true,
    action: 'abort',
    applied: apply === true,
    force: force === true,
    root: base,
    task,
    reason: cleanReason,
    plan: [],
    removed: [],
    skipped: [],
    warnings: [],
    state: null,
  }
  const cleanPlan = plan.filter((step) => step.action !== 'clear-active-task' && step.action !== 'commit-state')
  const run = await executePlan(base, cleanPlan, { apply, force })
  report.removed = run.removed
  report.skipped = run.skipped
  report.warnings = run.warnings
  report.plan = [...run.results]

  if (!apply) {
    for (const step of plan.slice(cleanPlan.length)) report.plan.push({ ...step, applied: false, dryRun: true })
    return report
  }

  const blocked = run.skipped.length > 0
  if (!blocked) {
    const nextState = {
      ...state,
      activeTask: null,
      lastAbort: { id: task.id, goal: task.goal, branch: task.branch, worktree: task.worktree, reason: cleanReason, at: nowIso() },
      warnings: [...(state.warnings ?? []), ...run.warnings].slice(-20),
    }
    await saveState(base, nextState)
    report.state = nextState
    report.plan.push({ action: 'clear-active-task', target: task.id, applied: true, ok: true })
  } else {
    // 现场没清干净（有未提交改动/未并入），任务必须保持活动，否则用户的工作
    // 既丢了登记、又残留在盘上，后续扫描永远还认得它。
    report.plan.push({ action: 'clear-active-task', target: task.id, applied: false, ok: false, reason: '清理被拦，保留活动任务' })
  }

  try {
    await appendEvent({
      kind: 'task-abort',
      summary: `中止 ${task.id}：${cleanReason || task.goal || '未填写原因'}`,
      task: task.id,
      project: base,
      meta: { branch: task.branch || '', forced: force === true, skipped: run.skipped.length },
    }, { root: base })
  } catch (error) {
    report.warnings.push(`timeline event failed: ${String(error?.message ?? error)}`)
  }
  try {
    const commit = await commitPathsToBranch(base, MEMORY_BRANCH, ['.pdsh'], `pdsh(${task.id}): abort task\n\n${cleanReason || task.goal || ''}`.trim())
    report.stateCommit = commit
    if (!commit.ok) report.warnings.push(`state commit failed: ${commit.reason}`)
  } catch (error) {
    report.warnings.push(`state commit failed: ${String(error?.message ?? error)}`)
  }
  report.plan.push({ action: 'commit-state', target: MEMORY_BRANCH, applied: true, ok: report.stateCommit?.ok !== false })
  report.ok = report.warnings.length === 0 && run.skipped.length === 0
  return report
}

/** 给 pdsh_doctor 用的一项检查：ok=没有孤立残留，detail 点名并给出下一步。 */
export async function taskCleanupDoctor(root) {
  const scan = await scanOrphans(root)
  if (!scan.orphans.length) {
    return { id: 'task-cleanup', title: '孤立任务 worktree 与分支', ok: true, detail: '没有孤立的任务 worktree 或分支' }
  }
  const names = scan.orphans.map((item) => `${item.kind === 'worktree' ? 'worktree' : '分支'} ${item.branch || item.path}`);
  return {
    id: 'task-cleanup',
    title: '孤立任务 worktree 与分支',
    ok: false,
    detail: `${scan.orphans.length} 处孤立残留：${names.slice(0, 8).join('、')}${names.length > 8 ? ` 等 ${names.length} 处` : ''}；` +
      '先看 pdsh_task_abort {action:"scan"}，再 pdsh_task_abort {action:"cleanup", apply:true} 清理（有未提交改动需 force:true）',
  }
}

/** surface.js 的 pdsh_task_abort 工具入口（root 由调用方解析后传入）。 */
export async function runTaskCleanupAction(root, args = {}) {
  const action = String(args?.action ?? 'scan').trim()
  if (action === 'scan') return scanOrphans(root)
  if (action === 'cleanup') return cleanupOrphans(root, { apply: args.apply === true, force: args.force === true })
  if (action === 'abort') {
    return abortTask(root, {
      apply: args.apply === true,
      force: args.force === true,
      reason: args.reason,
      keepWorktree: args.keepWorktree === true,
      keepBranch: args.keepBranch === true,
    })
  }
  return { ok: false, action, reason: `未知 action：${action}（可用：scan | abort | cleanup）` }
}

/** 工具定义给 surface.js 直接注册（execute 由 surface.js 包一层 JSON.stringify）。 */
export const TASK_ABORT_TOOL = Object.freeze({
  name: 'pdsh_task_abort',
  description:
    '任务中止与孤立 worktree/分支体检：action=scan 只读列出残留；action=cleanup 清理孤立 worktree/分支；action=abort 中止当前活动任务（不蒸馏、不打 tag、不合并）。三档默认都是 dry-run，apply:true 才动手；有未提交改动或未并入记忆分支的残留需 force:true 才丢弃。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['scan', 'abort', 'cleanup'], description: 'scan（默认）| abort | cleanup' },
      apply: { type: 'boolean', description: 'false（默认，dry-run 只报告）| true（真的清理）' },
      force: { type: 'boolean', description: 'true 才丢弃 dirty / 未并入 PowerDSH 的工作，默认 false' },
      reason: { type: 'string', description: 'abort 的原因，写进状态与时间线' },
      keepWorktree: { type: 'boolean', description: 'abort 时保留 worktree（默认 false）' },
      keepBranch: { type: 'boolean', description: 'abort 时保留任务分支（默认 false）' },
      root: { type: 'string', description: 'Optional absolute repository root (defaults to the current workspace root).' },
    },
    required: [],
  },
})
