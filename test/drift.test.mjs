/** Memory drift: 节点里写下的路径与脚本还行不行。 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { describeDrift, extractRefs, markDrift, scanDrift, withStaleFlag } from '../host/drift.js'
import { buildIndex, loadIndex, search, writeNode } from '../host/memory.js'
import { nodesDir } from '../host/core.js'
import { cleanupAll, makeRepo } from './helpers.mjs'

after(cleanupAll)

const read = (file) => fs.readFile(file, 'utf8')

async function seedRepo() {
  const { root } = await makeRepo()
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node -e 0' } }, null, 2))
  await fs.mkdir(path.join(root, 'host'), { recursive: true })
  await fs.writeFile(path.join(root, 'host', 'here.js'), 'export const here = 1\n')
  return root
}

describe('extractRefs', () => {
  test('pulls repo-relative paths and npm scripts out of prose', () => {
    const refs = extractRefs('改 host/here.js 后跑 `npm run test`，别碰 https://example.com/a.js。')
    assert.deepEqual(refs.paths, ['host/here.js'])
    assert.deepEqual(refs.scripts, ['test'])
  })

  test('skips placeholders instead of reporting them as drift', async () => {
    const { checkRefs } = await import('../host/drift.js')
    const root = await seedRepo()
    const result = await checkRefs(root, { paths: ['host/xxx.js', '.pdsh/tickets/T-N.md', 'flow/flow.json'], scripts: [] })
    assert.deepEqual(result.missingPaths, [])
    assert.equal(result.skippedPaths.length, 3)
  })

  test('ignores bare filenames and node_modules noise', () => {
    const refs = extractRefs('client.js 和 node_modules/x/y.js 都不算仓库相对引用')
    assert.deepEqual(refs.paths, [])
  })
})

describe('scanDrift', () => {
  test('reports only the references that no longer resolve', async () => {
    const root = await seedRepo()
    await writeNode(root, {
      title: '记忆一',
      summary: '引用仍在',
      body: '详见 host/here.js 与 `npm run test`。',
    }, 'task-001')
    await writeNode(root, {
      title: '记忆二',
      summary: '引用漂了',
      body: '详见 host/gone.js 与 `npm run nothing`。',
    }, 'task-001')
    const report = await scanDrift(root)
    assert.equal(report.scanned, 2)
    assert.equal(report.drifted, 1)
    const node = report.nodes[0]
    assert.equal(node.title, '记忆二')
    assert.deepEqual(node.missing.map((item) => item.ref).sort(), ['host/gone.js', 'npm run nothing'])
    assert.equal(node.missing.find((item) => item.kind === 'path').everCommitted, false, '从没提交过 = 多半是外部示例')
    assert.match(describeDrift(report), /2 个节点里 1 个含失效引用/)
  })
})

describe('markDrift', () => {
  test('marks stale in frontmatter without touching the body, and the index follows', async () => {
    const root = await seedRepo()
    const entry = await writeNode(root, {
      title: '旧结论',
      summary: '写着已删文件',
      body: '实现见 host/gone.js。',
      tags: ['记忆'],
    }, 'task-001')
    const report = await scanDrift(root)
    const before = await read(path.join(nodesDir(root), entry.id + '.md'))
    const marking = await markDrift(root, report.nodes, { apply: true })
    assert.equal(marking.marked, 1)
    const after1 = await read(path.join(nodesDir(root), entry.id + '.md'))
    assert.match(after1, /stale: true/)
    assert.match(after1, /staleReason: host\/gone\.js/)
    const bodyBefore = before.slice(before.indexOf('\n---\n', 3) + 5)
    const bodyAfter = after1.slice(after1.indexOf('\n---\n', 3) + 5)
    assert.equal(bodyAfter, bodyBefore, 'the prose body must be byte-identical')
    const entries = await loadIndex(root)
    assert.equal(entries.find((item) => item.id === entry.id).stale, 'true')
  })

  test('dry-run marks nothing', async () => {
    const root = await seedRepo()
    const entry = await writeNode(root, { title: '旧', summary: 'x', body: '见 host/gone.js' }, 'task-001')
    const report = await scanDrift(root)
    const marking = await markDrift(root, report.nodes, { apply: false })
    assert.equal(marking.marked, 0)
    assert.match(await read(path.join(nodesDir(root), entry.id + '.md')), /host\/gone\.js/)
    assert.doesNotMatch(await read(path.join(nodesDir(root), entry.id + '.md')), /stale: true/)
  })
})

describe('retrieval weight', () => {
  test('a stale node still matches but ranks below a fresh one', async () => {
    const root = await seedRepo()
    const fresh = await writeNode(root, { title: '验收基线一', summary: '同一主题', body: '细节一' }, 'task-001')
    const stale = await writeNode(root, { title: '验收基线二', summary: '同一主题', body: '细节二' }, 'task-002')
    const dir = nodesDir(root)
    const file = path.join(dir, stale.id + '.md')
    await fs.writeFile(file, withStaleFlag(await read(file), { stale: true, reasons: [{ ref: 'host/gone.js' }] }))
    await buildIndex(root, { force: true })
    const hits = await search(root, '验收基线', 5)
    assert.ok(hits.length >= 2)
    assert.equal(hits[0].id, fresh.id, 'fresh node wins')
    assert.equal(hits[1].stale, true)
    assert.ok(hits[1].score < hits[0].score)
  })
})

describe('withStaleFlag', () => {
  test('is idempotent and reversible', () => {
    const text = ['---', 'id: a', 'title: t', '---', '', '# t', '', '正文'].join('\n')
    const once = withStaleFlag(text, { stale: true, reasons: [{ ref: 'host/gone.js' }] })
    const twice = withStaleFlag(once, { stale: true, reasons: [{ ref: 'host/gone.js' }] })
    assert.equal(twice.match(/^stale: true$/gm).length, 1)
    const cleared = withStaleFlag(twice, { stale: false })
    assert.doesNotMatch(cleared, /stale: true/)
    assert.match(cleared, /正文/)
  })
})
