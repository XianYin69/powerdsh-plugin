/** Memory store: journal, markdown nodes, derived index, BM25 retrieval, injection. */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  appendJournal,
  buildIndex,
  injectText,
  journalPathFor,
  loadIndex,
  parseNodeFile,
  renderExport,
  readNode,
  search,
  writeNode,
} from '../host/memory.js'
import { indexDir, journalDir, loadState, nodesDir, saveState } from '../host/core.js'
import { cleanupAll, listFiles, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

async function seed(root, nodes, taskId = 'task-001') {
  const written = []
  for (const node of nodes) written.push(await writeNode(root, node, taskId))
  return written
}

describe('journal', () => {
  test('appends under one dated header, one file per task', async () => {
    const { root } = await makeRepo()
    const file = await appendJournal(root, 'task-001', '第一段')
    await appendJournal(root, 'task-001', '第二段')
    await appendJournal(root, 'task-002', '别的任务')
    const text = await read(file)
    assert.match(path.basename(file), /^\d{4}-\d{2}-\d{2}-task-001\.md$/)
    assert.match(text, /^# Journal task-001\n\n/)
    assert.equal(text.match(/# Journal task-001/g).length, 1, 'header must appear once')
    assert.match(text, /第一段/)
    assert.match(text, /第二段/)
    // the helper path and the appended file agree, and tasks do not share a file
    assert.equal(file, journalPathFor(root, 'task-001'))
    const files = await listFiles(journalDir(root))
    assert.equal(files.length, 2)
    assert.ok(files.some((name) => name.endsWith('-task-002.md')))
    assert.doesNotMatch(await read(path.join(journalDir(root), files.find((n) => n.endsWith('task-002.md')))), /第一段/)
  })
})

describe('nodes + index', () => {
  test('writeNode keeps markdown truth and mirrors one index entry', async () => {
    const { root } = await makeRepo()
    const [entry] = await seed(root, [
      { title: '部署流程', summary: '发布前检查单', tags: ['deploy', 'checklist'], body: '正文内容' },
    ])
    assert.match(entry.id, /^\d{4}-\d{2}-\d{2}-部署流程$/)
    const markdown = await read(path.join(nodesDir(root), `${entry.id}.md`))
    assert.match(markdown, /^---\n/)
    assert.match(markdown, /title: 部署流程/)
    assert.match(markdown, /tags: deploy, checklist/)
    assert.match(markdown, /# 部署流程/)
    assert.match(markdown, /正文内容/)

    const index = await loadIndex(root)
    assert.equal(index.length, 1)
    assert.equal(index[0].id, entry.id)
    assert.equal(index[0].task, 'task-001')
    assert.deepEqual(index[0].tags, ['deploy', 'checklist'])
  })

  test('node ids are stable per title and bodies are parsed back', async () => {
    const { root } = await makeRepo()
    const a = await writeNode(root, { title: '同一个标题', summary: 's1' }, 'task-001')
    const b = await writeNode(root, { title: '同一个标题', summary: 's2' }, 'task-002')
    assert.equal(a.id, b.id, 'same day + title -> same id (overwrite, no duplicates)')
    assert.equal((await loadIndex(root)).length, 1)
    const node = await readNode(root, a.id)
    assert.equal(node.title, '同一个标题')
    assert.equal(node.summary, 's2')
    assert.match(node.text, /summary: s2/)
    assert.equal(await readNode(root, 'missing-id'), null)
  })

  test('parseNodeFile handles front matter and plain markdown', async () => {
    const withFront = parseNodeFile('---\nid: x1\ntitle: 标题\n---\n\n# 标题\n\n正文\n')
    assert.equal(withFront.meta.id, 'x1')
    assert.equal(withFront.meta.title, '标题')
    assert.match(withFront.body, /正文/)
    const plain = parseNodeFile('# 只有正文\n')
    assert.deepEqual(plain.meta, {})
    assert.equal(plain.body, '# 只有正文\n')
    // CRLF front matter must parse too (Windows editors)
    assert.equal(parseNodeFile('---\r\nid: y2\r\n---\r\nbody\r\n').meta.id, 'y2')
  })

  test('buildIndex rebuilds a missing entry, drops orphans and honours force', async () => {
    const { root } = await makeRepo()
    const [a, b] = await seed(root, [
      { title: '节点甲', summary: 's', body: 'b' },
      { title: '节点乙', summary: 's', body: 'b' },
    ])
    const indexPath = (id) => path.join(indexDir(root), 'nodes', `${id}.json`)

    await fs.rm(indexPath(a.id))
    await fs.writeFile(indexPath('ghost'), JSON.stringify({ id: 'ghost', title: '幽灵' }), 'utf8')

    const rebuilt = await buildIndex(root)
    assert.equal(rebuilt.ok, true)
    assert.equal(rebuilt.markdown, 2)
    assert.equal(rebuilt.written, 1, 'only the deleted entry is rewritten')
    assert.equal(rebuilt.removed, 1, 'the orphan index entry is dropped')
    assert.equal(rebuilt.stale, 2)
    assert.equal(rebuilt.consistent, true)
    const ids = (await loadIndex(root)).map((e) => e.id).sort()
    assert.deepEqual(ids, [a.id, b.id].sort())

    // unchanged when nothing moved
    const stable = await buildIndex(root)
    assert.equal(stable.written, 0)
    assert.equal(stable.removed, 0)
    assert.equal(stable.unchanged, 2)

    // an edited body (hash change) is rewritten; force rewrites everything
    await fs.appendFile(path.join(nodesDir(root), `${b.id}.md`), '\n补充一行\n', 'utf8')
    const touched = await buildIndex(root)
    assert.equal(touched.written, 1)
    const forced = await buildIndex(root, { force: true })
    assert.equal(forced.written, 2)

    // the markdown file is the truth: a node without index is still found
    await fs.rm(indexPath(a.id))
    assert.equal((await loadIndex(root)).length, 1)
    assert.equal((await buildIndex(root)).written, 1)
  })

  test('loadIndex returns newest first', async () => {
    const { root } = await makeRepo()
    await writeNode(root, { title: '旧', summary: '', created: '2026-01-01T00:00:00.000Z' }, 't')
    await writeNode(root, { title: '新', summary: '', created: '2026-02-01T00:00:00.000Z' }, 't')
    const ids = (await loadIndex(root)).map((e) => e.title)
    assert.deepEqual(ids, ['新', '旧'])
  })
})

describe('retrieval', () => {
  test('BM25 finds CJK bigrams and latin words, empty index is empty', async () => {
    const { root } = await makeRepo()
    assert.deepEqual(await search(root, '部署'), [])
    await seed(root, [
      { title: '部署流程整理', summary: '发布前检查单', tags: ['release'] },
      { title: 'UI 配色', summary: '颜色令牌与对比度', tags: ['design'] },
      { title: '支付回调', summary: '幂等与重试', tags: ['pay', 'design'] },
    ])
    const cjk = await search(root, '部署')
    assert.equal(cjk.length, 1)
    assert.equal(cjk[0].title, '部署流程整理')
    assert.ok(cjk[0].score > 0)

    const latin = await search(root, 'design')
    assert.deepEqual(latin.map((e) => e.title).sort(), ['UI 配色', '支付回调'].sort(), 'tag hits rank both')
    assert.ok(latin[0].score > 0)

    assert.deepEqual(await search(root, '毫无关系'), [])
    // no query -> newest entries, score 0
    const all = await search(root, '', 2)
    assert.equal(all.length, 2)
    assert.ok(all.every((e) => e.score === 0))
    // limit is clamped
    assert.ok((await search(root, '设计', 999)).length <= 50)
  })

  test('injectText is a budgeted directory with a search instruction', async () => {
    const { root } = await makeRepo()
    assert.equal(await injectText(root, 2400), '')
    const [first] = await seed(root, [{ title: '第一条记忆', summary: '摘要一', tags: ['a'] }])
    const text = await injectText(root, 2400)
    assert.match(text, /## PowerDSH 项目记忆/)
    assert.match(text, /pdsh_memory_search/)
    assert.match(text, /pdsh_memory_get/)
    assert.ok(text.includes(`[${first.id}]`))
    assert.match(text, /第一条记忆 — 摘要一 \(a\)/)

    // a budget too small for even the header yields nothing (never a half line)
    assert.equal(await injectText(root, 1), '')

    // compact form: same directory, tags dropped, summary truncated
    const compact = await injectText(root, 2400, { compact: true })
    assert.ok(compact.length < text.length, 'compact shrinks the block')
    assert.ok(!compact.includes('(a)'), 'compact drops tags')
    assert.match(compact, /目录（近期在前）/)
    assert.ok(compact.includes(`[${first.id}]`), 'id survives compaction')
    // The generated id IS the title ("<date>-<slug(title)>"): repeating both pays
    // for the same words twice on every turn.
    assert.ok(compact.includes(`[${first.id}] —`), 'the title is not repeated when the id already is it')
    assert.ok(!compact.includes(`[${first.id}] 第一条记忆`))
    const custom = await writeNode(root, { id: 'custom-id-1', title: '自定义标题', summary: '自定义摘要' }, 'task-001')
    const withCustom = await injectText(root, 2400, { compact: true })
    assert.ok(withCustom.includes(`[${custom.id}] 自定义标题`), 'a hand-written id keeps its title')
  })

  test('injectText caps the directory and says how many were hidden', async () => {
    const { root } = await makeRepo()
    for (let i = 0; i < 40; i += 1) {
      await writeNode(root, { title: `很长的记忆标题 ${i}`, summary: '这是一段用来撑爆预算的摘要文本'.repeat(2) }, 'task-001')
    }
    const text = await injectText(root, 600)
    assert.match(text, /另有 \d+ 条未列出/)
    const listed = text.split('\n').filter((line) => line.startsWith('- ['))
    assert.ok(listed.length > 0 && listed.length < 40, `listed ${listed.length} of 40`)
  })
})

describe('state file', () => {
  test('loadState defaults and saveState round-trips', async () => {
    const { root } = await makeRepo()
    const empty = await loadState(root)
    assert.deepEqual(empty, { activeTask: null, taskSeq: 0, lastCommit: null, warnings: [] })
    await saveState(root, { ...empty, taskSeq: 3 })
    assert.equal((await loadState(root)).taskSeq, 3)
  })
})

describe('renderExport (one markdown file for the whole store)', () => {
  test('an empty store still produces a readable document', () => {
    const text = renderExport({ project: 'demo', generatedAt: '2026-12-07T00:00:00.000Z', nodes: [] })
    assert.match(text, /^# demo 记忆导出/)
    assert.match(text, /- 节点数：0/)
    assert.match(text, /- 涉及任务：0/)
    assert.match(text, /## 目录/)
    assert.match(text, /## 节点/)
    assert.match(text, /（没有记忆节点）/)
    assert.doesNotMatch(text, /\n{3,}/, 'no triple blank lines')
  })

  test('each node appears in the table of contents and as a section', () => {
    const text = renderExport({
      project: 'demo',
      generatedAt: '2026-12-07T00:00:00.000Z',
      nodes: [
        { id: '2026-12-07-a', title: '标题甲', summary: '摘要甲', tags: ['验收', '文档'], task: 'task-001', created: '2026-12-07T01:00:00.000Z', body: '正文甲' },
        { id: '2026-12-07-b', title: '标题乙', summary: '摘要乙', tags: [], task: 'task-002', created: '2026-12-07T02:00:00.000Z', body: '' },
      ],
    })
    assert.match(text, /- 节点数：2/)
    assert.match(text, /- 涉及任务：2/)
    assert.match(text, /- \[2026-12-07-a\] 标题甲 — 摘要甲 \(验收, 文档\)/)
    assert.match(text, /### 标题甲/)
    assert.match(text, /> 摘要甲/)
    assert.match(text, /正文甲/)
    assert.match(text, /- 标签：—/, 'an untagged node says so')
    assert.match(text, /（无正文）/, 'an empty body says so')
  })

  test('nodes of one task count as one task', () => {
    const text = renderExport({
      nodes: [
        { id: 'a', title: '甲', task: 'task-001' },
        { id: 'b', title: '乙', task: 'task-001' },
      ],
    })
    assert.match(text, /- 涉及任务：1/)
  })
})

describe('injectText 的 excludeRoamLedger：漫游采集节点不进注入目录', () => {
  test('默认不过滤；开启后漫游台账节点退出目录但仍可检索', async () => {
    const { root } = await makeRepo()
    await writeNode(root, {
      title: '某条真知识',
      summary: '这是正经蒸馏出来的结论',
      tags: ['知识'],
      body: '正文',
    }, 'task-001')
    await writeNode(root, {
      title: 'CSDN 抓站文章',
      summary: '某某教程（外部网页漫游采集，来源 https://blog.csdn.net/x）',
      tags: ['漫游'],
      body: '正文',
    }, 'roam')
    await buildIndex(root)

    // compact 目录只显示 id + 摘要：用摘要词断言（标题会被 slug 化省略）。
    const plain = await injectText(root, 2000, { compact: true, slim: false })
    assert.match(plain, /正经蒸馏出来的结论/)
    assert.match(plain, /某某教程/)

    const filtered = await injectText(root, 2000, { compact: true, slim: false, excludeRoamLedger: true })
    assert.match(filtered, /正经蒸馏出来的结论/, '真知识仍在目录')
    assert.doesNotMatch(filtered, /某某教程/, '漫游台账节点退出注入目录')

    const hits = await search(root, 'CSDN')
    assert.ok(hits.length >= 1, '检索仍然可召回')
  })
})
