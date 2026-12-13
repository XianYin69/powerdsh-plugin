/**
 * 顺应（accommodation）：新证据与旧结论打架时，先都别信，等人（或主模型）裁决。
 *
 * 现在最危险的失败不是"记不住"，是**两条矛盾的记忆同时进注入目录**：模型看到
 * 「跑测试要用 pwsh」和「跑测试不要用 pwsh」，随机信一条，而且每次信的可能不同。
 *
 * 这里的做法刻意保守：
 *   1) 只认**标题高度相似**（Jaccard ≥ 0.6）且**极性相反**的一对——标题差得远就不算
 *      同一件事（"用 pwsh" vs "别用 bash" 不是矛盾，是两条互补的经验）。
 *   2) 命中就两边都打 `conflict` 标记：都不进注入目录，但都还能检索到。
 *   3) 裁决只有两种：`supersede`（旧的被取代）或 `coexist`（确认是两件事）。
 *      裁决前不猜，裁决后留痕。
 *
 * 全部确定性，不调模型。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { buildIndex, loadIndex } from './memory.js'
import { jaccard, titleTokens } from './similarity.js'

/** 否定词：出现即视为"反对"这一侧。 */
const NEGATIVE = ['不要', '别用', '别', '不能', '不可', '禁止', '避免', '无效', '不成立', '不该', '不用']
/** 肯定词：出现即视为"主张"这一侧。 */
const POSITIVE = ['要', '必须', '应该', '可以', '有效', '成立', '推荐', '正确', '就用', '改用']

/** 极性词的二元组，用来从标题词元里剔掉"态度"只留"主语"。 */
const POLARITY_TOKENS = new Set()
for (const word of [...NEGATIVE, ...POSITIVE]) {
  for (let i = 0; i < word.length - 1; i += 1) POLARITY_TOKENS.add(word.slice(i, i + 2))
}

/**
 * 一句话的极性：`-1` 反对、`1` 主张、`0` 没有态度或两边都有。
 * 先把否定词从文本里挖掉再数肯定词，否则"不要"里的"要"会把自己抵消掉。
 */
export function polarityOf(text) {
  const raw = String(text ?? '')
  let neg = 0
  for (const word of NEGATIVE) if (raw.includes(word)) neg += 1
  let stripped = raw
  for (const word of NEGATIVE) stripped = stripped.split(word).join(' ')
  let pos = 0
  for (const word of POSITIVE) if (stripped.includes(word)) pos += 1
  if (neg > 0 && pos === 0) return -1
  if (pos > 0 && neg === 0) return 1
  return 0
}

/** 只留主语的标题词元（剔掉态度词），用于解释"它们说的是同一件事"。 */
export function subjectTokens(title) {
  return titleTokens(title).filter((token) => !POLARITY_TOKENS.has(token))
}

/**
 * 找出一条新节点与现存节点里"同一件事、相反说法"的候选。
 *
 * 保守到近乎迟钝是故意的：误判成矛盾会把两条正确经验都关掉，比漏判更贵。
 *
 * @param {object} entry 新节点（索引条目）
 * @param {Array<object>} nodes 现存索引条目
 * @returns {Array<{id: string, title: string, score: number, shared: string[]}>}
 */
export function findConflicts(entry, nodes, { threshold = 0.6, limit = 3 } = {}) {
  const mine = polarityOf(`${entry?.title ?? ''} ${entry?.summary ?? ''}`)
  if (!mine) return []
  const myTitle = titleTokens(entry?.title)
  const mySubject = new Set(subjectTokens(entry?.title))
  const hits = []
  for (const other of Array.isArray(nodes) ? nodes : []) {
    if (!other?.id || other.id === entry?.id) continue
    if (String(other.superseded ?? '').trim()) continue
    const theirs = polarityOf(`${other.title ?? ''} ${other.summary ?? ''}`)
    if (!theirs || theirs === mine) continue
    const score = jaccard(myTitle, titleTokens(other.title))
    if (score < threshold) continue
    const shared = subjectTokens(other.title).filter((token) => mySubject.has(token))
    hits.push({ id: other.id, title: other.title ?? other.id, score: Number(score.toFixed(2)), shared })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit))
}

