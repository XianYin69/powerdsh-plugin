/** Project authorization: create `.pdsh/`, the PowerDSH branch, and the first snapshot. */
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_CONFIG,
  MEMORY_BRANCH,
  PDSH_DIR,
  PROJECT_STUB,
  README_STUB,
  commitPathsToBranch,
  configPath,
  currentBranch,
  ensureBranch,
  exists,
  journalDir,
  indexDir,
  loadConfig,
  loadState,
  nodesDir,
  nowIso,
  pdshDir,
  registryPath,
  revParse,
  tasksDir,
  upsertRegistry,
  validateProject,
  writeJson,
  writeText,
  dirtyPaths,
  git,
} from './core.js'
import { installMemoryGuard } from './sync.js'

async function scaffold(root) {
  const dir = pdshDir(root)
  for (const sub of ['journal', 'nodes', 'index', 'tasks']) {
    await fs.mkdir(path.join(dir, sub), { recursive: true })
  }
  if (!(await exists(configPath(root)))) {
    // One source of truth: the scaffolded file is the full default set, so a
    // project never silently inherits a knob nobody wrote down.
    await writeJson(configPath(root), { ...DEFAULT_CONFIG, createdAt: nowIso() })
  }
  const projectDoc = path.join(dir, 'PROJECT.md')
  if (!(await exists(projectDoc))) {
    await writeText(projectDoc, PROJECT_STUB(path.basename(root)))
  }
  const readme = path.join(root, 'README.md')
  if (!(await exists(readme))) await writeText(readme, README_STUB(path.basename(root)))
}

export async function authorizeProject(root, options = {}) {
  const validated = await validateProject(root)
  if (!validated.ok) {
    return { ok: false, stage: 'validate', issues: validated.issues, root }
  }
  await scaffold(root)
  const branch = await ensureBranch(root, MEMORY_BRANCH, options.from ?? 'HEAD')
  if (!branch.ok) return { ok: false, stage: 'branch', reason: branch.reason, root }

  // Keep `.pdsh/` invisible to the user's own checkout: it is tracked on the
  // PowerDSH branch only, so it must not show up as untracked in their branch.
  // The memory commits force-add it, so a local exclude does not hide it there.
  const exclude = path.join(root, '.git', 'info', 'exclude')
  const marker = `${PDSH_DIR}/`
  const existing = await fs.readFile(exclude, 'utf8').catch(() => '')
  if (!existing.includes(marker)) {
    await writeText(exclude, `${existing.replace(/\n*$/, '\n')}${marker}\n`)
  }

  // state.json is written *before* the snapshot on purpose: otherwise the first
  // commit of the branch would miss it and re-authorizing the same project
  // would always produce a second "scaffold" commit.
  const state = await loadState(root)
  if (!state.createdAt) {
    state.createdAt = nowIso()
    await writeJson(path.join(pdshDir(root), 'state.json'), state)
  }

  const snapshot = await commitPathsToBranch(
    root,
    MEMORY_BRANCH,
    [PDSH_DIR, 'README.md'],
    'pdsh: scaffold project (.pdsh/ + README)',
  )

  // 记忆分支只在本机：装一道 pre-push 钩子，手敲 git push 也推不出去。
  // 失败不影响授权（护栏不是前置条件）。
  const config = await loadConfig(root)
  const guard = config.memoryBranchLocalOnly === false ? { ok: false, skipped: true } : await installMemoryGuard(root)

  const entry = {
    root: path.resolve(root),
    title: options.title ?? path.basename(root),
    authorizedAt: nowIso(),
    branch: MEMORY_BRANCH,
    config: configPath(root),
    registry: registryPath(),
    snapshot,
    memoryGuard: guard?.ok === true,
  }
  const projects = await upsertRegistry({
    root: entry.root,
    title: entry.title,
    authorizedAt: entry.authorizedAt,
  })
  return { ok: true, ...entry, projects }
}

export async function projectStatus(root) {
  if (!root) return { ok: false, issues: ['no-project-root'] }
  const validated = await validateProject(root)
  const branch = await currentBranch(root)
  const memoryTip = await revParse(root, `refs/heads/${MEMORY_BRANCH}`)
  const config = validated.ok ? await loadConfig(root) : undefined
  const state = validated.ok ? await loadState(root) : undefined
  const dirty = validated.ok ? await dirtyPaths(root) : []
  const mode = await git(root, 'rev-parse', '--is-inside-work-tree')
  const commonDir = await git(root, 'rev-parse', '--git-common-dir')
  return {
    ok: validated.ok,
    root,
    issues: validated.issues,
    authorized: validated.authorized,
    config,
    state,
    git: {
      insideWorkTree: mode.ok && mode.stdout.trim() === 'true',
      branch,
      memoryBranch: MEMORY_BRANCH,
      memoryTip,
      dirty,
      gitCommonDir: commonDir.ok ? commonDir.stdout.trim() : undefined,
    },
  }
}
