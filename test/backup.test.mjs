/** 备份与恢复：单包 tar（记忆 + 任务 + 可选插件本体）。 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { createBackup, extractPlugins, listBackups, listOrphans, pruneBackups, readManifest, restoreBackup, restoreReport } from '../host/backup.js'
import { DEFAULT_CONFIG, configPath, loadConfig, nodesDir, writeJson } from '../host/core.js'
import { writeNode } from '../host/memory.js'
import { cleanupAll, isolateHome, makeRepo, tmpDir } from './helpers.mjs'

after(cleanupAll)

const read = (file) => fs.readFile(file, 'utf8')

async function seed() {
  await isolateHome()
  const { root } = await makeRepo()
  const entry = await writeNode(root, { title: '基线', summary: '一句话', body: '细节正文' }, 'task-001')
  await fs.mkdir(path.join(root, '.pdsh', 'tasks'), { recursive: true })
  await fs.writeFile(path.join(root, '.pdsh', 'tasks', 'task-001.md'), '# 任务\n\n目标\n', 'utf8')
  return { root, entry }
}

async function seedPlugins(names) {
  await isolateHome()
  const profileDir = path.join(process.env.DSH_HOME, 'profiles', 'desktop')
  const dependencies = {}
  for (const name of names) {
    const dir = path.join(profileDir, 'node_modules', ...name.split('/'))
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'index.js'), 'export const marker = "' + name + '"\n', 'utf8')
    dependencies[name] = '1.0.0'
  }
  await fs.writeFile(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'profile', dependencies }), 'utf8')
  const { root } = await makeRepo()
  await writeNode(root, { title: '基线', summary: '一句话', body: '细节' }, 'task-001')
  return root
}

describe('export', () => {
  test('packs memory + task state into one tar and lists it', async () => {
    const { root } = await seed()
    const result = await createBackup(root, { note: '手工备份' })
    assert.equal(result.ok, true)
    assert.match(result.relative, /^\.pdsh\/backups\/pdsh-pack-.*\.tar\.gz$/)
    assert.equal(result.counts.nodes, 1)
    assert.equal(result.counts.tasks, 1)
    const manifest = await readManifest(result.file)
    assert.equal(manifest.format, 'pdsh-pack/2')
    assert.equal(manifest.note, '手工备份')
    assert.equal(manifest.plugins, null, '清单只在被要求时记录')
    const listed = await listBackups(root)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].counts.nodes, 1)
    assert.ok(listed[0].bytes > 0)
  })

  test('records the plugin inventory only when asked', async () => {
    const { root } = await seed()
    const plain = await readManifest((await createBackup(root)).file)
    assert.equal(plain.plugins, null)
    const withInventory = await readManifest((await createBackup(root, { includePlugins: true })).file)
    assert.ok(Array.isArray(withInventory.plugins))
  })
})

describe('plugin code (optional)', () => {
  test('a whole plugin body lands inside the same pack', async () => {
    const root = await seedPlugins(['fake-plugin'])
    const packed = await createBackup(root, { includePluginCode: true })
    assert.equal(packed.pluginCode.length, 1)
    assert.equal(packed.pluginCode[0].name, 'fake-plugin')
    const listed = await extractPlugins(root, packed.file)
    assert.equal(listed.applied, false)
    assert.ok(listed.members >= 1)
    assert.ok(listed.sample.some((member) => member.includes('fake-plugin/index.js')))
  })

  test('only the chosen plugins are packed', async () => {
    const root = await seedPlugins(['keep-plugin', 'skip-plugin'])
    const packed = await createBackup(root, { includePluginCode: true, pluginNames: ['keep-plugin'] })
    assert.deepEqual(packed.pluginCode.map((item) => item.name), ['keep-plugin'])
    const members = await extractPlugins(root, packed.file)
    assert.ok(members.sample.some((member) => member.includes('keep-plugin')))
    assert.ok(!members.sample.some((member) => member.includes('skip-plugin')))
  })

  test('handles scoped plugin names (@scope/name)', async () => {
    const root = await seedPlugins(['@scope/scoped-plugin'])
    const packed = await createBackup(root, { includePluginCode: true })
    assert.equal(packed.pluginCode[0].name, '@scope/scoped-plugin')
    const members = await extractPlugins(root, packed.file)
    assert.ok(members.sample.some((member) => member.includes('@scope/scoped-plugin')))
  })

  test('extracts to a staging directory, never into node_modules', async () => {
    const root = await seedPlugins(['fake-plugin'])
    const packed = await createBackup(root, { includePluginCode: true })
    const applied = await extractPlugins(root, packed.file, { apply: true })
    assert.equal(applied.applied, true)
    const staged = path.join(root, applied.target.split('/').join(path.sep), 'plugins', 'desktop', 'fake-plugin', 'index.js')
    assert.match(await read(staged), /fake-plugin/)
  })
})

describe('remembered selection', () => {
  test('the plugin choice survives in the project config', async () => {
    const { root } = await seed()
    assert.ok(Array.isArray(DEFAULT_CONFIG.backupPluginNames))
    const current = await loadConfig(root)
    await writeJson(configPath(root), { ...current, backupPluginNames: ['desktop:dsh-studio'] })
    const reloaded = await loadConfig(root)
    assert.deepEqual(reloaded.backupPluginNames, ['desktop:dsh-studio'])
  })
})

describe('custom backup folder', () => {
  test('writes to the configured folder and does not pack itself', async () => {
    const { root } = await seed()
    const packed = await createBackup(root, { dir: '.pdsh/mine' })
    assert.match(packed.relative, /^\.pdsh\/mine\/pdsh-pack-.*\.tar\.gz$/)
    assert.equal((await listBackups(root, '.pdsh/mine')).length, 1)
    const again = await createBackup(root, { dir: '.pdsh/mine' })
    const manifest = await readManifest(again.file)
    assert.equal(manifest.counts.files, packed.counts.files, 'the backup folder must not grow its own snapshot')
  })

  test('accepts an absolute folder outside the project', async () => {
    const { root } = await seed()
    const outside = await tmpDir('pdsh-backups-')
    const packed = await createBackup(root, { dir: outside })
    assert.equal(path.dirname(packed.file), outside)
    assert.equal((await listBackups(root, outside)).length, 1)
  })
})

describe('prune', () => {
  test('reports legacy leftovers and only deletes when applied', async () => {
    const { root } = await seed()
    const dir = path.join(root, '.pdsh', 'mine')
    await fs.mkdir(dir, { recursive: true })
    await createBackup(root, { dir })
    const orphan = path.join(dir, 'pdsh-plugins-2026-01-01T00-00-00-000Z-desktop.tar.gz')
    await fs.writeFile(orphan, 'old sidecar\n', 'utf8')
    const bad = path.join(dir, 'pdsh-pack-broken.tar.gz')
    await fs.writeFile(bad, 'not a tar\n', 'utf8')
    const orphans = await listOrphans(root, dir)
    assert.equal(orphans.length, 2)
    const dry = await pruneBackups(root, { setting: dir })
    assert.equal(dry.applied, false)
    assert.ok(await fs.stat(orphan).then(() => true, () => false), 'dry-run keeps the files')
    const applied = await pruneBackups(root, { setting: dir, apply: true })
    assert.equal(applied.removed, 2)
    assert.equal(await fs.stat(orphan).then(() => true, () => false), false)
    assert.equal(await fs.stat(bad).then(() => true, () => false), false)
    assert.equal((await listBackups(root, dir)).length, 1, 'the real pack survives')
  })
})

describe('restore', () => {
  test('dry-run reports what would change and writes nothing', async () => {
    const { root, entry } = await seed()
    const backup = await createBackup(root)
    const file = path.join(nodesDir(root), entry.id + '.md')
    await fs.writeFile(file, '---\nid: x\n---\n\n改坏了\n', 'utf8')
    const report = await restoreReport(root, backup.file)
    assert.ok(report.wouldWrite.some((item) => item.path === 'nodes/' + entry.id + '.md' && item.status === 'overwrite'))
    assert.match(await read(file), /改坏了/, 'dry-run must not touch the file')
    assert.equal((await listBackups(root)).length, 1, 'no safety copy for a dry run')
  })

  test('apply writes the snapshot back and keeps a pre-restore copy', async () => {
    const { root, entry } = await seed()
    const backup = await createBackup(root)
    const file = path.join(nodesDir(root), entry.id + '.md')
    const original = await read(file)
    await fs.writeFile(file, '---\nid: x\n---\n\n改坏了\n', 'utf8')
    const result = await restoreBackup(root, backup.file)
    assert.ok(result.restored >= 1)
    assert.equal(await read(file), original)
    const listed = await listBackups(root)
    assert.equal(listed.length, 2)
    assert.ok(listed.some((item) => String(item.note).startsWith('pre-restore')))
  })

  test('replace mode lists files the snapshot does not have', async () => {
    const { root } = await seed()
    const backup = await createBackup(root)
    await fs.writeFile(path.join(root, '.pdsh', 'state.json'), JSON.stringify({ activeTask: null }), 'utf8')
    assert.equal((await restoreReport(root, backup.file, { mode: 'merge' })).deleteCount, 0)
    assert.ok((await restoreReport(root, backup.file, { mode: 'replace' })).wouldDelete.includes('state.json'))
  })
})
