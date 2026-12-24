/**
 * 记忆节点自动合并（auto-consolidation）：把关联小点再蒸馏成大点。
 *
 * 与 `consolidate.js`（手动、同 tag + 标题近似）的区别：
 *   - 按「主题相关性」找关联点，不要求同一个 tag、也不要求标题字面相似：
 *     TF-IDF 加权余弦（标题权重 3、tag 1.5、摘要 1）+ 至少 2 个稀有锚点词
 *     （中文 3-gram / 拉丁长词，df ≤ max(8, 3% 节点数)），再按「与簇内所有
 *     成员的平均相似度」凝聚，避免链式误连；
 *   - 默认自动跑（存入记忆后），不需要人肉想起 pdsh_memory_consolidate；
 *   - 产出是一条**大点**：把组内所有成员的标题、摘要、正文收进同一节点，
 *     旧节点标 `superseded`；正文用语义重写（模型只许压缩、逐行回查来源）
 *     或机械兜底（结论 / 证据 / 反例 / 出处），绝不发明新事实。
 *
 * 三组硬约束（防止把记忆库合坏）：
 *   1. 流程台账不合并（工单 / 反思 / 中途蒸馏 / 压缩检查点 / 漫游采集），
 *      它们是过程记录，不是知识；带 conflict / stale / superseded 的也不碰。
 *   2. 未裁决的矛盾（同一件事相反说法）不合并：合并会把两条相反的话压成
 *      一句含糊的话，交给 accommodation 裁决。
 *   3. 每轮最多合并 `maxGroups` 组、每组最多 `maxGroupSize` 条，且输出正文
 *      有长度上限；自动合并失败一律 fail-open，绝不影响原始写入。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { MEMORY_BRANCH, commitPathsToBranch, ensureBranch, nodesDir, nowIso, slug } from './core.js'
import { polarityOf } from './accommodate.js'
import { buildIndex, loadIndex, readNodeBody, writeNode } from './memory.js'
import { jaccard, titleTokens } from './similarity.js'

/** 流程台账：这些是自动机制留下的过程痕迹，不是可蒸馏的知识。 */
export const LEDGER_TITLE_RE = /^(?:工单[:：]|压缩检查点|中途蒸馏[:：]|反思[:：]|提交git$)/u
export const LEDGER_SUMMARY_RE = /外部网页漫游采集|本轮以「.*」收尾，已蒸馏|（任务中途蒸馏：上下文即将压缩）|折叠 \d+ 条事件/u

const STOP_LATIN = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'not', 'are', 'was', 'but', 'can', 'all',
  'out', 'new', 'old', 'use', 'used', 'using', 'into', 'over', 'after', 'before', 'when', 'then',
  'than', 'only', 'default', 'true', 'false', 'json', 'http', 'https', 'com', 'www', 'fixed',
  'fix', 'pdsh',
])

/** 主题词元：拉丁词 + 中文 3-gram（精度）+ 2-gram（召回，权重低）。 */
export function topicTokens(text, { stopLatin = STOP_LATIN } = {}) {
  const s = String(text ?? '')
    .toLowerCase()
    .replace(/^\d{4}-\d{2}-\d{2}(?:-\d{1,3})?\s*[-_:·]?\s*/u, '')
  const out = []
  for (const w of s.match(/[a-z][a-z0-9_]{1,}|[a-z0-9]{2,}/g) ?? []) {
    if (!stopLatin.has(w) && !/^\d+$/.test(w)) out.push(`L:${w}`)
  }
  for (const run of s.match(/[\u3400-\u9fff]+/g) ?? []) {
    for (let i = 0; i < run.length - 2; i += 1) {
      const tg = run.slice(i, i + 3)
      if (!/^[的了和与在是不没有要可以把被]/u.test(tg) && !/[的了和与在是不]$/u.test(tg)) out.push(`T:${tg}`)
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2)
      if (!/^[的了和与在是不没有要可以把被]/u.test(bg) && !/[的了和与在是不]$/u.test(bg)) out.push(`B:${bg}`)
    }
  }
  return [...new Set(out)]
}

