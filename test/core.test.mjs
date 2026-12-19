/** Core: git plumbing (never touches HEAD/index), project validation, utilities. */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  MEMORY_BRANCH,
  commitPathsToBranch,
  dirtyPaths,
  estimateTokens,
  git,
  mergeBranchInto,
  resolveSessionRoot,
  loadConfig,
  slug,
  validateProject,
  worktreeMainRoot,
} from '../host/core.js'
import { branchTip, cleanupAll, makeRepo, read, revOut, treeFiles } from './helpers.mjs'

after(cleanupAll)

describe('utilities', () => {
  test('estimateTokens: CJK ~1 token/char, latin ~1/3.5', () => {
    assert.equal(estimateTokens(''), 0)
    assert.equal(estimateTokens('中文'), 2)
    // 7 latin chars -> ceil(7/3.5) = 2
    assert.equal(estimateTokens('abcdefg'), 2)
    assert.ok(estimateTokens('hello world') > 0)
  })

  test('slug: unicode kept, punctuation collapsed, never empty', () => {
    assert.equal(slug('Hello, World!'), 'hello-world')
    assert.equal(slug('  中文 标题  '), '中文-标题')
    assert.equal(slug('!!!'), 'node')
    assert.equal(slug(''), 'node')
    assert.equal(slug('a'.repeat(100)).length, 48)
  })

  test('resolveSessionRoot: workspace wins over the session cwd', async () => {
    const workspaces = [{ path: '/w/alpha', sessionIds: ['s1'] }, { path: '/w/alpha/sub', sessionIds: [] }]
    const ctx = {
      workingDirectory: { get: () => '/w/alpha/sub/deep' },
      workspaceRegistry: { list: () => workspaces },
    }
    assert.equal((await resolveSessionRoot(ctx, { id: 's1' })).source, 'workspace-session')
    assert.equal((await resolveSessionRoot(ctx, { id: 's1' })).root, '/w/alpha')
    // no direct membership -> longest ancestor wins, cwd as last resort
    assert.equal((await resolveSessionRoot(ctx, { id: 's2' })).root, '/w/alpha/sub')
    const bare = { workingDirectory: { get: () => '/tmp/elsewhere' }, workspaceRegistry: { list: () => [] } }
    assert.equal((await resolveSessionRoot(bare, { id: 's3' })).source, 'session-cwd')
    assert.equal((await resolveSessionRoot({}, {})).source, 'unresolved')
  })

  // Moving a session to another workspace leaves the old membership behind:
  // membership alone then names the project the session *was* in, which is why
  // the dock kept showing the previous workspace after a switch.
  test('resolveSessionRoot: the directory the session runs in beats a stale membership', async () => {
    const workspaces = [
      { path: '/w/old', sessionIds: ['s1'] },
      { path: '/w/new', sessionIds: [] },
    ]
    const moved = {
      workingDirectory: { get: () => '/w/new/proj' },
      workspaceRegistry: { list: () => workspaces },
    }
    const landed = await resolveSessionRoot(moved, { id: 's1' })
    assert.equal(landed.root, '/w/new')
    assert.equal(landed.source, 'workspace-ancestor')

    // once the new workspace attaches the session, the same root with its label
    const attached = {
      workingDirectory: { get: () => '/w/new/proj' },
      workspaceRegistry: { list: () => [{ path: '/w/old', sessionIds: ['s1'] }, { path: '/w/new', sessionIds: ['s1'] }] },
    }
    const member = await resolveSessionRoot(attached, { id: 's1' })
    assert.equal(member.root, '/w/new')
    assert.equal(member.source, 'workspace-session')

    // a task worktree lives outside every workspace and keeps the repo root
    const worktree = {
      workingDirectory: { get: () => '/w/.pdsh-worktrees/repo-task-1' },
      workspaceRegistry: { list: () => [{ path: '/w/old', sessionIds: ['s1'] }] },
    }
    assert.equal((await resolveSessionRoot(worktree, { id: 's1' })).root, '/w/old')
  })
})

