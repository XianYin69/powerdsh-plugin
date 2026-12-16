/**
 * pdsh_git 的 action 分派：所有 git 操作走注入的 runner，纯逻辑可单测。
 *
 * 与 sync.js 的分工：sync.js 提供同步状态、退避推送、pre-push 钩子这几块
 * 具体能力；这里只负责把 pdsh_git 的 action 路由到对应命令，并统一输出形状。
 *
 * 安全约定：
 *   - 记忆分支只在本机：push/pull 遇到它直接拒（fetch 只读，放行）。
 *   - pull 用 --ff-only：分叉时报冲突交给用户处理，绝不自动造合并提交。
 *   - commit 只动本地、可 reset；推远端仍走 push。
 *   - log/diff 输出有上限，防止把大仓库历史灌进上下文。
 */
import { MEMORY_BRANCH } from './core.js'
import { installMemoryGuard, memoryGuardInstalled, pushWithRetry, syncStatus } from './sync.js'

const one = (value) => String(value ?? '').trim()

/** 截断长文本，附原文长度，避免隐藏「还有内容」。 */
function capText(text, max = 12000) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}\n… (截断，共 ${value.length} 字符)` : value
}

/** 统一 git 命令结果形状：ok / code / 非空的 stdout/stderr。 */
function pack(result, extra = {}) {
  return {
    ok: Boolean(result?.ok),
    code: result?.code ?? 0,
    ...(one(result?.stdout) ? { stdout: capText(result.stdout) } : {}),
    ...(one(result?.stderr) ? { stderr: capText(result.stderr, 2000) } : {}),
    ...extra,
  }
}

export const GIT_ACTIONS = ['status', 'push', 'install-guard', 'pull', 'fetch', 'log', 'branch', 'diff', 'commit']

/**
 * @param {string} root 项目根
 * @param {{action?: string, attempts?: number, n?: number, path?: string, all?: boolean,
 *          staged?: boolean, stat?: boolean, message?: string, add?: boolean|string[]}} args
 * @param {{run: Function, loadConfig?: Function}} deps
 */
export async function runGitAction(root, args, { run, loadConfig = async () => ({}) } = {}) {
  const action = one(args?.action) || 'status'

  if (action === 'status') {
    return { ok: true, action, before: await syncStatus(root, { run }) }
  }
  if (action === 'install-guard') {
    return { ok: true, action, guard: await installMemoryGuard(root), installed: await memoryGuardInstalled(root) }
  }

  const config = await loadConfig(root).catch(() => ({}))
  const localOnly = config.memoryBranchLocalOnly !== false
  const currentBranch = async () => one((await run(root, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout)

  if (action === 'push') {
    const before = await syncStatus(root, { run })
    const pushed = await pushWithRetry(root, { run, attempts: args.attempts, localOnly })
    return { ok: pushed.ok, action, before, pushed, after: await syncStatus(root, { run }) }
  }
  if (action === 'pull') {
    const branch = await currentBranch()
    if (localOnly && branch === MEMORY_BRANCH) {
      return { ok: false, action, refused: true, reason: `${MEMORY_BRANCH} 是本地记忆分支，不拉取远端` }
    }
    return pack(await run(root, 'pull', '--ff-only'), { action })
  }
  if (action === 'fetch') {
    return pack(await run(root, 'fetch', '--all'), { action })
  }
  if (action === 'log') {
    const n = Math.max(1, Math.min(100, Number(args.n) || 10))
    const argv = ['log', '--oneline', '--decorate', `-${n}`]
    if (args.path) argv.push('--', String(args.path))
    return pack(await run(root, ...argv), { action, n })
  }
  if (action === 'branch') {
    const argv = ['branch', '--list']
    if (args.all) argv.push('-a')
    const result = await run(root, ...argv)
    return pack(result, { action, current: await currentBranch() })
  }
  if (action === 'diff') {
    const argv = ['diff']
    if (args.staged) argv.push('--cached')
    if (args.stat) argv.push('--stat')
    argv.push('--')
    if (args.path) argv.push(String(args.path))
    return pack(await run(root, ...argv), { action })
  }
  if (action === 'commit') {
    const message = one(args.message)
    if (!message) return { ok: false, action, reason: 'commit 需要 message' }
    const wantsAdd = args.add === true || (Array.isArray(args.add) && args.add.length > 0)
    if (wantsAdd) {
      const argv = Array.isArray(args.add) && args.add.length ? ['add', '--', ...args.add.map(String)] : ['add', '-A']
      const added = await run(root, ...argv)
      if (!added.ok) return pack(added, { action, stage: 'add' })
    }
    return pack(await run(root, 'commit', '-m', message), { action })
  }
  return { ok: false, action, reason: `未知 action：${action}`, actions: GIT_ACTIONS }
}
