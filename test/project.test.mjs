/** Project authorization: scaffold, PowerDSH branch, registry, status. */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { authorizeProject, projectStatus } from '../host/project.js'
import { DEFAULT_CONFIG, MEMORY_BRANCH, git, loadConfig, revParse } from '../host/core.js'
import { branchTip, cleanupAll, isolateHome, makeRepo, read, readJsonFile, tmpDir, treeFiles } from './helpers.mjs'

let home
before(async () => {
  home = await isolateHome()
})
after(cleanupAll)

describe('authorizeProject', () => {
  test('scaffolds .pdsh/, the PowerDSH branch and one snapshot commit', async () => {
    const { root } = await makeRepo()
    const head = (await git(root, 'rev-parse', 'HEAD')).stdout.trim()

    const result = await authorizeProject(root)
    assert.equal(result.ok, true)
    assert.equal(result.root, path.resolve(root))
    assert.equal(result.branch, MEMORY_BRANCH)

    const config = await readJsonFile(path.join(root, '.pdsh', 'config.json'))
    // 覆盖层种子：文件只存显式覆盖，默认值由 loadConfig 分层供给
    //（老契约「脚手架写满全量默认」会把全局默认整片盖住，已废）。
    assert.equal(config.configLayer, 2)
    assert.ok(config.createdAt)
    assert.equal(config.injectTokenCap, undefined, 'defaults live in DEFAULT_CONFIG, not the snapshot')
    const effective = await loadConfig(root)
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      assert.ok(key in effective, `effective config is missing ${key}`)
    }
    assert.equal(effective.autoContinue, DEFAULT_CONFIG.autoContinue)
    assert.equal(effective.autoContinue, true)

    assert.equal(await revParse(root, `refs/heads/${MEMORY_BRANCH}`) === head, false, 'branch moved past HEAD')
    const files = await treeFiles(root, MEMORY_BRANCH)
    for (const want of ['.pdsh/config.json', '.pdsh/PROJECT.md', 'README.md']) {
      assert.ok(files.includes(want), `${want} is committed on ${MEMORY_BRANCH}`)
    }
    assert.match(await read(path.join(root, '.pdsh', 'PROJECT.md')), /## 目标/)
    assert.match(await read(path.join(root, 'README.md')), /## 这是什么/)

    // HEAD itself is untouched by authorizing
    assert.equal((await git(root, 'rev-parse', 'HEAD')).stdout.trim(), head)
    assert.equal((await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim(), 'main')
  })

  test('keeps .pdsh/ out of the user checkout but leaves no other noise', async () => {
    const { root } = await makeRepo()
    await authorizeProject(root)
    const exclude = await read(path.join(root, '.git', 'info', 'exclude'))
    assert.match(exclude, /^\.pdsh\/$/m)
    const status = (await git(root, 'status', '--porcelain=v1')).stdout.trim().split('\n').filter(Boolean)
    assert.deepEqual(status, ['?? README.md'], 'only the scaffolded README shows as untracked; .pdsh/ is hidden')
  })

  test('is idempotent and registers exactly one entry', async () => {
    const { root } = await makeRepo({ name: 'twice' })
    const first = await authorizeProject(root)
    const tip = await branchTip(root, MEMORY_BRANCH)
    const second = await authorizeProject(root)
    assert.equal(second.ok, true)
    assert.equal(second.snapshot.changed, false, 'no second scaffold commit')
    assert.equal(await branchTip(root, MEMORY_BRANCH), tip)

    const registry = await readJsonFile(path.join(home, 'powerdsh', 'projects.json'))
    const mine = registry.projects.filter((p) => path.resolve(p.root) === path.resolve(root))
    assert.equal(mine.length, 1, 'upsert replaces, never duplicates')
    assert.equal(mine[0].title, path.basename(root))
    assert.ok(first.snapshot.commit)
  })

  test('refuses a directory that is not a git repository root', async () => {
    const { root } = await makeRepo()
    const sub = path.join(root, 'sub')
    await fs.mkdir(sub, { recursive: true })
    const nested = await authorizeProject(sub)
    assert.equal(nested.ok, false)
    assert.equal(nested.stage, 'validate')
    assert.match(nested.issues[0], /^not-repo-root:/)

    const missing = await authorizeProject(path.join(root, 'nope'))
    assert.equal(missing.ok, false)
    assert.deepEqual(missing.issues, ['missing-dir'])

    const plain = await tmpDir('pdsh-notrepo-') // a folder that is not a repo at all
    const notRepo = await authorizeProject(plain)
    assert.equal(notRepo.ok, false)
    assert.deepEqual(notRepo.issues, ['not-a-git-repo'])
  })
})

describe('projectStatus', () => {
  test('reports authorization, branch, tip and dirty paths', async () => {
    const { root } = await makeRepo({ name: 'status' })
    const before = await projectStatus(root)
    assert.equal(before.ok, true)
    assert.equal(before.authorized, false)
    assert.equal(before.git.branch, 'main')
    assert.equal(before.git.memoryTip, undefined)
    assert.equal(before.git.memoryBranch, MEMORY_BRANCH)

    await authorizeProject(root)
    const after = await projectStatus(root)
    assert.equal(after.authorized, true)
    assert.ok(after.git.memoryTip)
    assert.equal(after.config.injectEnabled, true)
    assert.equal(after.config.orchestrate, true)
    assert.deepEqual(after.git.dirty, ['README.md'])
    assert.equal(after.git.insideWorkTree, true)

    await fs.writeFile(path.join(root, 'extra.txt'), 'x\n', 'utf8')
    assert.deepEqual((await projectStatus(root)).git.dirty.sort(), ['README.md', 'extra.txt'])
  })

  test('reports a missing root without throwing', async () => {
    assert.deepEqual(await projectStatus(''), { ok: false, issues: ['no-project-root'] })
    const missing = await projectStatus(path.join(home, 'ghost'))
    assert.equal(missing.ok, false)
    assert.deepEqual(missing.issues, ['missing-dir'])
  })
})