describe('validateProject', () => {
  test('rejects missing dirs, non-repos, subdirectories and empty repos', async () => {
    assert.deepEqual(await validateProject('/definitely/not/here'), { ok: false, issues: ['missing-dir'] })
    assert.deepEqual(await validateProject(undefined), { ok: false, issues: ['no-project-root'] })

    const { root } = await makeRepo()
    const sub = path.join(root, 'sub')
    await fs.mkdir(sub, { recursive: true })
    const nested = await validateProject(sub)
    assert.equal(nested.ok, false)
    assert.match(nested.issues[0], /^not-repo-root:/)

    const plain = await makeRepo({ name: 'plain' })
    const bare = await makeRepo({ name: 'bare' })
    await git(bare.root, 'update-ref', '-d', 'refs/heads/main')
    await fs.rm(path.join(bare.root, '.git', 'refs', 'heads', 'main'), { force: true })
    const empty = await validateProject(bare.root)
    assert.equal(empty.ok, false)
    assert.deepEqual(empty.issues, ['empty-repo'])
    // the untouched repo still validates
    assert.equal((await validateProject(plain.root)).ok, true)
  })

  test('authorized flag follows .pdsh/config.json', async () => {
    const { root } = await makeRepo()
    assert.equal((await validateProject(root)).authorized, false)
    await fs.mkdir(path.join(root, '.pdsh'), { recursive: true })
    await fs.writeFile(path.join(root, '.pdsh', 'config.json'), '{"enabled":true}', 'utf8')
    const done = await validateProject(root)
    assert.equal(done.ok, true)
    assert.equal(done.authorized, true)
  })
})

describe('commitPathsToBranch', () => {
  test('advances only the target branch: HEAD, index and working tree stay put', async () => {
    const { root } = await makeRepo()
    const head = revOut(await git(root, 'rev-parse', 'HEAD'))
    assert.equal((await git(root, 'branch', MEMORY_BRANCH, head)).ok, true)

    await fs.mkdir(path.join(root, '.pdsh'), { recursive: true })
    await fs.writeFile(path.join(root, '.pdsh', 'state.json'), '{"taskSeq":1}\n', 'utf8')
    const indexBefore = (await git(root, 'ls-files', '-s')).stdout

    const first = await commitPathsToBranch(root, MEMORY_BRANCH, ['.pdsh'], 'pdsh: snapshot')
    assert.equal(first.ok, true)
    assert.equal(first.changed, true)

    assert.equal(revOut(await git(root, 'rev-parse', 'HEAD')), head, 'HEAD must not move')
    assert.equal((await git(root, 'ls-files', '-s')).stdout, indexBefore, 'the real index must not change')
    const tip = await branchTip(root, MEMORY_BRANCH)
    assert.notEqual(tip, head)
    assert.ok((await treeFiles(root, tip)).includes('.pdsh/state.json'))

    // the snapshot is a normal commit on top of the branch
    assert.equal(revOut(await git(root, 'rev-parse', `${tip}^`)), head)
    assert.match((await git(root, 'log', '-1', '--format=%s', tip)).stdout, /pdsh: snapshot/)

    // nothing changed -> same commit back, no empty commit
    const again = await commitPathsToBranch(root, MEMORY_BRANCH, ['.pdsh'], 'pdsh: snapshot')
    assert.equal(again.ok, true)
    assert.equal(again.changed, false)
    assert.equal(again.commit, tip)
  })

  test('missing branch and missing path are reported, not thrown', async () => {
    const { root } = await makeRepo()
    const missing = await commitPathsToBranch(root, 'nope', ['.pdsh'], 'x')
    assert.equal(missing.ok, false)
    assert.match(missing.reason, /does not exist/)
  })
})

