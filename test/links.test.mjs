/**
 * 记忆双向链接（host/links.js）：[[id]] 解析、显式边、反向链接、断链、孤立节点。
 *
 * 测的是契约：
 *   1) 只认正文里的 [[id]] / [[id|标签]]，frontmatter 的巩固字段不算边；
 *   2) 目标节点不存在记为断链，不造假边；自引用跳过；
 *   3) 反向链接与出入度按边计算，孤立节点是零度的那些；
 *   4) 非法 id（含空格/括号/大写外的怪符号）跳过，重复引用只算一条边并计数；
 *   5) 渲染与摘要纯函数可用，graphHash 随内容变化。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  backlinksOf,
  buildLinkGraph,
  linkDigest,
  linkGraphHash,
  linkIds,
  parseLinkRefs,
  readLinkNodes,
  renderLinkGraph,
  resolveLinks,
} from '../host/links.js'
import { cleanupAll, isolateHome, tmpDir } from './helpers.mjs'

let home
let root

before(async () => {
  home = await isolateHome()
  root = await tmpDir('pdsh-links-root-')
})
after(cleanupAll)

/** 直接写一条节点 markdown（绕开 memory.writeNode 的索引，测的是 md 真相）。 */
async function writeNodeFile(id, { title, summary = '', tags = [], task = 'task-013', extra = [], body = '' } = {}) {
  const dir = path.join(root, '.pdsh', 'nodes')
  await fs.mkdir(dir, { recursive: true })
  const front = [
    '---',
    `id: ${id}`,
    `title: ${title ?? id}`,
    `summary: ${summary}`,
    `tags: ${tags.join(', ')}`,
    `task: ${task}`,
    'created: 2026-12-24T00:00:00.000Z',
    ...extra,
    '---',
  ].join('\n')
  const text = `${front}\n\n# ${title ?? id}\n\n${body}\n`
  await fs.writeFile(path.join(dir, `${id}.md`), text, 'utf8')
}

describe('links: 解析', () => {
  test('parseLinkRefs 取 id 与标签，去重，保序', () => {
    const text = '见 [[2026-12-01-a]] 与 [[2026-12-02-b|B 方案]]，再看一次 [[2026-12-01-a]]。'
    const refs = parseLinkRefs(text)
    assert.deepEqual(refs.map((r) => r.id), ['2026-12-01-a', '2026-12-02-b'])
    assert.equal(refs[1].label, 'B 方案')
    assert.equal(refs[0].label, '')
    assert.equal(refs[0].raw, '[[2026-12-01-a]]')
  })

  test('非法 id 与空引用被跳过', () => {
    assert.deepEqual(linkIds('[[有 空格]] [[a b]] [[]] [[<x>]]'), [])
    assert.deepEqual(linkIds('`[[code-span]]` 里的照算，斜杠不行：[[a/b]]'), ['code-span'])
    assert.deepEqual(parseLinkRefs('没有链接'), [])
    assert.deepEqual(parseLinkRefs(null), [])
  })

  test('同一 id 不同标签各算一条，同 id 同标签只算一条', () => {
    const refs = parseLinkRefs('[[a|x]] [[a|x]] [[a|y]]')
    assert.deepEqual(refs.map((r) => r.label), ['x', 'y'])
  })

  test('过长的标签被截断到上限内', () => {
    const long = '标'.repeat(400)
    const refs = parseLinkRefs(`[[a|${long}]]`)
    assert.equal(refs.length, 1)
    assert.ok(refs[0].label.length <= 160)
  })
})