/** 只改 frontmatter 的 conflict 行；已有的 id 并进来，不覆盖。 */
export function withConflictFlag(text, ids = []) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return text
  const kept = match[1].split(/\r?\n/).filter((line) => !/^\s*conflict\s*:/.test(line))
  const previous = match[1]
    .split(/\r?\n/)
    .filter((line) => /^\s*conflict\s*:/.test(line))
    .flatMap((line) => line.slice(line.indexOf(':') + 1).split(','))
    .map((item) => item.trim())
    .filter(Boolean)
  const merged = [...new Set([...previous, ...ids.map((id) => String(id).trim()).filter(Boolean)])]
  if (merged.length) kept.push(`conflict: ${merged.join(', ')}`)
  return ['---', ...kept, '---', match[2]].join('\n')
}

/** 只改 frontmatter 的 superseded 行。 */
export function withSuperseded(text, id) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return text
  const kept = match[1].split(/\r?\n/).filter((line) => !/^\s*superseded\s*:/.test(line))
  if (id) kept.push(`superseded: ${id}`)
  return ['---', ...kept, '---', match[2]].join('\n')
}

/** 只改 frontmatter：清掉 conflict 行。 */
export function withoutConflictFlag(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return text
  const kept = match[1].split(/\r?\n/).filter((line) => !/^\s*conflict\s*:/.test(line))
  return ['---', ...kept, '---', match[2]].join('\n')
}

async function readNodeFile(root, id) {
  return fs.readFile(path.join(root, '.pdsh', 'nodes', `${id}.md`), 'utf8').catch(() => null)
}

/** 给一条节点打上"与这些节点冲突"的标记（并集，不覆盖已有标记）。 */
export async function markConflict(root, id, otherIds) {
  const text = await readNodeFile(root, id)
  if (text === null) return false
  const next = withConflictFlag(text, otherIds)
  if (next === text) return false
  await fs.writeFile(path.join(root, '.pdsh', 'nodes', `${id}.md`), next, 'utf8')
  return true
}

/**
 * 裁决一对冲突。
 *
 * - `supersede`：`other` 被 `id` 取代（标 superseded），两边清 conflict；
 * - `coexist`：确认是两件事，只清 conflict。
 */
export async function resolveConflict(root, { id, other, decision }) {
  if (!id || !other) return { ok: false, reason: 'need id and other' }
  if (decision !== 'supersede' && decision !== 'coexist') return { ok: false, reason: 'decision must be supersede or coexist' }
  const mine = await readNodeFile(root, id)
  const theirs = await readNodeFile(root, other)
  if (mine === null || theirs === null) return { ok: false, reason: 'node not found' }
  await fs.writeFile(path.join(root, '.pdsh', 'nodes', `${id}.md`), withoutConflictFlag(mine), 'utf8')
  const nextTheirs = decision === 'supersede' ? withSuperseded(withoutConflictFlag(theirs), id) : withoutConflictFlag(theirs)
  await fs.writeFile(path.join(root, '.pdsh', 'nodes', `${other}.md`), nextTheirs, 'utf8')
  await buildIndex(root, { force: true })
  return { ok: true, id, other, decision }
}

/** 扫一遍当前所有未裁决的冲突（面板/工具用）。 */
export async function scanConflicts(root) {
  const nodes = await loadIndex(root)
  const pairs = []
  for (const entry of nodes) {
    const ids = Array.isArray(entry.conflict) ? entry.conflict : String(entry.conflict ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    for (const other of ids) {
      // 一对只报一次：id 小的在前。
      if (String(entry.id) > String(other)) continue
      const peer = nodes.find((node) => node.id === other)
      if (!peer) continue
      pairs.push({ a: entry.id, b: other, titleA: entry.title, titleB: peer.title })
    }
  }
  return { ok: true, conflicts: pairs, count: pairs.length }
}

/** 一句话结论，给工具输出用。 */
export function describeConflicts(conflicts) {
  if (!Array.isArray(conflicts) || !conflicts.length) return ''
  return conflicts
    .map((item) => `${item.node} ↔ ${item.candidates.map((candidate) => candidate.id).join(' / ')}`)
    .join('；')
}