/** 一条节点能不能进自动合并的候选池。 */
export function isKnowledgeNode(node) {
  if (!node?.id || String(node.superseded ?? '').trim()) return false
  if ((node.conflict ?? []).length || String(node.stale ?? '').trim()) return false
  if (LEDGER_TITLE_RE.test(String(node.title ?? ''))) return false
  if (LEDGER_SUMMARY_RE.test(String(node.summary ?? ''))) return false
  if (!String(node.summary ?? '').trim()) return false
  return true
}

/** 两条节点是否可能互相矛盾（极性与标题都撞上）— 矛盾留给 accommodation。 */
export function hasOpposingPolarity(left, right) {
  const a = polarityOf(`${left.title ?? ''} ${left.summary ?? ''}`)
  const b = polarityOf(`${right.title ?? ''} ${right.summary ?? ''}`)
  if (!a || !b || a === b) return false
  return jaccard(titleTokens(left.title), titleTokens(right.title)) >= 0.6
}

/**
 * 用全库词频给候选节点建向量与稀有锚点。
 * 纯函数，输入越小越便宜；只有候选池 ≥ minGroup 条才值得建。
 */
export function buildTopicVectors(nodes) {
  const df = new Map()
  const docs = nodes.map((node) => {
    const tf = new Map()
    const add = (tokens, weight) => {
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + weight)
    }
    add(topicTokens(node.title), 3)
    add(topicTokens((node.tags ?? []).join(' ')), 1.5)
    add(topicTokens(node.summary), 1)
    for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1)
    return tf
  })
  const total = nodes.length
  const idf = new Map([...df].map(([token, count]) => [token, Math.log(1 + (total + 1) / (count + 1))]))
  // 锚点：文档频率够低、又足以指称一个主题（中文 3-gram 或拉丁长词）。
  const maxAnchorDf = Math.max(8, Math.ceil(total * 0.03))
  const anchors = docs.map((tf) =>
    [...tf.keys()].filter(
      (token) => df.get(token) <= maxAnchorDf && (token.startsWith('T:') || (token.startsWith('L:') && token.slice(2).length >= 3)),
    ),
  )
  const vectors = docs.map((tf) => {
    const map = new Map()
    let norm = 0
    for (const [token, weight] of tf) {
      // 常见词（词频 > 25%）按 idf 自然压低权重即可，不硬性砸到 0.05：
      // 小语料里罕见锚点词的 idf 本来就很高，把它砸掉反而会让向量只剩噪音。
      const value = weight * idf.get(token) * (token.startsWith('B:') ? 0.3 : 1)
      map.set(token, value)
      norm += value * value
    }
    return { map, norm: Math.sqrt(norm) || 1 }
  })
  return { vectors, anchors }
}

function pairScore(model, i, j) {
  const a = model.vectors[i]
  const b = model.vectors[j]
  const small = a.map.size < b.map.size ? a.map : b.map
  const big = small === a.map ? b.map : a.map
  let dot = 0
  for (const [token, value] of small) {
    const other = big.get(token)
    if (other) dot += value * other
  }
  const cos = dot / (a.norm * b.norm)
  const left = new Set(model.anchors[i])
  const right = model.anchors[j]
  let shared = 0
  for (const token of right) if (left.has(token)) shared += 1
  // 小语料下余弦会被「只属于自己」的稀有词稀释，关联度必须主要靠共享锚点；
  // 余弦只做同一主题内部的精排。
  const overlap = shared / Math.max(1, Math.min(model.anchors[i].length, right.length))
  return { cos, shared, score: 0.3 * cos + 0.7 * overlap }
}

/**
 * 找出关联小点分组。
 *
 * 贪心凝聚：一个候选必须同时与簇内**所有**成员共享至少 `minShared` 个稀有锚点、
 * 且平均余弦 ≥ `threshold`，才并入该簇。这样主题会聚成组，又不会像连通分量
 * 那样顺着弱边一路串成无关大杂烩。
 *
 * @returns {Array<{ids: string[], titles: string[], average: number}>}
 */