describe('mergeBranchInto', () => {
  test('merges a task branch through plumbing, then reports it as merged', async () => {
    const { root } = await makeRepo()
    await git(root, 'branch', MEMORY_BRANCH)
    await git(root, 'branch', 'PowerDSH-task-001', MEMORY_BRANCH)

    await fs.writeFile(path.join(root, 'code.js'), 'export const v = 1\n', 'utf8')
    const code = await commitPathsToBranch(root, 'PowerDSH-task-001', ['code.js'], 'task work')
    assert.equal(code.ok, true)

    const merged = await mergeBranchInto(root, MEMORY_BRANCH, 'PowerDSH-task-001', 'merge task')
    assert.equal(merged.ok, true)
    assert.equal(merged.changed, true)
    assert.ok((await treeFiles(root, await branchTip(root, MEMORY_BRANCH))).includes('code.js'))

    // two parents on the merge commit
    const parents = (await git(root, 'rev-list', '--parents', '-1', merged.commit)).stdout.trim().split(/\s+/)
    assert.equal(parents.length, 3)

    const again = await mergeBranchInto(root, MEMORY_BRANCH, 'PowerDSH-task-001', 'merge task')
    assert.equal(again.ok, true)
    assert.equal(again.changed, false)
    assert.equal(again.note, 'already-merged')
  })

  test('a real conflict is surfaced as conflict:true, branch untouched', async () => {
    const { root } = await makeRepo()
    await git(root, 'branch', MEMORY_BRANCH)
    await git(root, 'branch', 'PowerDSH-task-002', MEMORY_BRANCH)
    await fs.writeFile(path.join(root, 'x.txt'), 'A\n', 'utf8')
    assert.equal((await commitPathsToBranch(root, MEMORY_BRANCH, ['x.txt'], 'A')).ok, true)
    await fs.writeFile(path.join(root, 'x.txt'), 'B\n', 'utf8')
    assert.equal((await commitPathsToBranch(root, 'PowerDSH-task-002', ['x.txt'], 'B')).ok, true)

    const before = await branchTip(root, MEMORY_BRANCH)
    const conflict = await mergeBranchInto(root, MEMORY_BRANCH, 'PowerDSH-task-002', 'merge')
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflict, true)
    assert.equal(await branchTip(root, MEMORY_BRANCH), before, 'a conflict must not move the branch')
  })

  test('a worktree commit merges back into the memory branch', async () => {
    // the same path finishTask() uses: commit inside a worktree, then merge
    const { root, parent } = await makeRepo()
    await git(root, 'branch', MEMORY_BRANCH)
    const wt = path.join(parent, 'wt')
    assert.equal((await git(root, 'worktree', 'add', '-b', 'PowerDSH-task-003', wt, MEMORY_BRANCH)).ok, true)
    await fs.writeFile(path.join(wt, 'feature.js'), 'export const f = 1\n', 'utf8')
    assert.equal((await git(wt, 'add', '-A')).ok, true)
    assert.equal((await git(wt, 'commit', '-q', '-m', 'feature')).ok, true)

    const merged = await mergeBranchInto(root, MEMORY_BRANCH, 'PowerDSH-task-003', 'merge')
    assert.equal(merged.ok, true)
    assert.ok((await treeFiles(root, await branchTip(root, MEMORY_BRANCH))).includes('feature.js'))
  })
})

describe('dirtyPaths', () => {
  test('lists modified and untracked paths, capped', async () => {
    const { root } = await makeRepo()
    await fs.writeFile(path.join(root, 'app.txt'), 'v2\n', 'utf8')
    await fs.writeFile(path.join(root, 'new.txt'), 'x\n', 'utf8')
    const dirty = await dirtyPaths(root)
    assert.deepEqual(dirty.sort(), ['app.txt', 'new.txt'])
    assert.equal((await dirtyPaths(root, 1)).length, 1)
    // a clean repo reports nothing
    const { root: clean } = await makeRepo({ name: 'clean' })
    assert.deepEqual(await dirtyPaths(clean), [])
    assert.equal(await read(path.join(clean, 'app.txt')), 'v1\n')
  })
})

describe('worktree 读主项目配置', () => {
  test('任务 worktree 的 loadConfig / 配置写入归一到主项目根', async () => {
    const { root, parent } = await makeRepo({ name: 'cfg-main' })
    // 主项目写一份「自定义」配置；worktree 里故意留一份旧快照。
    await fs.mkdir(path.join(root, '.pdsh'), { recursive: true })
    await fs.writeFile(path.join(root, '.pdsh', 'config.json'), JSON.stringify({ repeatRecoveryMaxRounds: 42 }), 'utf8')
    const wt = path.join(parent, '.pdsh-worktrees', 'cfg-main-task-1')
    await fs.mkdir(path.dirname(wt), { recursive: true })
    const added = await git(root, 'worktree', 'add', '-b', 'cfg-task', wt)
    assert.equal(added.ok, true, added.stderr)
    await fs.mkdir(path.join(wt, '.pdsh'), { recursive: true })
    await fs.writeFile(path.join(wt, '.pdsh', 'config.json'), JSON.stringify({ repeatRecoveryMaxRounds: 3 }), 'utf8')

    assert.equal(await worktreeMainRoot(wt), root)
    assert.equal(await worktreeMainRoot(root), null, '普通项目不是 worktree')
    assert.equal((await loadConfig(wt)).repeatRecoveryMaxRounds, 42, '读的是主项目的配置，不是 worktree 快照')
  })
})
