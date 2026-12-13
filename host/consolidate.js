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

/** 正文首段：跳过标题行与空行，取第一段正文（最多 400 字）。 */
export function firstParagraph(body) {
  const out = []
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      if (out.length) break
      continue
    }
    if (/^#{1,6}\s/.test(line) || /^<!--/.test(line) || line === '---') {
      if (out.length) break
      continue
    }
    out.push(line.replace(/^[-*+]\s+/, ''))
    if (out.join(' ').length >= 400) break
  }
  return out.join(' ').replace(/\s+/g, ' ').trim()
}

/** 首段归一：只留内容字符，标点、空白、大小写都不参与比较。 */
function normParagraph(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * 两条记忆的正文首段是否互相包含（一条是另一条的特例）。
 *
 * 这是标题相似度之外的第二条判据：同一件事换个标题写，词元可能差很远，
 * 但首段往往是同一句话。归一后做包含比较，纯字符串、可解释、不猜语义。
 * 太短的首段（< `minChars`）不参与——「结论：可以」这种在任何两条里都成立。
 */
export function paragraphsOverlap(left, right, { minChars = 12 } = {}) {
  const a = normParagraph(left)
  const b = normParagraph(right)
  if (a.length < minChars || b.length < minChars) return false
  return a.includes(b) || b.includes(a)
}

function bodyOf(bodies, id) {
  if (!bodies) return ''
  if (typeof bodies.get === 'function') return String(bodies.get(id) ?? '')
  return String(bodies[id] ?? '')
}

/**
 * 分组计划（确定性，不猜语义）。
 *
 * 规则：同一个 tag 下至少 `minGroup` 条才算"堆积"；组内按标题词元 Jaccard ≥ 阈值
 * **或**正文首段互相包含（`bodies` 给了才判）贪心聚类，2 条以上成一个合并组。
 * 一个节点只进一个组，先到先得（大 tag 优先）。
 *
 * @param {Array<object>} nodes 索引条目
 * @param {{bodies?: Map<string,string>|object}} [options] 给了 bodies 才做首段判据
 * @returns {Array<{tag: string, ids: string[], titles: string[], keeper: string}>}
 */
export function planConsolidation(nodes, { minGroup = 3, threshold = 0.5, tag = '', bodies = null } = {}) {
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
      const paragraph = bodies ? firstParagraph(bodyOf(bodies, node.id)) : ''
      const home = clusters.find(
        (cluster) =>
          jaccard(cluster.tokens, tokens) >= threshold ||
          (paragraph && cluster.paragraph && paragraphsOverlap(cluster.paragraph, paragraph)),
      )
      if (home) home.members.push(node)
      else clusters.push({ tag: name, tokens, paragraph, members: [node] })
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

/**
 * 语义重写的提示词：让模型把 N 条压成 1 条规则。
 *
 * 提示词里写死「只许压缩」：可以删重复、改语序、归并同类，但不许引入输入里没有的
 * 断言。这句话本身不足以约束模型，所以真正的门在 `verifyRewrite()`——输出逐行回查
 * 输入，对不上就整条退回机械路径。提示词只是让模型少走弯路。
 */
export function buildConsolidatePrompt({ entries = [], bodies = [] } = {}) {
  const sources = entries.map((entry, index) => {
    const body = String(bodies[index] ?? '').trim()
    return `【${entry.id}】标题：${entry.title ?? entry.id}\n摘要：${String(entry.summary ?? '').trim() || '（无）'}\n正文：\n${body || '（无）'}`
  })
  return {
    system: [
      '你是 PowerDSH 的记忆巩固器。把同一主题的若干条记忆压成一条，供以后直接照做。',
      '硬约束（违反即作废）：',
      '- 只能压缩，不能发明：可以删重复、改语序、归并同类，但不许出现来源里没有的事实、命令、路径、版本号。',
      '- 不许加「建议」「可能」「一般来说」这类来源里没有的判断。',
      '- 一律用中文。',
      '输出格式（只输出这些，不要解释）：',
      '## 结论',
      '- 一句话说清现在该怎么做',
      '## 证据',
      '- 来源里支撑它的具体事实（命令/路径/版本）',
      '## 反例与失效条件',
      '- 来源里写过的坑、报错、不适用的情况；没有就省略这一节',
    ].join('\n'),
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: `待巩固的记忆（${entries.length} 条）：\n\n${sources.join('\n\n')}` }],
      },
    ],
  }
}

/**
 * 语义重写产出的验收：**逐行回查输入**。
 *
 * 判据是「用词不越界」：把一行切成词元（拉丁词 + 中文二元组），只要这些词元在来源
 * 语料里都能找到，就认为这行是在压缩而不是在发明。覆盖率低于 `coverage` 就判失败，
 * 调用方退回机械路径。
 *
 * 为什么不是逐字包含：压缩必然要改语序和连词，逐字包含会让语义路径永远过不了。
 * 为什么不用模型自评：那等于让被告当法官，而且还要多花一次调用。
 */
