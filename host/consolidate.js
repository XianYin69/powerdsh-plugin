/**
 * 巩固（consolidation）：把同一主题的若干条记忆**重写成一条**，让节点数下降。
 *
 * 为什么不是"给节点加置信度"：那只会让记忆更大。人类记住的不是"每条经验的可信度
 * 分数"，而是把重复的经历压成一条规则，并让被推翻的旧结论退场。这个模块做两件事：
 *
 *   1) 再蒸馏：同一 tag 下标题相近（词元 Jaccard ≥ 阈值）的节点合并成一条，
 *      按「结论 / 证据 / 反例 / 出处」重排；旧节点不删，标 `superseded: <新 id>`，
 *      检索仍可召回，但不再注入目录。
 *   2) 自知：`blindSpots()` 算出"这个项目哪些方面记性不牢"（只有一条、长期无新证据、
 *      旧结论被推翻后没有替代），给注入段用。
 *
 * 硬约束：**只能压缩，不能发明**。机械路径产出的每一行都必须能在输入里找到出处，
 * 找不到就不写——宁可少合并，也不要合并出一条没人说过的话。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { nowIso, slug } from './core.js'
import { buildIndex, loadIndex, readNodeBody, writeNode } from './memory.js'
import { jaccard, titleTokens } from './similarity.js'

// 兼容旧的导入点（测试与 accommodate 都从这里拿过），实现放在 similarity.js。
export { jaccard, titleTokens }

/**
 * 分组计划（确定性，不看正文语义）。
 *
 * 规则：同一个 tag 下至少 `minGroup` 条才算"堆积"；组内按标题词元 Jaccard ≥ 阈值
 * 贪心聚类，2 条以上成一个合并组。一个节点只进一个组，先到先得（大 tag 优先）。
 *
 * @param {Array<object>} nodes 索引条目
 * @returns {Array<{tag: string, ids: string[], titles: string[], keeper: string}>}
 */
export function planConsolidation(nodes, { minGroup = 3, threshold = 0.5, tag = '' } = {}) {
  const live = (Array.isArray(nodes) ? nodes : []).filter((node) => !String(node.superseded ?? '').trim())
  const byTag = new Map()
  for (const node of live) {
    for (const name of node.tags ?? []) {
      if (tag && name !== tag) continue
      byTag.set(name, [...(byTag.get(name) ?? []), node])
    }
  }
  const claimed = new Set()
  const groups = []
  // 大 tag 先处理：它的合并收益最高，也不容易被小 tag 抢走节点。
  const ordered = [...byTag.entries()].sort((a, b) => b[1].length - a[1].length)
  for (const [name, list] of ordered) {
    if (list.length < Math.max(2, Number(minGroup) || 3)) continue
    const clusters = []
    for (const node of [...list].sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')))) {
      if (claimed.has(node.id)) continue
      const tokens = titleTokens(node.title)
      const home = clusters.find((cluster) => jaccard(cluster.tokens, tokens) >= threshold)
      if (home) home.members.push(node)
      else clusters.push({ tag: name, tokens, members: [node] })
    }
    for (const cluster of clusters) {
      if (cluster.members.length < 2) continue
      for (const member of cluster.members) claimed.add(member.id)
      groups.push({
        tag: name,
        // 最新的排最前：它的标题与摘要最接近"现在的理解"。
        ids: cluster.members.map((member) => member.id),
        titles: cluster.members.map((member) => member.title ?? member.id),
        keeper: cluster.members[0].id,
      })
    }
  }
  return groups
}

const SECTION = { conclusion: '## 结论', evidence: '## 证据', counter: '## 反例与失效条件', source: '## 出处' }
const COUNTER_RE = /(不要|别用|避免|坑|失败|报错|不能|禁止|无效|不成立)/

