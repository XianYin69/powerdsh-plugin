/** 备份与恢复：快照、报告、写盘、插件清单。 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { createBackup, listBackups, pluginInventory, restoreBackup, restoreReport } from '../host/backup.js'
import { nodesDir } from '../host/core.js'
import { writeNode } from '../host/memory.js'
import { cleanupAll, isolateHome, makeRepo } from './helpers.mjs'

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

describe('export', () => {
  test('packs memory + task state into one gzip file and lists it', async () => {
    const { root } = await seed()
    const result = await createBackup(root, { note: '手工备份' })
    assert.equal(result.ok, true)
    assert.match(result.relative, /^\.pdsh\/backups\/pdsh-backup-.*\.json\.gz$/)
    assert.equal(result.counts.nodes, 1)
    assert.equal(result.counts.tasks, 1)
    const listed = await listBackups(root)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].note, '手工备份')
    assert.equal(listed[0].counts.nodes, 1)
    assert.ok(listed[0].bytes > 0)
  })

  test('records the plugin inventory only when asked', async () => {
    const { root } = await seed()
    const plain = await createBackup(root)
    assert.equal(plain.plugins, 0)
    const withPlugins = await createBackup(root, { includePlugins: true })
    assert.equal(Array.isArray(await pluginInventory()), true)
    assert.ok(typeof withPlugins.plugins === 'number')
  })
})

describe('restore', () => {
  test('dry-run reports what would change and writes nothing', async () => {
    const { root, entry } = await seed()
    const backup = await createBackup(root)
    const file = path.join(nodesDir(root), entry.id + '.md')
    await fs.writeFile(file, '---\nid: x\n---\n\n改坏了\n', 'utf8')
    const report = await restoreReport(root, backup.file)
    assert.equal(report.applied, undefined)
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
    const merge = await restoreReport(root, backup.file, { mode: 'merge' })
    assert.equal(merge.deleteCount, 0)
    const replace = await restoreReport(root, backup.file, { mode: 'replace' })
    assert.ok(replace.wouldDelete.includes('state.json'))
  })
})