export function verifyRewrite(text, { entries = [], bodies = [] } = {}, { coverage = 0.8 } = {}) {
  const corpus = new Set()
  const feed = (value) => {
    for (const token of titleTokens(String(value ?? ''))) corpus.add(token)
  }
  for (const entry of entries) {
    feed(entry.title)
    feed(entry.summary)
  }
  for (const body of bodies) feed(body)
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^#{1,6}\s/.test(line) && !/^<!--/.test(line))
    .map((line) => line.replace(/^[-*+]\s+/, '').trim())
  if (!lines.length) return { ok: false, coverage: 0, stray: [], reason: 'empty' }
  const stray = []
  let hit = 0
  let total = 0
  for (const line of lines) {
    const tokens = titleTokens(line)
    if (!tokens.length) continue
    let inside = 0
    for (const token of tokens) if (corpus.has(token)) inside += 1
    hit += inside
    total += tokens.length
    if (inside / tokens.length < coverage) stray.push({ line, coverage: Number((inside / tokens.length).toFixed(2)) })
  }
  if (!total) return { ok: false, coverage: 0, stray: [], reason: 'no-tokens' }
  const ratio = hit / total
  return {
    ok: !stray.length && ratio >= coverage,
    coverage: Number(ratio.toFixed(2)),
    stray,
    reason: stray.length ? 'stray-lines' : ratio >= coverage ? '' : 'low-coverage',
  }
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
 * `rewrite` 是语义路径（默认不给 = 走机械路径）。它接收
 * `{entries, bodies}` 返回重写后的正文；返回值要过 `verifyRewrite`，
 * 过不了就退回 `mechanicalBody`，并把原因记进 `merged[].fallback`。
 * 这样「模型坏了」最坏也只是少一次压缩，不会往记忆里塞没人说过的话。
 *
 * @param {string} root
 * @param {{apply?: boolean, tag?: string, minGroup?: number, threshold?: number, paragraphs?: boolean, rewrite?: Function}} options
 */
export async function runConsolidate(
  root,
  { apply = false, tag = '', minGroup = 3, threshold = 0.5, paragraphs = true, rewrite = null } = {},
) {
  const nodes = await loadIndex(root)
  // 首段判据要读正文：只读一次，读不出来的（文件丢了）当空串，不影响标题判据。
  const bodyCache = new Map()
  if (paragraphs) {
    for (const entry of nodes) bodyCache.set(entry.id, (await readNodeBody(root, entry)) ?? '')
  }
  const groups = planConsolidation(nodes, { minGroup, threshold, tag, bodies: paragraphs ? bodyCache : null })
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
    const sources = []
    for (const id of group.ids) {
      const entry = current.find((node) => node.id === id)
      if (!entry) continue
      entries.push(entry)
      sources.push(await readNodeBody(root, entry))
    }
    if (entries.length < 2) continue
    const title = entries[0].title ?? entries[0].id
    const id = nextNodeId(current, title)
    const summary = entries.map((entry) => String(entry.summary ?? '').trim()).filter(Boolean).join('；').slice(0, 400)
    // 机械路径永远先算出来：它既是默认结果，也是语义路径失败时的兜底。
    const mechanical = mechanicalBody({ entries, bodies: sources })
    let body = mechanical
    let semantic = null
    if (typeof rewrite === 'function') {
      const candidate = await Promise.resolve(rewrite({ entries, bodies: sources })).catch((error) => ({ error }))
      const text = typeof candidate === 'string' ? candidate : candidate?.body
      if (typeof text === 'string' && text.trim()) {
        const verdict = verifyRewrite(text, { entries, bodies: sources })
        // 过了就留出处的脚注：语义路径会重排正文，来源链接得由这里补上。
        if (verdict.ok) {
          body = `${text.trim()}\n\n${SECTION.source}\n\n${entries.map((entry) => `- \`${entry.id}\`（${entry.title ?? entry.id}）`).join('\n')}\n`
          semantic = { coverage: verdict.coverage }
        } else {
          semantic = { rejected: verdict.reason, coverage: verdict.coverage, stray: verdict.stray.slice(0, 3) }
        }
      } else {
        semantic = { rejected: candidate?.error ? 'error' : 'empty', error: String(candidate?.error?.message ?? '').slice(0, 200) }
      }
    }
    const tags = [...new Set(entries.flatMap((entry) => entry.tags ?? []))]
    const written = await writeNode(
      root,
      { id, title, summary, tags, body, consolidatedFrom: group.ids },
      'consolidate',
    )
    let marked = 0
    for (const entry of entries) if (await markSuperseded(root, entry.id, written.id)) marked += 1
    merged.push({ id: written.id, from: group.ids, superseded: marked, ...(semantic ? { semantic } : {}) })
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
/**
 * 一条记忆的正文里是否有可核对的实质内容。
 * 关键词标题（证据/出处）是快速通道；否则看「去掉标题行后的正文长度」——
 * 扎实的记忆会展开复现/修法/出处，空壳记忆只有标题重复。阈值刻意保守：
 * 只用来把「单条但有料」从盲区里摘出去，宁可漏摘也不把空壳当扎实。
 */
const THIN_BODY_MIN_CHARS = 120
function hasEvidence(node, bodies) {
  if ((node?.consolidatedFrom ?? []).length) return true
  const body = typeof bodies === 'function' ? bodies(node) : bodyOf(bodies, node?.id)
  if (!body) return false
  const text = String(body)
  if (/(?:^|\n)\s*#{1,6}\s*(?:证据|出处|反例|结论)/.test(text)) return true
  const substantive = text.split('\n').filter((line) => !/^\s*#{1,6}\s/.test(line)).join('').trim()
  return substantive.length >= THIN_BODY_MIN_CHARS
}

export function blindSpots(nodes, { now = Date.now(), staleDays = 90, limit = 5, bodies = null } = {}) {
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
      // 只有一条但正文已有证据/出处，不算「记性不牢」——避免把扎实记忆误报为盲区。
      if (!hasEvidence(live[0], bodies)) items.push({ tag, kind: 'thin', count: 1 })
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
    if (item.kind === 'thin') return `${item.tag}（只有 1 条且缺证据）`
    return `${item.tag}（${item.days} 天没有新证据）`
  })
  return `- 盲区：${parts.join('、')} —— 动手前先 \`pdsh_memory_search\`，查不到就先问人，不要凭印象断言。`
}