/** 一行是否值得当证据：不是标题、不是空行、短于 8 字符的多半是残句。 */
function evidenceLine(line) {
  const text = String(line ?? '').trim()
  if (!text) return ''
  if (/^#{1,6}\s/.test(text)) return ''
  if (/^<!--/.test(text)) return ''
  if (text.length < 8) return ''
  return text.replace(/^[-*+]\s+/, '').trim()
}

/**
 * 机械重写：只做去重、归类、排序，不生成任何新句子。
 *
 * 每一行都来自输入（summary 或正文行），所以可以逐句溯源——这是"只能压缩不能发明"
 * 的落地方式。语义重写（让模型压成一条规则）是第二期，默认不跑。
 */
export function mechanicalBody({ entries = [], bodies = [] } = {}) {
  const conclusions = []
  const evidence = []
  const counters = []
  const seen = new Set()
  const push = (bucket, line) => {
    const key = line.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    bucket.push(line)
  }
  entries.forEach((entry, index) => {
    const summary = String(entry?.summary ?? '').replace(/\s+/g, ' ').trim()
    if (summary) push(conclusions, summary)
    for (const raw of String(bodies[index] ?? '').split(/\r?\n/)) {
      const line = evidenceLine(raw)
      if (!line) continue
      if (COUNTER_RE.test(line)) push(counters, line)
      else push(evidence, line)
    }
  })
  const lines = []
  if (conclusions.length) lines.push(SECTION.conclusion, '', ...conclusions.map((item) => `- ${item}`), '')
  if (evidence.length) lines.push(SECTION.evidence, '', ...evidence.slice(0, 40).map((item) => `- ${item}`), '')
  if (counters.length) lines.push(SECTION.counter, '', ...counters.slice(0, 20).map((item) => `- ${item}`), '')
  lines.push(SECTION.source, '', ...entries.map((entry) => `- \`${entry.id}\`（${entry.title ?? entry.id}）`))
  return `${lines.join('\n').trim()}\n`
}

/** 只改 frontmatter 的 superseded/consolidatedFrom，正文一个字节不动。 */
export function withSupersededFlag(text, { superseded = '', consolidatedFrom = [] } = {}) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return text
  const kept = match[1]
    .split(/\r?\n/)
    .filter((line) => !/^\s*(superseded|consolidatedFrom)\s*:/.test(line))
  if (superseded) kept.push(`superseded: ${superseded}`)
  if (consolidatedFrom.length) kept.push(`consolidatedFrom: ${consolidatedFrom.join(', ')}`)
  return ['---', ...kept, '---', match[2]].join('\n')
}

async function markSuperseded(root, id, newId) {
  const file = path.join(root, '.pdsh', 'nodes', `${id}.md`)
  const text = await fs.readFile(file, 'utf8').catch(() => null)
  if (text === null) return false
  await fs.writeFile(file, withSupersededFlag(text, { superseded: newId }), 'utf8')
  return true
}

/** 新节点 id：同一天同标题可能已经存在，顺延编号而不是覆盖别人的节点。 */
function nextNodeId(nodes, title) {
  const base = `${nowIso().slice(0, 10)}-${slug(title, 32)}`
  const taken = new Set((nodes ?? []).map((node) => node.id))
  let id = base
  let seq = 2
  while (taken.has(id)) {
    id = `${base}-${seq}`
    seq += 1
  }
  return id
}

/**
 * 执行巩固。默认只报告——合并会改写旧节点，必须显式 `apply`。
 *
 * @param {string} root
 * @param {{apply?: boolean, tag?: string, minGroup?: number, threshold?: number}} options
 */
