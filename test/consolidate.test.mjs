/**
 * 巩固（再蒸馏）与盲区：记忆要越用越少、越用越准。
 *
 * 这里测的是「节点数下降」而不是「节点被打了分」——后者只让记忆变大。
 * 关键约束是**只能压缩不能发明**：机械重写产出的每一行都必须能在输入里找到出处。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { blindSpotLine, blindSpots, buildConsolidatePrompt, firstParagraph, jaccard, mechanicalBody, paragraphsOverlap, planConsolidation, runConsolidate, titleTokens, verifyRewrite, withSupersededFlag } from '../host/consolidate.js'
import { injectText, loadIndex, readNodeBody, search, writeNode } from '../host/memory.js'
import { authorizeProject } from '../host/project.js'
import { cleanupAll, isolateHome, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

const node = (id, title, tags, extra = {}) => ({ id, title, tags, summary: `${title} 的摘要`, created: extra.created ?? '2026-12-10T00:00:00.000Z', ...extra })

describe('分组：确定性，不猜语义', () => {
  test('同 tag 下标题相近才成组，不同 tag 不串', () => {
    const nodes = [
      node('a', 'Windows 下跑测试用 pwsh', ['windows']),
      node('b', 'Windows 跑测试不要用 bash', ['windows']),
      node('c', 'Windows 打包要 windeployqt', ['windows']),
      node('d', 'Windows 下跑测试用 pwsh 的坑', ['windows', 'test']),
      node('e', '并发控制用信号量', ['并发']),
    ]
    const groups = planConsolidation(nodes, { minGroup: 3, threshold: 0.5 })
    const ids = groups.flatMap((group) => group.ids).sort()
    assert.ok(ids.includes('a'), 'a 与 b/d 标题相近')
    assert.ok(ids.includes('d'), 'd 与 a 标题相近')
    assert.ok(!ids.includes('c'), '打包那条标题不相似，不并')
    assert.ok(!ids.includes('e'), '另一个 tag 不参与')
    assert.equal(groups.length, 1, '只有一个合并组')
  })

  test('tag 里节点少于 minGroup 就不动它', () => {
    const nodes = [node('a', '同一个坑 A', ['x']), node('b', '同一个坑 B', ['x'])]
    assert.deepEqual(planConsolidation(nodes, { minGroup: 3 }), [])
  })

  test('已经被取代的节点不再参与分组', () => {
    const nodes = [
      node('a', '同一条经验 A', ['x']),
      node('b', '同一条经验 B', ['x']),
      node('c', '同一条经验 C', ['x']),
      node('d', '同一条经验 D', ['x'], { superseded: 'a' }),
    ]
    const groups = planConsolidation(nodes, { minGroup: 3, threshold: 0.35 })
    assert.equal(groups.flatMap((group) => group.ids).includes('d'), false)
  })

  test('jaccard / titleTokens 的基本性质', () => {
    assert.equal(jaccard(['a'], ['a']), 1)
    assert.equal(jaccard(['a'], ['b']), 0)
    assert.equal(jaccard([], ['a']), 0)
    assert.deepEqual(titleTokens('2026-12-10-Windows 下跑测试'), titleTokens('Windows 下跑测试'))
  })
})

describe('机械重写：只能压缩，不能发明', () => {
  test('每一行都能在输入里找到出处', () => {
    const entries = [
      { id: 'a', title: 'A', summary: '用 pwsh 跑测试' },
      { id: 'b', title: 'B', summary: '别用 bash 跑测试' },
    ]
    const bodies = ['npm test 走 pwsh\n这一行在两条记忆里都出现过\n', '这一行在两条记忆里都出现过\nbash 在 Windows 上会报错\n']
    const body = mechanicalBody({ entries, bodies })
    const inputs = [entries.map((entry) => entry.summary).join('\n'), ...bodies].join('\n')
    for (const raw of body.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('##')) continue
      const text = line.replace(/^- /, '').replace(/^`[^`]+`（.*）$/, '')
      assert.ok(inputs.includes(text), `凭空多了一行：${text}`)
    }
    assert.match(body, /## 结论/)
    assert.match(body, /## 证据/)
    assert.match(body, /## 反例与失效条件/)
    assert.match(body, /## 出处/)
    assert.equal(body.split('这一行在两条记忆里都出现过').length - 1, 1, '重复行只留一次')
  })

  test('frontmatter 打 superseded 标记时正文一个字节不改', () => {
    const text = '---\nid: a\ntitle: A\ntags: x\n---\n\n# A\n\n正文第一行\n正文第二行\n'
    const next = withSupersededFlag(text, { superseded: 'new-1' })
    assert.match(next, /superseded: new-1/)
    assert.ok(next.endsWith('\n# A\n\n正文第一行\n正文第二行\n'), '正文原样保留')
    assert.equal(withSupersededFlag(next, { superseded: 'new-2' }).match(/superseded:/g).length, 1, '不重复写')
  })
})

describe('runConsolidate：节点数应该下降', () => {
  async function seed() {
    await isolateHome()
    const { root } = await makeRepo({ name: 'consolidate' })
    await authorizeProject(root)
    await writeNode(root, { title: 'Windows 下跑测试要用 pwsh', summary: 'npm test 走 pwsh', body: 'npm test 走 pwsh\n', tags: ['windows', 'test'] }, 'task-1')
    await writeNode(root, { title: 'Windows 下跑测试不要用 bash', summary: 'bash 会报错', body: 'bash 在 Windows 上会报错\n', tags: ['windows', 'test'] }, 'task-2')
    await writeNode(root, { title: 'Windows 下跑测试的坑', summary: '路径要用反斜杠', body: '路径要用反斜杠\n', tags: ['windows', 'test'] }, 'task-3')
    return { root }
  }

  test('默认只报告，不动盘', async () => {
    const { root } = await seed()
    const before = await loadIndex(root)
    const report = await runConsolidate(root, {})
    assert.equal(report.applied, false)
    assert.ok(report.groups.length >= 1, '有可合并的组')
    assert.equal((await loadIndex(root)).length, before.length, '节点数没变')
  })

  test('apply 之后：新节点带来源、旧节点标 superseded、目录不再列旧的', async () => {
    const { root } = await seed()
    const report = await runConsolidate(root, { apply: true, threshold: 0.35 })
    assert.equal(report.applied, true)
    assert.ok(report.merged.length >= 1)
    const after = await loadIndex(root)
    const fresh = after.find((entry) => (entry.consolidatedFrom ?? []).length)
    assert.ok(fresh, '合并出来的新节点在索引里')
    assert.equal(fresh.consolidatedFrom.length, 3, '记录了三个来源')
    const old = after.filter((entry) => String(entry.superseded ?? '').trim())
    assert.equal(old.length, 3, '三个旧节点都标了 superseded')
    assert.ok(old.every((entry) => entry.superseded === fresh.id))
    assert.equal(report.live, 1, '现行结论只剩一条')

    const injected = await injectText(root, 2000, { compact: true })
    const listed = injected.split('\n').filter((line) => line.startsWith('- ['))
    assert.equal(listed.length, 1, '目录里只剩现行结论一条')
    assert.ok(listed[0].startsWith(`- [${fresh.id}]`), '列的是合并出来的新节点')
    for (const entry of old) assert.ok(!injected.includes(`[${entry.id}]`), '被取代的节点不进注入目录')

    // 默认检索只回现行大点，提高检索效率、省注入 token；
    // 旧小点仍留在磁盘与索引里，superseded=true 可追溯。
    const hits = await search(root, 'Windows 跑测试', 10)
    assert.ok(hits.some((hit) => hit.id === fresh.id), '现行大点可被检索')
    assert.equal(hits.some((hit) => hit.id === old[0].id), false, '默认检索不回旧小点')
    const traceable = await search(root, 'Windows 跑测试', 10, { superseded: true })
    assert.ok(traceable.some((hit) => hit.id === old[0].id), '旧节点仍可检索（可追溯）')
    const freshHit = traceable.find((hit) => hit.id === fresh.id)
    const oldHit = traceable.find((hit) => hit.id === old[0].id)
    if (freshHit && oldHit) assert.ok(freshHit.score > oldHit.score, '现行结论排在旧结论前')
  })

  test('合并出来的正文能溯源到旧节点', async () => {
    const { root } = await seed()
    const report = await runConsolidate(root, { apply: true, threshold: 0.35 })
    const fresh = await loadIndex(root).then((list) => list.find((entry) => entry.id === report.merged[0].id))
    const body = await readNodeBody(root, fresh)
    assert.match(body, /bash 在 Windows 上会报错/)
    assert.match(body, /## 出处/)
    for (const id of fresh.consolidatedFrom) assert.ok(body.includes(id), `出处里有 ${id}`)
    const raw = await read(path.join(root, '.pdsh', 'nodes', `${fresh.id}.md`))
    assert.match(raw, /consolidatedFrom:/)
  })
})

describe('首段判据：标题不像但说的是同一件事', () => {
  test('firstParagraph 跳过标题行、取第一段', () => {
    const body = '\n# 标题\n\n先用 pwsh 跑 npm test，再决定要不要改。\n\n第二段不该被取到\n'
    assert.equal(firstParagraph(body), '先用 pwsh 跑 npm test，再决定要不要改。')
    assert.equal(firstParagraph('# 只有标题\n'), '')
    assert.equal(firstParagraph(''), '')
  })

  test('归一后互相包含才算，短首段不算', () => {
    const a = 'npm test 走 pwsh，因为 cmd 会剥引号。'
    const b = 'npm test 走 pwsh,因为 cmd 会剥引号' // 标点不同，归一后相同
    assert.equal(paragraphsOverlap(a, b), true)
    assert.equal(paragraphsOverlap('结论：可以', '结论：可以'), false, '太短的句子不算')
    assert.equal(paragraphsOverlap(a, '完全是另一件事的正文内容'), false)
  })

  test('标题不像、首段相同 → 也能成组（bodies 给了才判）', () => {
    const nodes = [
      node('a', '跑测试的姿势', ['x']),
      node('b', 'cmd 会剥引号', ['x']),
      node('c', '完全无关的一条', ['x']),
    ]
    const bodies = new Map([
      ['a', '# A\n\nnpm test 走 pwsh，因为 cmd 会剥引号。\n'],
      ['b', '# B\n\nnpm test 走 pwsh，因为 cmd 会剥引号\n'],
      ['c', '# C\n\nwindeployqt 要指定 release 目录\n'],
    ])
    const withBodies = planConsolidation(nodes, { minGroup: 3, threshold: 0.5, bodies })
    assert.deepEqual(withBodies.flatMap((group) => group.ids).sort(), ['a', 'b'], '首段相同的两条成组，无关的不并')
    const withoutBodies = planConsolidation(nodes, { minGroup: 3, threshold: 0.5 })
    assert.deepEqual(withoutBodies, [], '不给 bodies 就只按标题判，不误合并')
  })
})

describe('语义重写：产出必须过逐行回查', () => {
  const entries = [
    { id: 'a', title: 'Windows 下跑测试要用 pwsh', summary: 'npm test 走 pwsh' },
    { id: 'b', title: 'Windows 下跑测试不要用 bash', summary: 'bash 会报错' },
  ]
  const bodies = ['npm test 走 pwsh', 'bash 在 Windows 上会报错']

  test('压缩过得了，发明过不了', () => {
    const compressed = '## 结论\n- Windows 下跑测试要用 pwsh，不要用 bash\n## 证据\n- npm test 走 pwsh\n- bash 在 Windows 上会报错'
    const good = verifyRewrite(compressed, { entries, bodies })
    assert.equal(good.ok, true, JSON.stringify(good))
    assert.equal(good.stray.length, 0)

    const invented = '## 结论\n- Windows 下跑测试要用 pwsh\n## 证据\n- 建议升级到 Node 22 并用 pnpm 安装依赖'
    const bad = verifyRewrite(invented, { entries, bodies })
    assert.equal(bad.ok, false, '凭空多出的结论必须被拦下')
    assert.ok(bad.stray.some((item) => item.line.includes('Node 22')), '指出是哪一行越界了')
  })

  test('空产出不算通过', () => {
    assert.equal(verifyRewrite('', { entries, bodies }).ok, false)
    assert.equal(verifyRewrite('## 结论\n', { entries, bodies }).reason, 'empty')
  })

  test('提示词里写死了「只能压缩」', () => {
    const prompt = buildConsolidatePrompt({ entries, bodies })
    assert.match(prompt.system, /只能压缩，不能发明/)
    assert.match(prompt.messages[0].content[0].text, /【a】/)
    assert.match(prompt.messages[0].content[0].text, /【b】/)
  })
})

describe('runConsolidate 的语义路径', () => {
  async function seed() {
    await isolateHome()
    const { root } = await makeRepo({ name: 'consolidate-semantic' })
    await authorizeProject(root)
    await writeNode(root, { title: 'Windows 下跑测试要用 pwsh', summary: 'npm test 走 pwsh', body: 'npm test 走 pwsh\n', tags: ['windows', 'test'] }, 'task-1')
    await writeNode(root, { title: 'Windows 下跑测试不要用 bash', summary: 'bash 会报错', body: 'bash 在 Windows 上会报错\n', tags: ['windows', 'test'] }, 'task-2')
    await writeNode(root, { title: 'Windows 下跑测试的坑', summary: '路径要用反斜杠', body: '路径要用反斜杠\n', tags: ['windows', 'test'] }, 'task-3')
    return { root }
  }

  test('重写通过 → 用语义正文，并补上出处', async () => {
    const { root } = await seed()
    const rewrite = async ({ entries }) => `## 结论\n- ${entries.map((entry) => entry.summary).join('；')}`
    const report = await runConsolidate(root, { apply: true, threshold: 0.35, rewrite })
    const fresh = await loadIndex(root).then((list) => list.find((entry) => entry.id === report.merged[0].id))
    const body = await readNodeBody(root, fresh)
    assert.match(body, /## 结论/)
    assert.match(body, /## 出处/, '语义路径也要补出处脚注')
    for (const id of fresh.consolidatedFrom) assert.ok(body.includes(id), `出处里有 ${id}`)
    assert.ok(report.merged[0].semantic?.coverage > 0, '报告里记了覆盖率')
  })

  test('重写发明了东西 → 退回机械路径，节点照合并且不丢证据', async () => {
    const { root } = await seed()
    const rewrite = async () => '## 结论\n- 建议升级到 Node 22 并用 pnpm 安装依赖'
    const report = await runConsolidate(root, { apply: true, threshold: 0.35, rewrite })
    const fresh = await loadIndex(root).then((list) => list.find((entry) => entry.id === report.merged[0].id))
    const body = await readNodeBody(root, fresh)
    assert.equal(report.merged[0].semantic?.rejected, 'stray-lines')
    assert.doesNotMatch(body, /Node 22/, '发明的那句不能落盘')
    assert.match(body, /bash 在 Windows 上会报错/, '机械路径的证据还在')
  })

  test('重写抛错 → 也退回机械路径，不中断合并', async () => {
    const { root } = await seed()
    const rewrite = async () => {
      throw new Error('llm service unavailable')
    }
    const report = await runConsolidate(root, { apply: true, threshold: 0.35, rewrite })
    assert.equal(report.applied, true)
    assert.equal(report.merged[0].semantic?.rejected, 'error')
    const fresh = await loadIndex(root).then((list) => list.find((entry) => entry.id === report.merged[0].id))
    assert.match(await readNodeBody(root, fresh), /## 出处/)
  })
})

describe('盲区：知道自己不知道', () => {
  const now = Date.parse('2026-12-13T00:00:00.000Z')

  test('thin / gap / cold 三种都认，且空的时候不占预算', () => {
    const nodes = [
      node('a', '只有一条的经验', ['thin-tag'], { created: '2026-12-10T00:00:00.000Z' }),
      node('b', '被推翻的结论', ['gap-tag'], { created: '2026-12-01T00:00:00.000Z', superseded: 'x' }),
      node('c', '老经验一', ['cold-tag'], { created: '2026-06-01T00:00:00.000Z' }),
      node('d', '老经验二', ['cold-tag'], { created: '2026-06-02T00:00:00.000Z' }),
    ]
    const spots = blindSpots(nodes, { now, staleDays: 90 })
    const kinds = Object.fromEntries(spots.map((spot) => [spot.tag, spot.kind]))
    assert.equal(kinds['thin-tag'], 'thin')
    assert.equal(kinds['gap-tag'], 'gap')
    assert.equal(kinds['cold-tag'], 'cold')
    assert.match(blindSpotLine(spots), /盲区/)
    assert.equal(blindSpotLine([]), '', '没有盲区就是空字符串')
  })

  test('单条但有证据/出处，不算 thin；没 body 才误报', () => {
    const strong = node('strong', '扎实经验', ['solid-tag'], { created: '2026-12-12T00:00:00.000Z' })
    const weak = node('weak', '空经验', ['weak-tag'], { created: '2026-12-12T00:00:00.000Z' })
    const bodies = new Map([
      ['strong', '# 扎实经验\n\n结论：这样修。\n\n## 证据\n实测可复现。\n\n## 出处\nhost/x.js'],
      ['weak', '# 空经验'],
    ])
    const opts = { now, staleDays: 90, bodies: (n) => bodies.get(n.id) ?? '' }
    const kinds = Object.fromEntries(blindSpots([strong, weak], opts).map((s) => [s.tag, s.kind]))
    assert.equal(kinds['solid-tag'], undefined, '有证据的单条不是盲区')
    assert.equal(kinds['weak-tag'], 'thin', '没证据的单条仍是盲区')
    assert.match(blindSpotLine(blindSpots([weak], opts)), /只有 1 条且缺证据/)
  })

  test('consolidatedFrom 视为有证据，即使没读正文', () => {
    const merged = node('merged', '合并来的结论', ['merged-tag'], { consolidatedFrom: ['old-a', 'old-b'] })
    const kinds = Object.fromEntries(blindSpots([merged], { now }).map((s) => [s.tag, s.kind]))
    assert.equal(kinds['merged-tag'], undefined, '合并节点带来源，不算 thin')
  })
})
