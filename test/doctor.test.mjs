/**
 * doctor：一条命令回答"现在这版跑得对吗"。
 *
 * 每项检查各自独立：某一项炸了只让那一项变红——所以这里既测"全绿"，
 * 也测"漂了要报出来、只有 rebuild 才修"。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { runDoctor } from '../host/doctor.js'
import { authorizeProject } from '../host/project.js'
import { configPath, git, readContinueQueue, readJson, writeContinueQueue, writeJson } from '../host/core.js'
import { writeNode } from '../host/memory.js'
import { cleanupAll, isolateHome, makeRepo } from './helpers.mjs'

before(isolateHome)
after(cleanupAll)

/** A boot object that matches the repo under test, so head-match can be green. */
async function bootOf(root) {
  const head = (await git(root, 'rev-parse', '--short', 'HEAD')).stdout.trim()
  return { commit: head, branch: 'main', root, pid: 1, startedAt: 'test', version: '0.2.4' }
}

describe('runDoctor', () => {
  test('a fresh authorized project is all green', async () => {
    const { root } = await makeRepo()
    await authorizeProject(root, { title: '体检' })
    const report = await runDoctor(root, { boot: await bootOf(root), hydration: true })
    const failed = report.checks.filter((c) => !c.ok)
    assert.deepEqual(failed.map((c) => c.id), [], JSON.stringify(failed, null, 2))
    assert.equal(report.ok, true)
    assert.equal(report.checks.length, 13)
    assert.match(report.summary, /全过/)
  })

  // 规则预算的漏项是「静默失效」：文件在、规矩不进注入、没有任何报错。
  // 真实代价是一次整插件加载失败，而本该拦住它的规矩恰好被挤在预算之外。
  test('rules that the budget cut away are named, not silently dropped', async () => {
    const { root } = await makeRepo()
    await authorizeProject(root, { title: '体检' })
    await writeJson(configPath(root), { rulesTokens: 120 })
    await fs.mkdir(path.join(root, '.pdsh', 'rules'), { recursive: true })
    await fs.writeFile(path.join(root, '.pdsh', 'rules', 'a-first.md'), '第一条规则。\n')
    await fs.writeFile(path.join(root, '.pdsh', 'rules', 'b-late.md'), '这条规矩必须进注入，否则等于不存在。\n'.repeat(30))

    const report = await runDoctor(root, { boot: null })
    const rules = report.checks.find((c) => c.id === 'rules')
    assert.equal(rules?.ok, false, JSON.stringify(rules))
    assert.match(String(rules?.detail), /b-late\.md/)
    assert.match(String(rules?.detail), /不约束模型/)

    // 预算放开后同一项必须转绿，证明它判的是预算而不是永远红。
    await writeJson(configPath(root), { rulesTokens: 5000 })
    const roomy = await runDoctor(root, { boot: null })
    assert.equal(roomy.checks.find((c) => c.id === 'rules')?.ok, true)
  })

  test('a stale process commit says the host changes need a restart', async () => {
    const { root } = await makeRepo()
    await authorizeProject(root, { title: '体检' })
    const report = await runDoctor(root, { boot: { commit: 'deadbee', branch: 'main', root, pid: 2, startedAt: 'test' } })
    const head = report.checks.find((c) => c.id === 'head-match')
    assert.equal(head?.ok, false)
    assert.match(String(head?.detail), /重启 DSH/)
  })

  test('leftover config keys are named instead of being silently ignored', async () => {
    const { root } = await makeRepo()
    await authorizeProject(root, { title: '体检' })
    await writeJson(configPath(root), { legacyKnob: true })
    const report = await runDoctor(root, { boot: null })
    const config = report.checks.find((c) => c.id === 'config')
    assert.equal(config?.ok, false)
    assert.match(String(config?.detail), /legacyKnob/)
  })

  test('a drifted index is reported, and rebuild=true repairs it', async () => {
    const { root } = await makeRepo()
    await authorizeProject(root, { title: '体检' })
    await writeNode(root, { title: '一个节点', summary: '摘要', tags: ['t'] }, 'task-001')
    const indexDir = path.join(root, '.pdsh', 'index', 'nodes')
    for (const name of await fs.readdir(indexDir)) await fs.rm(path.join(indexDir, name), { force: true })
    const before = await runDoctor(root, { boot: null })
    assert.equal(before.checks.find((c) => c.id === 'memory')?.ok, false)
    const after = await runDoctor(root, { boot: null, rebuild: true })
    assert.equal(after.checks.find((c) => c.id === 'memory')?.ok, true)
  })

  test('the queue check round-trips entries and names the file', async () => {
    const { root } = await makeRepo()
    await authorizeProject(root, { title: '体检' })
    await writeContinueQueue({ s1: { text: '继续', at: Date.now(), taskId: '__session__' } })
    const report = await runDoctor(root, { boot: null })
    const queue = report.checks.find((c) => c.id === 'queue')
    assert.equal(queue?.ok, true)
    assert.match(String(queue?.detail), /1 条待投递指令/)
    assert.equal(Object.keys(await readContinueQueue()).length, 1)
  })
})
