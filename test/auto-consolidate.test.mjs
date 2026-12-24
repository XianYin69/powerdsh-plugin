/**
 * 记忆节点自动合并：把关联小点再蒸馏成大点。
 *
 * 验收的是「检索效率 + token 下降」而不是给节点打分：
 *   - 主题相关的小点能聚成组，不要求同 tag、不要求标题字面相似；
 *   - 无关节点、流程台账、矛盾节点不并；
 *   - 合并后现行节点数下降，正文每句都能溯源，旧节点 superseded 仍可追溯；
 *   - 默认检索只回现行大点；语义重写过不了逐行回查就退回机械路径。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  bigPointBody, buildBigPointPrompt, buildTopicVectors, isKnowledgeNode,
  LEDGER_TITLE_RE, parseBigPoint, planAutoConsolidation, runAutoConsolidate,
  verifyBigPoint,
} from '../host/auto-consolidate.js'
import { DEFAULT_CONFIG } from '../host/core.js'
import { buildIndex, injectText, loadIndex, readNodeBody, search, writeNode } from '../host/memory.js'
import { authorizeProject } from '../host/project.js'
import { cleanupAll, isolateHome, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

const node = (id, title, tags, summary, extra = {}) => ({
  id, title, tags, summary: summary ?? `${title} 的摘要`,
  created: extra.created ?? '2026-12-10T00:00:00.000Z', ...extra,
})

async function seed() {
  await isolateHome()
  const { root } = await makeRepo({ name: 'auto-consolidate' })
  await authorizeProject(root)
  // 三条不同标题、不同 tag 的 npm 发布小点
  await writeNode(root, node('npm-a', 'npm publish 异步发布：202 后 registry 延迟',
    ['npm', '踩坑'], 'PUT 返回 202 后版本元数据延迟刷新，期间查不到新版不能重发',
    { body: 'npm publish 对 registry 是异步的：PUT 返回 202（已入队）。\n同版本重发会 409。' }), 'task-1')
  await writeNode(root, node('npm-b', 'npm 发布后 registry 短暂查不到，勿重发',
    ['发布'], '查询 registry 需等几十秒；重发同版本报 409',
    { body: 'registry 需等几十秒才可见；重发同版本会 409。' }), 'task-2')
  await writeNode(root, node('npm-c', 'npm publish 成功但 registry 延迟可见',
    ['npm', 'publish'], '202 入队后几十秒才刷新元数据',
    { body: 'npm publish 是异步入队，注册表延迟可见。' }), 'task-3')
  // 完全不同的主题
  await writeNode(root, node('other-a', 'KDE Wayland 焦点抢占防护',
    ['桌面'], '后台 activate 会被焦点抢占防护拦下',
    { body: 'KDE Wayland 下后台 activate 会被拦。' }), 'task-4')
  return { root }
}

describe('默认配置与候选过滤', () => {
  test('自动合并是记忆内建开关，默认开且零模型调用', () => {
    assert.equal(DEFAULT_CONFIG.autoConsolidate, true)
    assert.equal(DEFAULT_CONFIG.autoConsolidateUseModel, false)
    assert.equal(DEFAULT_CONFIG.autoConsolidateMinGroup, 3)
  })

  test('流程台账、superseded、conflict、stale、空摘要都不进候选池', () => {
    assert.equal(LEDGER_TITLE_RE.test('工单：T-1'), true)
    assert.equal(LEDGER_TITLE_RE.test('压缩检查点 task-008'), true)
    assert.equal(LEDGER_TITLE_RE.test('中途蒸馏：第 3 轮'), true)
    assert.equal(LEDGER_TITLE_RE.test('反思：DONE'), true)
    assert.equal(isKnowledgeNode(node('x', '正常知识', ['t'], '有摘要')), true)
    assert.equal(isKnowledgeNode(node('x', '工单：T-1', ['t'], '有摘要')), false)
    assert.equal(isKnowledgeNode(node('x', '正常知识', ['t'], '外部网页漫游采集，来自 blog')), false)
    assert.equal(isKnowledgeNode(node('x', '正常知识', ['t'], '有摘要', { superseded: 'y' })), false)
    assert.equal(isKnowledgeNode(node('x', '正常知识', ['t'], '有摘要', { conflict: ['y'] })), false)
    assert.equal(isKnowledgeNode(node('x', '正常知识', ['t'], '有摘要', { stale: 'true' })), false)
    assert.equal(isKnowledgeNode(node('x', '正常知识', ['t'], '')), false)
  })
})

describe('planAutoConsolidation：关联小点聚成大点', () => {
  test('同主题不同 tag、不同标题也能聚成组，无关主题不串', async () => {
    const { root } = await seed()
    const nodes = await loadIndex(root)
    const vectors = buildTopicVectors(nodes)
    assert.equal(vectors.vectors.length, nodes.length)
    const groups = planAutoConsolidation(nodes, { threshold: 0.15, minShared: 2, minGroup: 3 })
    assert.equal(groups.length, 1, '只出现 npm 发布这一组')
    assert.deepEqual(groups[0].ids.sort(), ['npm-a', 'npm-b', 'npm-c'])
    assert.equal(groups[0].ids.includes('other-a'), false)
  })

  test('不足 minGroup 或全是台账时不合并', () => {
    const ledger = [
      node('a', '工单：T-1', ['工单'], ''),
      node('b', '工单：T-2', ['工单'], ''),
      node('c', '工单：T-3', ['工单'], ''),
    ]
    assert.deepEqual(planAutoConsolidation(ledger, { minGroup: 3 }), [])
    assert.deepEqual(planAutoConsolidation([ledger[0]], { minGroup: 2 }), [])
  })

  test('矛盾的一对不合并（留给 accommodation 裁决）', () => {
    const pair = [
      node('a', 'Windows 下跑测试要用 pwsh', ['windows'], 'npm test 走 pwsh'),
      node('b', 'Windows 下跑测试不要用 pwsh', ['windows'], 'npm test 别走 pwsh'),
      node('c', 'Windows 下跑测试要用 pwsh', ['windows'], 'npm test 走 pwsh'),
    ]
    const groups = planAutoConsolidation(pair, { minGroup: 2, minShared: 1, threshold: 0.1 })
    assert.equal(groups.some((g) => g.ids.includes('a') && g.ids.includes('b')), false)
  })
})

describe('大点内容：只能压缩，不能发明', () => {
  const entries = [
    { id: 'a', title: 'npm publish 异步发布', summary: 'PUT 202 后元数据延迟' },
    { id: 'b', title: 'registry 延迟勿重发', summary: '同版本重发报 409' },
  ]
  const bodies = ['npm publish 对 registry 是异步的：PUT 返回 202。\n同版本重发会 409。', '同版本重发会 409。\nregistry 需等几十秒。']

  test('机械大点逐行溯源，重复证据只留一次，带出处', () => {
    const text = bigPointBody({ entries, bodies })
    const corpus = [entries.map((e) => e.summary).join('\n'), ...bodies].join('\n')
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('##')) continue
      const content = line.replace(/^- /, '').replace(/^`[^`]+`（.*）$/, '')
      assert.ok(corpus.includes(content), `凭空多了一行：${content}`)
    }
    assert.equal(text.split('同版本重发会 409。').length - 1, 1)
    assert.match(text, /## 结论/)
    assert.match(text, /## 证据/)
    assert.match(text, /## 出处/)
    for (const id of ['a', 'b']) assert.ok(text.includes(id))
  })

  test('语义大点的提示词写死「只能压缩」，产出过不了回查就退回机械', () => {
    const prompt = buildBigPointPrompt({ entries, bodies })
    assert.match(prompt.system, /只能压缩，不能发明/)
    assert.match(prompt.messages[0].content[0].text, /【a】/)

    const parsed = parseBigPoint('```json\n{"title":"npm 发布异步延迟","summary":"202 入队后勿重发","body":"## 结论\\n- PUT 返回 202 后元数据延迟，同版本重发报 409"}\n```')
    assert.equal(parsed.title, 'npm 发布异步延迟')
    // 标题/摘要是归并出的主题表述，逐行回查只查正文：正文里的每句都要有来源。
    const good = verifyBigPoint(parsed.body, { entries, bodies })
    assert.equal(good.ok, true, JSON.stringify(good))
    const invented = '## 结论\n- 建议升级到 Node 22 并用 pnpm 重新发包'
    assert.equal(verifyBigPoint(invented, { entries, bodies }).ok, false)
    assert.equal(parseBigPoint('不是 JSON'), null)
  })
})

describe('runAutoConsolidate：节点数下降、检索只回大点', () => {
  test('默认只报告，apply 后旧小点 superseded、注入目录与检索只回大点', async () => {
    const { root } = await seed()
    const before = await loadIndex(root)
    const dry = await runAutoConsolidate(root, {})
    assert.equal(dry.applied, false)
    assert.equal(dry.groups.length, 1)
    assert.equal((await loadIndex(root)).length, before.length)

    const report = await runAutoConsolidate(root, { apply: true, minGroup: 3 })
    assert.equal(report.applied, true)
    assert.equal(report.merged.length, 1)
    assert.equal(report.mergedNodes, 3)
    assert.equal(report.live, 2, '一条 npm 大点 + 一条无关主题')
    assert.equal(report.liveReduced, 2, '3 条小点压成 1 条大点，现行节点少 2 条')

    const after = await loadIndex(root)
    const big = after.find((entry) => (entry.consolidatedFrom ?? []).length === 3)
    assert.ok(big, '大点记录了三个来源')
    const olds = after.filter((entry) => String(entry.superseded ?? '').trim() === big.id)
    assert.equal(olds.length, 3)
    const body = await readNodeBody(root, big)
    assert.match(body, /同版本重发会 409/)
    assert.match(body, /## 出处/)
    for (const id of big.consolidatedFrom) assert.ok(body.includes(id), `出处含 ${id}`)
    const raw = await read(path.join(root, '.pdsh', 'nodes', `${big.id}.md`))
    assert.match(raw, /consolidatedFrom:/)

    const injected = await injectText(root, 2000, { compact: true })
    assert.ok(injected.includes(`[${big.id}]`))
    for (const old of olds) assert.equal(injected.includes(`[${old.id}]`), false, '旧小点不进注入目录')

    const hits = await search(root, 'npm publish', 10)
    assert.equal(hits.some((hit) => oldSuperseded(olds, hit.id)), false, '默认检索不回旧小点')
    assert.ok(hits.some((hit) => hit.id === big.id), '默认检索回大点')
    const traceable = await search(root, 'npm publish', 10, { superseded: true })
    assert.ok(traceable.some((hit) => hit.id === olds[0].id), 'superseded=true 仍可追溯旧小点')
    await buildIndex(root, { force: true })
  })

  test('语义重写过不了回查时退回机械路径，合并照做不丢证据', async () => {
    const { root } = await seed()
    const rewrite = async () => '## 结论\n- 建议升级到 Node 22 并用 pnpm 重新发包'
    const report = await runAutoConsolidate(root, { apply: true, minGroup: 3, rewrite })
    assert.equal(report.merged.length, 1)
    assert.equal(report.merged[0].semantic.rejected, 'stray-lines')
    const big = (await loadIndex(root)).find((entry) => (entry.consolidatedFrom ?? []).length === 3)
    const body = await readNodeBody(root, big)
    assert.doesNotMatch(body, /Node 22/)
    assert.match(body, /同版本重发会 409/)
  })
})

function oldSuperseded(olds, id) {
  return olds.some((old) => old.id === id)
}