export function planAutoConsolidation(nodes, { threshold = 0.15, minShared = 2, minGroup = 2, maxGroupSize = 8, maxGroups = 6 } = {}) {
  const candidates = (Array.isArray(nodes) ? nodes : []).filter(isKnowledgeNode)
  if (candidates.length < Math.max(2, minGroup)) return []
  const model = buildTopicVectors(candidates)
  const groups = []
  const used = new Set()
  for (let i = 0; i < candidates.length; i += 1) {
    if (used.has(i)) continue
    const members = [i]
    for (let j = i + 1; j < candidates.length; j += 1) {
      if (used.has(j) || members.length >= maxGroupSize) continue
      if (members.some((m) => hasOpposingPolarity(candidates[m], candidates[j]))) continue
      let sum = 0
      let ok = true
      for (const m of members) {
        const score = pairScore(model, m, j)
        if (score.shared < minShared) {
          ok = false
          break
        }
        sum += score.score
      }
      if (ok && sum / members.length >= threshold) members.push(j)
    }
    if (members.length >= Math.max(2, minGroup)) {
      members.forEach((m) => used.add(m))
      const average = members.length > 1
        ? members.slice(1).reduce((sum, m) => sum + pairScore(model, members[0], m).score, 0) / (members.length - 1)
        : 0
      groups.push({
        ids: members.map((m) => candidates[m].id),
        titles: members.map((m) => candidates[m].title ?? candidates[m].id),
        average: Number(average.toFixed(3)),
      })
    }
    if (groups.length >= maxGroups) break
  }
  return groups
}

/** 提炼主题标题：从组内高频标签/拉丁词/完整中文词里挑，不拼半截 3-gram。 */
export function mechanicalBigTitle(entries, fallback = '') {
  const counts = new Map()
  const add = (word, weight = 1) => {
    const clean = String(word ?? '').trim().toLowerCase()
    if (!clean || clean.length < 2 || clean.length > 12 || STOP_LATIN.has(clean)) return
    if (/^[\d.\-_]+$/.test(clean)) return
    counts.set(clean, (counts.get(clean) ?? 0) + weight)
  }
  for (const entry of entries) {
    for (const tag of entry.tags ?? []) add(tag, 1)
    for (const word of String(entry.title ?? '').match(/[a-z][a-z0-9_]{2,}/gi) ?? []) add(word, 2)
    for (const run of String(entry.title ?? '').match(/[\u3400-\u9fff]{2,6}/g) ?? []) add(run, 1)
  }
  const picked = [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([word]) => word)
  if (picked.length >= 2) return `${picked.join(' · ')}（合并 ${entries.length} 条）`.slice(0, 32)
  return String(fallback || entries[0]?.title || '合并记忆').slice(0, 32)
}

/** 大点标签：只留组内至少出现两次的共同标签，避免长尾标签稀释 BM25 与注入目录。 */
export function commonTags(entries) {
  const counts = new Map()
  for (const entry of entries) {
    for (const tag of new Set((entry.tags ?? []).map((t) => String(t ?? '').trim()).filter(Boolean))) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return [...counts.entries()].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1]).map(([tag]) => tag)
}

/** 大点摘要：不等同于把所有小点摘要拼起来——目录里只放一句主题总览。 */
export function mechanicalBigSummary(entries, title) {
  const lead = entries[0]?.summary ? String(entries[0].summary).replace(/\s+/g, ' ').trim() : ''
  const common = String(title ?? '').replace(/（合并 \d+ 条）$/, '').trim()
  const one = lead ? `${common}：${lead}` : common
  return `${one}（合并 ${entries.length} 条小点）`.slice(0, 120)
}

/** 机械大点正文：只从来源里搬运并去重，不写任何新句子。 */
export function bigPointBody({ entries = [], bodies = [] } = {}) {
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
      const line = raw.trim().replace(/^[-*+]\s+/, '').trim()
      if (!line || /^#{1,6}\s/.test(line) || /^<!--/.test(line) || line.length < 8) continue
      if (/(不要|别用|避免|坑|失败|报错|不能|禁止|无效|不成立)/.test(line)) push(counters, line)
      else push(evidence, line)
    }
  })
  const lines = []
  if (conclusions.length) lines.push('## 结论', '', ...conclusions.map((item) => `- ${item}`), '')
  if (evidence.length) lines.push('## 证据', '', ...evidence.slice(0, 40).map((item) => `- ${item}`), '')
  if (counters.length) lines.push('## 反例与失效条件', '', ...counters.slice(0, 20).map((item) => `- ${item}`), '')
  lines.push('## 出处', '', ...entries.map((entry) => `- \`${entry.id}\`（${entry.title ?? entry.id}）`))
  return `${lines.join('\n').trim()}\n`
}

