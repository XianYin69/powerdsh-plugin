/**
 * 记忆合并与遗忘：跨天重复的节点会一直堆叠（id 是"日期+标题 slug"，同天同标题才覆盖），
 * 直到把注入预算（默认 2400 tokens）挤满。这里做两件事：
 *
 * 1) 合并：标题（去掉日期前缀后）相同的节点并成一个，保留最新的正文，把旧的正文与
 *    标签并进来，再删掉旧的——这是确定性的，不做相似度猜测，删掉的都是同一件事。
 * 2) 遗忘：可选地按天数删掉太老的节点（默认关；要显式给 pruneDays 才会删）。
 *
 * 默认只**报告**（apply=false）：删记忆是不可逆的，必须显式说要合并。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { slug } from './core.js'
import { buildIndex, loadIndex, readNodeBody } from './memory.js'

/** 标题归一：去掉日期前缀（2026-12-10 / 2026-12-10-1）、空白与标点。 */
export function mergeKey(title) {
  return String(title ?? '')
    .replace(/^\d{4}-\d{2}-\d{2}(?:-\d{1,3})?\s*[-_:·]?\s*/u, '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * 分组：同一个 mergeKey 的节点算一组。
 *
 * @param {Array<{id: string, title?: string, created?: string}>} nodes
 * @returns {Array<{key: string, keeper: object, merged: object[]}>}
 */
export function planMerges(nodes) {
  const groups = new Map()
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const key = mergeKey(node.title)
    if (!key) continue
    groups.set(key, [...(groups.get(key) ?? []), node])
  }
  const plan = []
  for (const [key, group] of groups) {
    if (group.length < 2) continue
    // 最新的留下（created 是 ISO 字符串，可直接比较）。同一毫秒创建的两条
    // created 完全相同，只按 created 排序会让 keeper 变成 loadIndex 的原始顺序
    // （id 升序）——实测同一轮里写两条节点必然同毫秒，keeper 就落在较旧的那条上。
    // 所以二级键用 id 倒序：id 前缀带日期，新的自然赢。
    const sorted = [...group].sort(
      (a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')) || String(b.id ?? '').localeCompare(String(a.id ?? '')),
    )
    plan.push({ key, keeper: sorted[0], merged: sorted.slice(1) })
  }
  return plan
}

/** 按天数选要遗忘的节点（早于 cutoff 的）。 */
export function planPrunes(nodes, { pruneDays = 0, now = Date.now() } = {}) {
  const days = Number(pruneDays)
  if (!(days > 0)) return []
  const cutoff = now - days * 86400000
  return (Array.isArray(nodes) ? nodes : []).filter((node) => {
    const at = Date.parse(String(node.created ?? ''))
    return Number.isFinite(at) && at < cutoff
  })
}

/** 合并后的正文：保留者正文 + 被并进来的正文（各自带来源 id）。 */
export function mergedBody(keeperBody, mergedBodies, mergedIds) {
  const tail = mergedBodies
    .map((body, index) => `\n\n<!-- 合并自 ${mergedIds[index]} -->\n${String(body ?? '').trim()}`)
    .join('')
  return `${String(keeperBody ?? '').trim()}${tail}\n`
}

async function removeNode(root, node) {
  const file = path.join(root, node.file ?? path.join('.pdsh', 'nodes', `${node.id}.md`))
  await fs.rm(file, { force: true }).catch(() => {})
  await fs.rm(path.join(root, '.pdsh', 'index', 'nodes', `${node.id}.json`), { force: true }).catch(() => {})
}

/**
 * 执行合并/遗忘。
 *
 * @param {string} root
 * @param {{ apply?: boolean, pruneDays?: number, now?: number }} options
 */
export async function runMerge(root, { apply = false, pruneDays = 0, now = Date.now() } = {}) {
  const nodes = await loadIndex(root)
  const groups = planMerges(nodes)
  const prunes = planPrunes(nodes, { pruneDays, now })
  const plan = {
    nodes: nodes.length,
    groups: groups.map((item) => ({ key: item.key, keeper: item.keeper.id, merged: item.merged.map((node) => node.id) })),
    prunes: prunes.map((node) => node.id),
  }
  if (!apply) return { ...plan, applied: false, note: '只报告：确认无误后传 apply=true 才真的合并/删除' }

  let merged = 0
  for (const group of groups) {
    const keeperBody = await readNodeBody(root, group.keeper)
    const bodies = []
    for (const node of group.merged) bodies.push(await readNodeBody(root, node))
    const body = mergedBody(keeperBody, bodies, group.merged.map((node) => node.id))
    const tags = [...new Set([...(group.keeper.tags ?? []), ...group.merged.flatMap((node) => node.tags ?? [])])]
    const summary = [group.keeper.summary, ...group.merged.map((node) => node.summary)]
      .filter(Boolean)
      .join('；')
      .slice(0, 400)
    // 直接改文件：保留者还是同一个 id，所以索引里那条也要跟着更新。
    const file = path.join(root, group.keeper.file ?? path.join('.pdsh', 'nodes', `${group.keeper.id}.md`))
    const text = await fs.readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    const front = [
      '---',
      `id: ${group.keeper.id}`,
      `title: ${group.keeper.title}`,
      `summary: ${summary}`,
      `tags: ${tags.join(', ')}`,
      `task: ${group.keeper.task ?? ''}`,
      `created: ${group.keeper.created ?? ''}`,
      '---',
    ].join('\n')
    await fs.writeFile(file, `${front}\n\n# ${group.keeper.title}\n\n${summary ? `${summary}\n\n` : ''}${body}`, 'utf8')
    for (const node of group.merged) await removeNode(root, node)
    merged += group.merged.length
  }
  let pruned = 0
  for (const node of prunes) {
    await removeNode(root, node)
    pruned += 1
  }
  await buildIndex(root, { force: true })
  const after = await loadIndex(root)
  return { ...plan, applied: true, mergedNodes: merged, prunedNodes: pruned, remaining: after.length }
}

/** 给体检/面板用的一句话摘要。 */
export function describePlan(plan) {
  if (!plan) return ''
  const parts = [`${plan.nodes} 个节点`]
  if (plan.groups?.length) parts.push(`${plan.groups.length} 组可合并（涉及 ${plan.groups.reduce((n, g) => n + g.merged.length, 0)} 个旧节点）`)
  if (plan.prunes?.length) parts.push(`${plan.prunes.length} 个可遗忘`)
  return parts.join(' · ')
}
