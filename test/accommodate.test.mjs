/**
 * 顺应（矛盾裁决）：两条相反的话不能同时进上下文。
 *
 * 这套判据刻意保守——误判成矛盾会把两条正确经验都关掉，比漏判更贵。
 * 所以这里既测"该抓的抓住"，也测"互补的两条不要抓"。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { findConflicts, polarityOf, resolveConflict, scanConflicts, subjectTokens, withConflictFlag, withoutConflictFlag } from '../host/accommodate.js'
import { injectText, loadIndex, search, writeNode } from '../host/memory.js'
import { authorizeProject } from '../host/project.js'
import { cleanupAll, isolateHome, makeRepo } from './helpers.mjs'

after(cleanupAll)

describe('极性判定', () => {
  test('否定词不会被里面的肯定词抵消', () => {
    assert.equal(polarityOf('跑测试不要用 bash'), -1, '「不要」里的「要」不该算成主张')
    assert.equal(polarityOf('跑测试要用 pwsh'), 1)
    assert.equal(polarityOf('跑测试用 pwsh'), 0, '没有态度就不算')
    assert.equal(polarityOf('不要用 bash，必须用 pwsh'), 0, '两边都有态度 = 说不清，不参与裁决')
  })

  test('主语词元会剔掉态度词', () => {
    const tokens = subjectTokens('跑测试不要用 bash')
    assert.ok(!tokens.includes('不要'))
    assert.ok(tokens.includes('跑测') || tokens.includes('测试'))
  })
})

describe('冲突检测：抓真矛盾，不抓互补', () => {
  const entry = (title, summary = '') => ({ id: 'new', title, summary, tags: ['x'] })

  test('同一件事、相反说法 → 命中', () => {
    const hits = findConflicts(entry('Windows 下跑测试要用 pwsh'), [
      { id: 'old', title: 'Windows 下跑测试不要用 pwsh', summary: '' },
    ])
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, 'old')
    assert.ok(hits[0].score >= 0.6)
    assert.ok(hits[0].shared.length >= 2, '能说清"它们说的是同一件事"')
  })

  test('「用 A」和「别用 B」不是矛盾，是两条互补经验', () => {
    const hits = findConflicts(entry('Windows 下跑测试要用 pwsh'), [
      { id: 'old', title: 'Windows 下跑测试不要用 bash', summary: '' },
    ])
    assert.deepEqual(hits, [])
  })

  test('标题差得远就不算同一件事', () => {
    const hits = findConflicts(entry('打包要 windeployqt'), [
      { id: 'old', title: '跑测试不要用 bash', summary: '' },
    ])
    assert.deepEqual(hits, [])
  })

  test('已经被取代的节点不再参与', () => {
    const hits = findConflicts(entry('Windows 下跑测试要用 pwsh'), [
      { id: 'old', title: 'Windows 下跑测试不要用 pwsh', superseded: 'x' },
    ])
    assert.deepEqual(hits, [])
  })
})

describe('frontmatter 标记', () => {
  test('conflict 是并集，不覆盖已有；清标记只动头部', () => {
    const text = '---\nid: a\ntitle: A\nconflict: b\n---\n\n# A\n\n正文\n'
    const next = withConflictFlag(text, ['c'])
    assert.match(next, /conflict: b, c/)
    assert.ok(next.endsWith('\n# A\n\n正文\n'))
    assert.equal(withConflictFlag(next, ['c']), next, '重复加同一个 id 不再变')
    assert.ok(!/conflict/.test(withoutConflictFlag(next)))
  })
})

describe('端到端：矛盾两边都撤出注入目录，裁决后只留结论', () => {
  async function seed() {
    await isolateHome()
    const { root } = await makeRepo({ name: 'accommodate' })
    await authorizeProject(root)
    const a = await writeNode(root, { title: 'Windows 下跑测试要用 pwsh', summary: '走 pwsh', body: '走 pwsh\n', tags: ['windows'] }, 'task-1')
    return { root, a }
  }

  test('标记后两条都不进目录、都还能检索；supersede 之后只留结论', async () => {
    const { root, a } = await seed()
    const b = await writeNode(root, { title: 'Windows 下跑测试不要用 pwsh', summary: '别用 pwsh', body: '别用 pwsh\n', tags: ['windows'] }, 'task-2')

    const { markConflict } = await import('../host/accommodate.js')
    const { buildIndex } = await import('../host/memory.js')
    await markConflict(root, b.id, [a.id])
    await markConflict(root, a.id, [b.id])
    await buildIndex(root, { force: true })

    const injected = await injectText(root, 2000, { compact: true })
    assert.ok(!injected.includes(`[${a.id}]`), '旧的撤出目录')
    assert.ok(!injected.includes(`[${b.id}]`), '新的也撤出目录')
    const hits = await search(root, '跑测试 pwsh', 10)
    assert.ok(hits.some((hit) => hit.id === a.id), '矛盾节点仍可检索')
    assert.ok(hits.find((hit) => hit.id === a.id)?.conflicted, '命中结果标了 conflicted')

    const pairs = await scanConflicts(root)
    assert.equal(pairs.count, 1, '一对只报一次')

    const resolved = await resolveConflict(root, { id: b.id, other: a.id, decision: 'supersede' })
    assert.equal(resolved.ok, true)
    const after = await loadIndex(root)
    const old = after.find((entry) => entry.id === a.id)
    assert.equal(old.superseded, b.id, '旧的被取代')
    assert.deepEqual(old.conflict, [], '旧的 conflict 清掉了')
    const fresh = after.find((entry) => entry.id === b.id)
    assert.deepEqual(fresh.conflict, [], '新的 conflict 清掉了')

    const injectedAgain = await injectText(root, 2000, { compact: true })
    assert.ok(injectedAgain.includes(`[${b.id}]`), '裁决后结论回到目录')
    assert.ok(!injectedAgain.includes(`[${a.id}]`), '被取代的不回目录')
  })

  test('coexist：确认是两件事，两条都回到目录', async () => {
    const { root, a } = await seed()
    const b = await writeNode(root, { title: 'Windows 下跑测试不要用 pwsh', summary: '别用 pwsh', body: '别用 pwsh\n', tags: ['windows'] }, 'task-2')
    const { markConflict } = await import('../host/accommodate.js')
    const { buildIndex } = await import('../host/memory.js')
    await markConflict(root, b.id, [a.id])
    await markConflict(root, a.id, [b.id])
    await buildIndex(root, { force: true })

    await resolveConflict(root, { id: b.id, other: a.id, decision: 'coexist' })
    const injected = await injectText(root, 2000, { compact: true })
    assert.ok(injected.includes(`[${a.id}]`))
    assert.ok(injected.includes(`[${b.id}]`))
  })
})