/** 语义重写的提示词：把若干关联小点压成一条大点，输出结构化 JSON。 */
export function buildBigPointPrompt({ entries = [], bodies = [] } = {}) {
  const sources = entries.map((entry, index) => {
    const body = String(bodies[index] ?? '').trim()
    return `【${entry.id}】标题：${entry.title ?? entry.id}\n摘要：${String(entry.summary ?? '').trim() || '（无）'}\n正文：\n${body || '（无）'}`
  })
  return {
    system: [
      '你是 PowerDSH 的记忆巩固器。把若干条关联小点蒸馏成**一条大点**，供以后直接照做。',
      '硬约束（违反即作废）：',
      '- 只能压缩，不能发明：可以删重复、归并同类、改语序，但不许出现来源里没有的事实、命令、路径、版本号。',
      '- 不许加「建议」「可能」「一般来说」这类来源里没有的判断；原文里的坑、报错、反例必须保留。',
      '- 一律用中文。',
      '只输出一个 JSON 对象，不要解释，不要 markdown 代码块：',
      '{"title":"≤32字的主题大点标题","summary":"≤120字的一句话总览","body":"## 结论\\n- ...\\n\\n## 证据\\n- ...\\n\\n## 反例与失效条件\\n- ..."}',
    ].join('\n'),
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: `待合并的关联小点（${entries.length} 条）：\n\n${sources.join('\n\n')}` }],
      },
    ],
  }
}

/** 从模型回复里取出第一个 JSON 对象（容错代码块与前后废话）。 */
export function parseBigPoint(text) {
  const raw = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
  const candidates = [raw]
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const title = String(parsed.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 32)
      const summary = String(parsed.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
      const body = String(parsed.body ?? '').trim().slice(0, 6000)
      if (title && summary && body) return { title, summary, body }
    } catch {
      /* next candidate */
    }
  }
  return null
}