export async function runConsolidate(root, { apply = false, tag = '', minGroup = 3, threshold = 0.5 } = {}) {
  const nodes = await loadIndex(root)
  const groups = planConsolidation(nodes, { minGroup, threshold, tag })
  const plan = {
    nodes: nodes.length,
    groups,
    candidates: groups.reduce((sum, group) => sum + group.ids.length, 0),
  }
  if (!apply || !groups.length) {
    return { ...plan, applied: false, note: groups.length ? '只报告：确认后传 apply=true 才真的合并' : '没有可合并的节点' }
  }

  const merged = []
  let current = nodes
  for (const group of groups) {
    const entries = []
    const bodies = []
    for (const id of group.ids) {
      const entry = current.find((node) => node.id === id)
      if (!entry) continue
      entries.push(entry)
      bodies.push(await readNodeBody(root, entry))
    }
    if (entries.length < 2) continue
    const title = entries[0].title ?? entries[0].id
    const id = nextNodeId(current, title)
    const summary = entries.map((entry) => String(entry.summary ?? '').trim()).filter(Boolean).join('；').slice(0, 400)
    const body = mechanicalBody({ entries, bodies })
    const tags = [...new Set(entries.flatMap((entry) => entry.tags ?? []))]
    const written = await writeNode(
      root,
      { id, title, summary, tags, body, consolidatedFrom: group.ids },
      'consolidate',
    )
    let marked = 0
    for (const entry of entries) if (await markSuperseded(root, entry.id, written.id)) marked += 1
    merged.push({ id: written.id, from: group.ids, superseded: marked })
    // 新节点参与后续分组判断，避免同一批里再被合并一次。
    current = [...current, { ...written, superseded: '', tags }]
  }
  await buildIndex(root, { force: true })
  const after = await loadIndex(root)
  return {
    ...plan,
    applied: true,
    merged,
    nodesBefore: nodes.length,
    nodesAfter: after.length,
    live: after.filter((node) => !String(node.superseded ?? '').trim()).length,
  }
}

/**
 * 盲区（元认知）：这个项目在哪些方面"记性不牢"。
 *
 * - `thin`：这个 tag 只有 1 条，经验还没被第二次验证；
 * - `gap`：这个 tag 的结论全被推翻了，没有替代；
 * - `cold`：这个 tag 最近 `staleDays` 天没有新证据，可能已经过时。
 *
 * 纯离线统计，不调模型；输出给注入段用，让模型动手前先知道"这块我不熟"。
 */
export function blindSpots(nodes, { now = Date.now(), staleDays = 90, limit = 5 } = {}) {
  const byTag = new Map()
  for (const node of Array.isArray(nodes) ? nodes : []) {
    for (const name of node.tags ?? []) {
      const clean = String(name ?? '').trim()
      if (!clean) continue
      byTag.set(clean, [...(byTag.get(clean) ?? []), node])
    }
  }
  const items = []
  for (const [tag, list] of byTag) {
    const live = list.filter((node) => !String(node.superseded ?? '').trim())
    if (!live.length) {
      items.push({ tag, kind: 'gap', count: list.length })
      continue
    }
    if (live.length === 1) {
      items.push({ tag, kind: 'thin', count: 1 })
      continue
    }
    const newest = live.reduce((latest, node) => (String(node.created ?? '') > String(latest ?? '') ? node.created : latest), '')
    const at = Date.parse(String(newest ?? ''))
    if (!Number.isFinite(at)) continue
    const days = Math.floor((now - at) / 86400000)
    if (days > staleDays) items.push({ tag, kind: 'cold', days })
  }
  const rank = { gap: 0, thin: 1, cold: 2 }
  items.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.days ?? 0) - (b.days ?? 0) || String(a.tag).localeCompare(String(b.tag)))
  return items.slice(0, Math.max(1, limit))
}

/** 一行盲区文本；没有盲区时返回空字符串（不占预算）。 */
export function blindSpotLine(items) {
  if (!Array.isArray(items) || !items.length) return ''
  const parts = items.map((item) => {
    if (item.kind === 'gap') return `${item.tag}（旧结论已被推翻、没有替代）`
    if (item.kind === 'thin') return `${item.tag}（只有 1 条）`
    return `${item.tag}（${item.days} 天没有新证据）`
  })
  return `- 盲区：${parts.join('、')} —— 动手前先 \`pdsh_memory_search\`，查不到就先问人，不要凭印象断言。`
}