describe('links: 图谱', () => {
  before(async () => {
    await writeNodeFile('a-root', {
      title: 'A 根节点',
      summary: '指向 b 与 c',
      tags: ['记忆', '链接'],
      extra: ['superseded: b-retired'],
      body: '正文引用 [[b-mid]]、[[c-leaf|C 叶子]]、[[ghost]]，还有自引用 [[a-root]]。',
    })
    await writeNodeFile('b-mid', {
      title: 'B 中间节点',
      summary: '指向 c',
      tags: ['记忆'],
      body: '引用 [[c-leaf]] 与 [[ghost]] 两次：[[ghost]]。',
    })
    await writeNodeFile('c-leaf', {
      title: 'C 叶子',
      summary: '不再指向谁',
      tags: ['链接'],
      body: '没有出边。',
    })
    await writeNodeFile('d-orphan', { title: 'D 孤立', summary: '谁都不提', tags: ['其他'], body: '孤零零。' })
  })

  test('readLinkNodes 读全量节点并带链接', async () => {
    const nodes = await readLinkNodes(root)
    assert.ok(nodes.length >= 4)
    const a = nodes.find((n) => n.id === 'a-root')
    assert.deepEqual(a.linkIds, ['b-mid', 'c-leaf', 'ghost', 'a-root'])
    assert.deepEqual(a.tags, ['记忆', '链接'])
    assert.equal(a.file, '.pdsh/nodes/a-root.md')
  })

  test('buildLinkGraph 建边、反向链接、断链、孤立节点', async () => {
    const graph = await buildLinkGraph(root)
    const pairs = graph.edges.map((e) => `${e.from}>${e.to}`)
    assert.ok(pairs.includes('a-root>b-mid'))
    assert.ok(pairs.includes('a-root>c-leaf'))
    assert.ok(pairs.includes('b-mid>c-leaf'))
    // 自引用不建边，但被记下来
    assert.ok(!pairs.includes('a-root>a-root'))
    assert.equal(graph.selfLinks.length, 1)

    // 断链：ghost 被两个节点各引用；不造假边
    assert.ok(!pairs.some((p) => p.endsWith('>ghost')))
    const ghost = graph.broken.find((b) => b.to === 'ghost')
    assert.equal(ghost.count, 2)
    assert.ok(['a-root', 'b-mid'].includes(ghost.from))

    // 反向链接
    assert.deepEqual(graph.backlinks['c-leaf'], ['a-root', 'b-mid'])
    assert.deepEqual(graph.backlinks['b-mid'], ['a-root'])

    // 孤立节点：d-orphan 既无入边也无出边；c-leaf 有入边不算
    assert.deepEqual(graph.orphans.map((o) => o.id), ['d-orphan'])

    // frontmatter 的 superseded 不算边
    assert.ok(!pairs.some((p) => p.endsWith('>b-retired')))
    assert.equal(graph.broken.find((b) => b.to === 'b-retired'), undefined)

    assert.equal(graph.stats.nodeCount, graph.nodes.length)
    assert.equal(graph.stats.edgeCount, graph.edges.length)
    assert.equal(graph.stats.orphanCount, 1)
  })

  test('出入度与 backlinks 一致，标签保留', async () => {
    const graph = await buildLinkGraph(root)
    const c = graph.nodes.find((n) => n.id === 'c-leaf')
    assert.equal(c.inDegree, 2)
    assert.equal(c.outDegree, 0)
    assert.equal(c.degree, 2)
    const edge = graph.edges.find((e) => e.from === 'a-root' && e.to === 'c-leaf')
    assert.equal(edge.label, 'C 叶子')
    assert.equal(edge.count, 1)
  })

  test('resolveLinks 与 buildLinkGraph 同形；limit 生效', async () => {
    const a = await resolveLinks(root)
    const b = await buildLinkGraph(root, { limit: 1 })
    assert.equal(a.stats.nodeCount, a.nodes.length)
    assert.equal(b.nodes.length, 1)
  })

  test('backlinksOf 查单个节点，目标不存在时 found=false', async () => {
    const hit = await backlinksOf(root, 'c-leaf')
    assert.equal(hit.found, true)
    assert.equal(hit.count, 2)
    assert.deepEqual(hit.sources.map((s) => s.id), ['a-root', 'b-mid'])
    assert.deepEqual(hit.sources[0].labels, ['C 叶子'])

    const miss = await backlinksOf(root, 'no-such-node')
    assert.equal(miss.found, false)
    assert.equal(miss.count, 0)
    assert.deepEqual(miss.sources, [])
  })

  test('renderLinkGraph 与 linkDigest 是纯函数', async () => {
    const graph = await buildLinkGraph(root)
    const text = renderLinkGraph(graph)
    assert.match(text, /# 记忆链接图谱/)
    assert.match(text, /\[\[a-root\]\] → \[\[b-mid\]\]/)
    assert.match(text, /断链/)
    assert.match(text, /孤立节点/)

    const digest = linkDigest(graph)
    assert.equal(digest.nodeCount, graph.nodes.length)
    assert.equal(digest.edgeCount, graph.edges.length)
    assert.equal(digest.orphanCount, 1)
    assert.ok(digest.top.length > 0)
    assert.equal(digest.top[0].degree >= digest.top[digest.top.length - 1].degree, true)

    // 纯函数：空参数不炸
    assert.match(renderLinkGraph(null), /没有显式链接/)
    assert.equal(linkDigest(null).nodeCount, 0)
  })

  test('linkGraphHash 随边变化', async () => {
    const before = linkGraphHash(await buildLinkGraph(root))
    await writeNodeFile('e-new', { title: 'E 新节点', body: '引用 [[c-leaf]]。' })
    const after = linkGraphHash(await buildLinkGraph(root))
    assert.notEqual(before, after)
    assert.equal(linkGraphHash(null), linkGraphHash({ edges: [] }))
  })
})

describe('links: 边界', () => {
  test('没有 nodes 目录时返回空图谱，不抛错', async () => {
    const empty = await tmpDir('pdsh-links-empty-')
    const graph = await buildLinkGraph(empty)
    assert.deepEqual(graph.nodes, [])
    assert.deepEqual(graph.edges, [])
    assert.deepEqual(graph.orphans, [])
    assert.equal(graph.stats.nodeCount, 0)
    assert.equal((await readLinkNodes(empty)).length, 0)
    assert.equal((await backlinksOf(empty, 'x')).found, false)
  })
})