/** 逐行回查来源语料：词元覆盖率不足就拒收，退回机械路径。 */
export function verifyBigPoint(text, { entries = [], bodies = [] } = {}, { coverage = 0.8 } = {}) {
  const corpus = new Set()
  const feed = (value) => {
    for (const token of topicTokens(value)) corpus.add(token)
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
    const tokens = topicTokens(line)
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

async function markSuperseded(root, id, newId) {
  // 用 nodesDir：全局记忆（~global）落在 ~/.dsh/powerdsh/nodes，不是 <root>/.pdsh。
  const file = path.join(nodesDir(root), `${id}.md`)
  const text = await fs.readFile(file, 'utf8').catch(() => null)
  if (text === null) return false
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return false
  const kept = match[1].split(/\r?\n/).filter((line) => !/^\s*superseded\s*:/.test(line))
  kept.push(`superseded: ${newId}`)
  await fs.writeFile(file, ['---', ...kept, '---', match[2]].join('\n'), 'utf8')
  return true
}

function nextNodeId(nodes, title) {
  const base = `${nowIso().slice(0, 10)}-${slug(title, 32)}`
  const taken = new Set(nodes.map((node) => node.id))
  let id = base
  let seq = 2
  while (taken.has(id)) {
    id = `${base}-${seq}`
    seq += 1
  }
  return id
}

/**
 * 自动合并一次。默认只报告（apply=false），自动链路显式传 apply=true。
 *
 * `rewrite` 接收 `{entries, bodies}` 返回 `{title, summary, body}`（或正文字符串），
 * 过 `verifyBigPoint` 才采用语义结果；失败退回 `bigPointBody` 机械路径。
 */
export async function runAutoConsolidate(
  root,
  { apply = false, threshold = 0.15, minShared = 2, minGroup = 2, maxGroupSize = 8, maxGroups = 6, rewrite = null } = {},
) {
  const nodes = await loadIndex(root)
  const groups = planAutoConsolidation(nodes, { threshold, minShared, minGroup, maxGroupSize, maxGroups })
  const plan = {
    nodes: nodes.length,
    groups,
    candidates: groups.reduce((sum, group) => sum + group.ids.length, 0),
    reducible: groups.reduce((sum, group) => sum + group.ids.length - 1, 0),
  }
  if (!apply || !groups.length) {
    return { ...plan, applied: false, note: groups.length ? '只报告：传 apply=true 才真的合并' : '没有可合并的关联小点' }
  }

  const merged = []
  let current = nodes
  for (const group of groups) {
    const entries = []
    const bodies = []
    for (const id of group.ids) {
      const entry = current.find((node) => node.id === id)
      if (!entry || !isKnowledgeNode(entry)) continue
      entries.push(entry)
      bodies.push((await readNodeBody(root, entry)) ?? '')
    }
    if (entries.length < 2) continue
    // 组内临时再查一次矛盾：宁可跳过，也不把相反说法压成一条。
    if (entries.some((a, i) => entries.slice(i + 1).some((b) => hasOpposingPolarity(a, b)))) continue
    const mechanical = bigPointBody({ entries, bodies })
    let title = mechanicalBigTitle(entries)
    let summary = mechanicalBigSummary(entries, title)
    let body = mechanical
    let semantic = null
    if (typeof rewrite === 'function') {
      const candidate = await Promise.resolve(rewrite({ entries, bodies })).catch((error) => ({ error }))
      // 模型可能吐结构化 JSON，也可能吐纯 markdown 正文；两者都过同一道回查。
      const parsed = typeof candidate === 'string'
        ? parseBigPoint(candidate) ?? (candidate.trim() ? { title, summary, body: candidate.trim() } : null)
        : candidate && !candidate.error && candidate.title && candidate.summary && candidate.body
          ? candidate
          : parseBigPoint(candidate?.body ?? candidate?.text) ?? (candidate?.error ? null : null)
      if (parsed) {
        const verdict = verifyBigPoint(parsed.body, { entries, bodies })
        if (verdict.ok) {
          title = parsed.title
          summary = parsed.summary
          const source = `## 出处\n\n${entries.map((entry) => `- \`${entry.id}\`（${entry.title ?? entry.id}）`).join('\n')}\n`
          body = `${parsed.body.trim()}\n\n${source}`
          semantic = { coverage: verdict.coverage }
        } else {
          semantic = { rejected: verdict.reason, coverage: verdict.coverage, stray: verdict.stray.slice(0, 3) }
        }
      } else {
        semantic = { rejected: candidate?.error ? 'error' : 'unparsable', error: String(candidate?.error?.message ?? '').slice(0, 200) }
      }
    }
    const id = nextNodeId(current, title)
    const tags = commonTags(entries)
    const written = await writeNode(
      root,
      { id, title, summary, tags, body, consolidatedFrom: entries.map((entry) => entry.id) },
      'auto-consolidate',
    )
    let superseded = 0
    for (const entry of entries) if (await markSuperseded(root, entry.id, written.id)) superseded += 1
    merged.push({ id: written.id, from: entries.map((entry) => entry.id), superseded, ...(semantic ? { semantic } : {}) })
    current = [...current, { ...written, superseded: '', stale: '', conflict: [], tags }]
  }
  await buildIndex(root, { force: true })
  const after = await loadIndex(root)
  return {
    ...plan,
    applied: true,
    merged,
    // 旧节点保留在磁盘上以便追溯，所以文件总数会 +1；真正衡量「记忆变少」的是
    // 现行节点数（live）与注入目录条数，两者都因合并而下降。
    nodesBefore: nodes.length,
    nodesAfter: after.length,
    liveBefore: nodes.filter((node) => !String(node.superseded ?? '').trim()).length,
    mergedNodes: merged.reduce((sum, item) => sum + item.superseded, 0),
    live: after.filter((node) => !String(node.superseded ?? '').trim()).length,
    liveReduced: nodes.filter((node) => !String(node.superseded ?? '').trim()).length - after.filter((node) => !String(node.superseded ?? '').trim()).length,
  }
}

/** 自动合并的提交说明与分支自愈（与 pdsh_distill 同口径）。 */
export async function commitAutoConsolidate(root, report) {
  if (!report?.applied || !report.merged?.length) return { ok: true, changed: false }
  const ensured = await ensureBranch(root, MEMORY_BRANCH, 'HEAD')
  const commit = await commitPathsToBranch(
    root,
    MEMORY_BRANCH,
    ['.pdsh'],
    `pdsh: auto-consolidate ${report.mergedNodes} nodes into ${report.merged.length} big points`,
  )
  return { ok: ensured.ok && commit.ok, branch: ensured, commit }
}
