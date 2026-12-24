/**
 * 记忆双向链接：正文里的 [[id]] 引用解析、反向链接与图谱数据。
 *
 * 为什么要有：记忆节点是纯 Markdown，模型写正文时用 [[node-id]] 互相引用，
 * 但检索只看标题/摘要词元，看不到这条关系；用户在图上也只能看到「同任务/同标签」
 * 的隐式边。这里把 `[[id]]`（含 `[[id|显示名]]`）解析出来，建一张**显式**的
 * 边，再反算每个节点的反向链接，一次读盘、纯离线、不调模型。
 *
 * 三条口径：
 *   1) 只认正文里写成 `[[id]]` 的链接，frontmatter 的 superseded/consolidatedFrom/
 *      conflict 是巩固元数据，不塞进图谱，避免把「被取代」当「互相引用」；
 *   2) 目标节点不存在记为 broken，不算边——图上不画假边，也不假装解析成功；
 *   3) 自引用跳过（同一条节点指向自己），去重后保留第一条标签，计数累加。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { nowIso, nodesDir, sha1 } from './core.js'
import { parseNodeFile } from './memory.js'

/** `[[id]]` / `[[id|显示名]]`：id 不允许空白与方括号，标签可省略。 */
export const LINK_RE = /\[\[([^\[\]\s|]{1,64})(?:\|([^\[\]\n]*))?\]\]/g
/**
 * 节点 id 的合法形状。**必须认中文**：`writeNode` 的 id 是
 * `${日期}-${slug(标题)}`，而 slug 保留 `\p{L}`——真实节点 id 常常是
 * `2026-12-24-基线结论`。旧口径只认 ASCII，会把所有中文 id 的链接整条丢掉，
 * 图永远 0 条边（实测：两个节点互相引用，edgeCount 还是 0）。
 */
export const ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u

export const MAX_NODES = 500
export const MAX_LINKS_PER_NODE = 200
export const MAX_LABEL_CHARS = 160

/** 解析正文里的所有链接，按出现顺序去重。非法 id 直接跳过。 */
export function parseLinkRefs(text) {
  const out = []
  const seen = new Set()
  const source = String(text ?? '')
  for (const match of source.matchAll(LINK_RE)) {
    const id = String(match[1] ?? '').trim()
    if (!ID_RE.test(id)) continue
    const label = String(match[2] ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS)
    const key = `${id}\u0000${label}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id, label, raw: match[0] })
    if (out.length >= MAX_LINKS_PER_NODE) break
  }
  return out
}

/** 正文里所有被引用的目标 id（去重、保序），不含标签。 */
export function linkIds(text) {
  return parseLinkRefs(text).map((link) => link.id)
}

/** 节点 id 的稳定短名：直接用原 id，图与正文只认一个口径。 */
export function nodeFileName(id) {
  return `${id}.md`
}

/**
 * 读入全部节点（正文 + 链接），按 id 排序。
 * 直接以 `.pdsh/nodes/*.md` 为真相，不依赖派生索引，索引漂移不影响图谱。
 */
export async function readLinkNodes(root, { limit = MAX_NODES } = {}) {
  const dir = nodesDir(root)
  const names = (await fs.readdir(dir).catch(() => []))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .slice(0, Math.max(1, Math.floor(Number(limit)) || MAX_NODES))
  const nodes = []
  for (const name of names) {
    const id = name.replace(/\.md$/, '')
    const file = path.join(dir, name)
    const text = await fs.readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    const { meta, body } = parseNodeFile(text)
    const links = parseLinkRefs(body)
    nodes.push({
      id,
      title: String(meta.title ?? id).trim() || id,
      summary: String(meta.summary ?? '').trim(),
      tags: String(meta.tags ?? '')
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
      task: String(meta.task ?? '').trim(),
      file: `.pdsh/nodes/${name}`,
      links,
      linkIds: links.map((link) => link.id),
    })
  }
  return nodes
}

/** 稳定的边 key：from 与 to 用 NUL 隔开，避免 `a+b` 撞 `ab`。 */
const edgeKey = (from, to) => `${from}\u0000${to}`

/**
 * 建图谱：显式边 + 反向链接 + 断链 + 孤立节点。
 *
 * @returns {Promise<{generatedAt: string, nodes: object[], edges: object[],
 *   backlinks: Record<string, string[]>, broken: object[], orphans: object[],
 *   stats: object}>}
 */
export async function buildLinkGraph(root, { limit = MAX_NODES } = {}) {
  const nodes = await readLinkNodes(root, { limit })
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const edges = new Map()
  const broken = new Map()
  const selfLinks = []

  for (const node of nodes) {
    for (const link of node.links) {
      if (link.id === node.id) {
        if (!selfLinks.includes(link.raw)) selfLinks.push(link.raw)
        continue
      }
      const target = byId.get(link.id)
      if (!target) {
        const key = link.id
        const entry = broken.get(key)
        if (entry) {
          entry.count += 1
          if (!entry.sources.includes(node.id)) entry.sources.push(node.id)
          if (!entry.label && link.label) entry.label = link.label
        } else {
          broken.set(key, {
            to: link.id,
            count: 1,
            label: link.label,
            sources: [node.id],
          })
        }
        continue
      }
      const key = edgeKey(node.id, link.id)
      const edge = edges.get(key)
      if (edge) {
        edge.count += 1
        if (!edge.label && link.label) edge.label = link.label
      } else {
        edges.set(key, { from: node.id, to: link.id, count: 1, label: link.label })
      }
    }
  }

  const backlinks = {}
  const outDegree = new Map()
  const inDegree = new Map()
  const edgeList = [...edges.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
  for (const edge of edgeList) {
    outDegree.set(edge.from, (outDegree.get(edge.from) ?? 0) + 1)
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1)
    const list = backlinks[edge.to]
    if (list) {
      if (!list.includes(edge.from)) list.push(edge.from)
    } else {
      backlinks[edge.to] = [edge.from]
    }
  }
  for (const key of Object.keys(backlinks)) backlinks[key].sort()

  const nodeViews = nodes.map((node) => {
    const out = outDegree.get(node.id) ?? 0
    const incoming = inDegree.get(node.id) ?? 0
    const list = backlinks[node.id]
    return {
      ...node,
      outLinks: node.linkIds.filter((id) => id !== node.id && byId.has(id)),
      inLinks: list ?? [],
      outDegree: out,
      inDegree: incoming,
      degree: out + incoming,
    }
  })

  const orphans = nodeViews
    .filter((node) => node.degree === 0)
    .map((node) => ({ id: node.id, title: node.title, summary: node.summary, file: node.file }))

  const brokenList = [...broken.values()]
    .map((entry) => ({
      from: entry.sources[0],
      sources: entry.sources,
      to: entry.to,
      count: entry.count,
      label: entry.label,
      title: byId.get(entry.sources[0])?.title ?? entry.sources[0],
    }))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))

  return {
    generatedAt: nowIso(),
    nodes: nodeViews,
    edges: edgeList,
    backlinks,
    broken: brokenList,
    orphans,
    selfLinks,
    stats: {
      nodeCount: nodeViews.length,
      edgeCount: edgeList.length,
      backlinkCount: Object.keys(backlinks).length,
      brokenCount: brokenList.length,
      orphanCount: orphans.length,
      selfLinkCount: selfLinks.length,
    },
  }
}

/** `resolveLinks` 是 buildLinkGraph 的别名：拿到图谱数据。 */
export const resolveLinks = buildLinkGraph

/** 图谱的稳定短标识：随内容变化，供缓存与断言比对。 */
export function linkGraphHash(graph) {
  const edges = (graph?.edges ?? [])
    .map((edge) => `${edge.from}\u0000${edge.to}:${edge.count}`)
    .join('\u0002')
  return sha1(edges)
}

/**
 * 查一个节点的反向链接：谁在正文里写了 `[[id]]` 指向它。
 * 目标不存在时 found 为 false，sources 为空，不抛错。
 */
export async function backlinksOf(root, id, { limit = MAX_NODES } = {}) {
  const target = String(id ?? '').trim()
  const nodes = await readLinkNodes(root, { limit })
  const sources = []
  for (const node of nodes) {
    const links = node.links.filter((link) => link.id === target)
    if (!links.length) continue
    sources.push({
      id: node.id,
      title: node.title,
      summary: node.summary,
      file: node.file,
      labels: links.map((link) => link.label).filter(Boolean),
    })
  }
  return { id: target, found: sources.length > 0, count: sources.length, sources }
}

/** 图谱的 Markdown 文本（摘要/注入用），纯函数，不读盘。 */
export function renderLinkGraph(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const edges = Array.isArray(graph?.edges) ? graph.edges : []
  const lines = [
    '# 记忆链接图谱',
    '',
    `- 节点：${nodes.length}  边：${edges.length}  断链：${(graph?.broken ?? []).length}  孤立节点：${(graph?.orphans ?? []).length}`,
    '',
    '## 显式边（`[[id]]`）',
    '',
  ]
  if (!edges.length) lines.push('（没有显式链接）')
  for (const edge of edges) {
    lines.push(`- [[${edge.from}]] → [[${edge.to}]]（${edge.count} 次${edge.label ? `，标签「${edge.label}」` : ''}）`)
  }
  lines.push('', '## 反向链接', '')
  const backlinks = graph?.backlinks ?? {}
  const linked = Object.keys(backlinks)
  if (!linked.length) lines.push('（没有反向链接）')
  for (const id of linked.sort()) {
    lines.push(`- [[${id}]]：被 ${backlinks[id].length} 条引用（${backlinks[id].join('、')}）`)
  }
  const broken = Array.isArray(graph?.broken) ? graph.broken : []
  lines.push('', '## 断链（目标节点不存在）', '')
  if (!broken.length) lines.push('（无断链）')
  for (const item of broken) lines.push(`- [[${item.from}]] → [[${item.to}]]（${item.count} 次，引用方：${item.title}）`)
  const orphans = Array.isArray(graph?.orphans) ? graph.orphans : []
  lines.push('', '## 孤立节点（无入边也无出边）', '')
  if (!orphans.length) lines.push('（无孤立节点）')
  for (const item of orphans) lines.push(`- [[${item.id}]]：${item.title}`)
  return `${lines.join('\n')}\n`
}

/** 机械摘要：计数与度数最高的节点，供上层复核。 */
export function linkDigest(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const top = [...nodes]
    .sort((a, b) => b.degree - a.degree || String(a.id).localeCompare(String(b.id)))
    .slice(0, 10)
    .map((node) => ({ id: node.id, title: node.title, degree: node.degree, out: node.outDegree, in: node.inDegree }))
  return {
    nodeCount: nodes.length,
    edgeCount: Array.isArray(graph?.edges) ? graph.edges.length : 0,
    backlinkCount: Object.keys(graph?.backlinks ?? {}).length,
    brokenCount: Array.isArray(graph?.broken) ? graph.broken.length : 0,
    orphanCount: Array.isArray(graph?.orphans) ? graph.orphans.length : 0,
    selfLinkCount: Array.isArray(graph?.selfLinks) ? graph.selfLinks.length : 0,
    top,
  }
}
