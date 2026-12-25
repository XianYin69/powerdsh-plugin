/** Memory store: append-only journal, distilled markdown nodes, derived index, retrieval. */
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  MEMORY_BRANCH,
  commitPathsToBranch,
  estimateTokens,
  exists,
  git,
  indexDir,
  journalDir,
  loadState,
  mergeBranchInto,
  nodesDir,
  nowIso,
  pdshDir,
  readJson,
  resolveScopedPath,
  revParse,
  saveState,
  sha1,
  slug,
  tagCommit,
  tasksDir,
  writeJson,
  writeText,
} from './core.js'
import { formatDirectoryEntry } from './compress.js'
import { slimDirectory } from './slim.js'
import { mechanicalJournalNodes, mechanicalTurnNode } from './distill.js'
import { jaccard, titleTokens } from './similarity.js'

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()

// ------------------------------------------------------------------ journal

export function journalPathFor(root, taskId) {
  return path.join(journalDir(root), `${nowIso().slice(0, 10)}-${taskId}.md`)
}

export async function appendJournal(root, taskId, text) {
  const file = journalPathFor(root, taskId)
  const head = (await exists(file)) ? '' : `# Journal ${taskId}\n\n`
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.appendFile(file, `${head}${text.trim()}\n\n`, 'utf8')
  return file
}

/**
 * Keep an ad-hoc journal from growing without bound.
 *
 * A task's journal is deleted when the task closes; the ad-hoc one has no closing
 * event, and every turn-end snapshot commits it to the memory branch — so without
 * this it grows for as long as the project lives (37 KB in one afternoon here).
 * Only the newest `keepTurns` turn sections are retained.
 */
export async function trimJournal(root, taskId, keepTurns = 40) {
  if (String(taskId) !== 'ad-hoc') return { trimmed: 0 }
  const dir = journalDir(root)
  for (const entry of await fs.readdir(dir).catch(() => [])) {
    if (!entry.endsWith('-ad-hoc.md')) continue
    const file = path.join(dir, entry)
    const text = await fs.readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    const parts = text.split(/\n(?=### )/)
    const head = parts[0]
    const turns = parts.slice(1)
    if (turns.length <= keepTurns) return { trimmed: 0 }
    const kept = turns.slice(-keepTurns)
    await writeText(file, `${head}${kept.join('\n')}`)
    return { trimmed: turns.length - kept.length, kept: kept.length }
  }
  return { trimmed: 0 }
}

/** The journal text of one task, before it is deleted. */
export async function readJournalText(root, taskId) {
  const dir = journalDir(root)
  const parts = []
  for (const entry of (await fs.readdir(dir).catch(() => [])).sort()) {
    if (!entry.endsWith(`-${taskId}.md`)) continue
    parts.push(await fs.readFile(path.join(dir, entry), 'utf8').catch(() => ''))
  }
  return parts.join('\n').trim()
}

async function deleteJournal(root, taskId) {
  const removed = []
  const dir = journalDir(root)
  for (const entry of await fs.readdir(dir).catch(() => [])) {
    if (!entry.endsWith(`-${taskId}.md`)) continue
    await fs.rm(path.join(dir, entry), { force: true })
    removed.push(entry)
  }
  return removed
}

// -------------------------------------------------------------------- nodes

export function parseNodeFile(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { meta: {}, body: text }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    meta[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return { meta, body: match[2] }
}

export async function writeNode(root, node, taskId) {
  const created = node.created ?? nowIso()
  let id = node.id ?? `${created.slice(0, 10)}-${slug(node.title, 32)}`
  // 同一天同标题会撞 id，默认是"覆盖"（同一条记忆的更新）。但**不能覆盖已被巩固
  // 取代的节点**：覆盖会把 superseded 标记抹掉，等于让它复活——实测过，清完历史
  // 之后一轮反思就把其中一条又写回来了。
  if (!node.id) {
    const existing = await readJson(path.join(indexDir(root), 'nodes', `${id}.json`), null)
    const retired = existing && (String(existing.superseded ?? '').trim() || (existing.conflict ?? []).length)
    if (retired) {
      let seq = 2
      let candidate = `${id}-${seq}`
      while (await exists(path.join(nodesDir(root), `${candidate}.md`))) {
        seq += 1
        candidate = `${id}-${seq}`
      }
      id = candidate
    }
  }
  const title = oneLine(node.title) || id
  const summary = oneLine(node.summary)
  const tags = (node.tags ?? []).map(oneLine).filter(Boolean)
  // 巩固相关的两个字段是可选的：没有就是普通节点，解析端按空值处理。
  const extra = []
  if (node.superseded) extra.push(`superseded: ${oneLine(node.superseded)}`)
  if (Array.isArray(node.consolidatedFrom) && node.consolidatedFrom.length) {
    extra.push(`consolidatedFrom: ${node.consolidatedFrom.map(oneLine).join(', ')}`)
  }
  if (Array.isArray(node.conflict) && node.conflict.length) {
    extra.push(`conflict: ${node.conflict.map(oneLine).join(', ')}`)
  }
  const front = [
    '---',
    `id: ${id}`,
    `title: ${title}`,
    `summary: ${summary}`,
    `tags: ${tags.join(', ')}`,
    `task: ${taskId}`,
    `created: ${created}`,
    ...extra,
    '---',
  ].join('\n')
  const body = `${front}\n\n# ${title}\n\n${summary ? `${summary}\n\n` : ''}${String(node.body ?? '').trim()}\n`
  const file = path.join(nodesDir(root), `${id}.md`)
  await writeText(file, body)
  const entry = { id, title, summary, tags, task: taskId, created, file: `.pdsh/nodes/${id}.md`, hash: sha1(body) }
  if (node.stale) entry.stale = String(node.stale)
  if (node.superseded) entry.superseded = String(node.superseded)
  if (Array.isArray(node.consolidatedFrom) && node.consolidatedFrom.length) entry.consolidatedFrom = node.consolidatedFrom
  if (Array.isArray(node.conflict) && node.conflict.length) entry.conflict = node.conflict
  await writeJson(path.join(indexDir(root), 'nodes', `${id}.json`), entry)
  return entry
}

/**
 * 写入时查重：新蒸馏的节点如果和现存节点讲的是同一件事，**改写那一条**，不新建。
 *
 * 这是「只增不减」最根本的修法——事后合并是补救，写入时就收敛才是习惯。
 * 判据只看标题词元（Jaccard ≥ 阈值），确定性、不猜语义；阈值 0 表示关掉查重。
 *
 * @returns {Promise<{action: 'created'|'rewrote', id: string, entry: object, score?: number}>}
 */
export async function upsertNode(root, node, taskId, { threshold = 0.7, mode = 'append' } = {}) {
  const limit = Number(threshold)
  if (!(limit > 0)) {
    const entry = await writeNode(root, node, taskId)
    return { action: 'created', id: entry.id, entry }
  }
  const nodes = await loadIndex(root)
  const mine = titleTokens(node.title)
  let best = null
  for (const entry of nodes) {
    if (String(entry.superseded ?? '').trim()) continue
    if ((entry.conflict ?? []).length) continue
    const score = jaccard(mine, titleTokens(entry.title))
    if (score >= limit && (!best || score > best.score)) best = { entry, score }
  }
  if (!best) {
    const entry = await writeNode(root, node, taskId)
    return { action: 'created', id: entry.id, entry }
  }
  const entry = await rewriteNode(root, best.entry, node, taskId, { mode })
  if (!entry) {
    const fresh = await writeNode(root, node, taskId)
    return { action: 'created', id: fresh.id, entry: fresh }
  }
  return { action: 'rewrote', id: entry.id, entry, score: Number(best.score.toFixed(2)) }
}

/**
 * 改写一条已有节点：id / 标题 / created 不变（id 与标题 slug 绑着，换了会让目录去重失效），
 * 更新摘要与标签，正文把这次的证据接在后面（旧的保留在「早先的记录」里）。
 *
 * 只动这一条，不碰别的节点；正文总长封顶，避免改写把一条记忆撑成一篇文档。
 */
export async function rewriteNode(root, entry, node, taskId, { maxChars = 12000, mode = 'append' } = {}) {
  const file = path.join(nodesDir(root), `${entry.id}.md`)
  const text = await fs.readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  const { meta, body: previousBody } = parseNodeFile(text)
  const title = oneLine(meta.title ?? entry.title) || entry.id
  const summary = oneLine(node.summary ?? meta.summary ?? '')
  const oldTags = meta.tags ? meta.tags.split(',').map((tag) => tag.trim()).filter(Boolean) : entry.tags ?? []
  const tags = [...new Set([...oldTags, ...(node.tags ?? []).map(oneLine).filter(Boolean)])]
  const created = meta.created ?? entry.created ?? nowIso()
  const rewrites = Number(meta.rewrites ?? 0) + 1
  const fresh = String(node.body ?? '').trim()
  const previous = String(previousBody ?? '').trim()
  // append = 证据累积（任务收尾）；replace = 同一件事的最新结论（每轮反思），
  // 旧正文不保留，否则一轮一条反思会把节点撑成一部编年史。
  const merged =
    mode === 'replace'
      ? fresh || previous
      : fresh && previous && !previous.includes(fresh)
        ? `${fresh}\n\n## 早先的记录\n\n${previous}`
        : fresh || previous
  const body = merged.length > maxChars ? `${merged.slice(0, maxChars)}\n\n（已截断，原长 ${merged.length} 字符）` : merged
  const updated = nowIso()
  const front = [
    '---',
    `id: ${entry.id}`,
    `title: ${title}`,
    `summary: ${summary}`,
    `tags: ${tags.join(', ')}`,
    `task: ${meta.task ?? entry.task ?? ''}`,
    `created: ${created}`,
    `updated: ${updated}`,
    `lastTask: ${taskId ?? ''}`,
    `rewrites: ${rewrites}`,
    '---',
  ].join('\n')
  const content = `${front}\n\n# ${title}\n\n${summary ? `${summary}\n\n` : ''}${body}\n`
  await writeText(file, content)
  const next = { ...entry, title, summary, tags, updated, rewrites, lastTask: taskId ?? '', hash: sha1(content) }
  await writeJson(path.join(indexDir(root), 'nodes', `${entry.id}.json`), next)
  return next
}

export async function loadIndex(root) {
  const dir = path.join(indexDir(root), 'nodes')
  const entries = []
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.endsWith('.json')) continue
    const entry = await readJson(path.join(dir, name), null)
    if (entry?.id) entries.push(entry)
  }
  entries.sort((a, b) => (b.created ?? '').localeCompare(a.created ?? '') || String(a.id).localeCompare(String(b.id)))
  return entries
}

/** Rebuild the derived index from the markdown truth. Returns a health report. */
export async function buildIndex(root, { force = false } = {}) {
  const dir = nodesDir(root)
  await fs.mkdir(path.join(indexDir(root), 'nodes'), { recursive: true })
  const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.md'))
  const seen = new Set()
  let written = 0
  let unchanged = 0
  for (const name of files) {
    const file = path.join(dir, name)
    const text = await fs.readFile(file, 'utf8')
    const { meta } = parseNodeFile(text)
    const id = meta.id ?? name.replace(/\.md$/, '')
    seen.add(id)
    const hash = sha1(text)
    const target = path.join(indexDir(root), 'nodes', `${id}.json`)
    const previous = await readJson(target, null)
    if (!force && previous?.hash === hash) {
      unchanged += 1
      continue
    }
    await writeJson(target, {
      id,
      title: meta.title ?? id,
      summary: meta.summary ?? '',
      tags: meta.tags ? meta.tags.split(',').map((t) => t.trim()).filter(Boolean) : [],
      task: meta.task ?? '',
      created: meta.created ?? '',
      // 漂移标记也要进索引：检索降权靠它，不能只存在 markdown 里。
      stale: meta.stale ?? '',
      // 巩固产物：被哪条新节点取代，以及这条节点由哪些旧节点合并而来。
      superseded: meta.superseded ?? '',
      consolidatedFrom: meta.consolidatedFrom ? meta.consolidatedFrom.split(',').map((item) => item.trim()).filter(Boolean) : [],
      // 未裁决的矛盾：两边都不进注入目录，等 pdsh_memory_accommodate 裁决。
      conflict: meta.conflict ? meta.conflict.split(',').map((item) => item.trim()).filter(Boolean) : [],
      file: `.pdsh/nodes/${name}`,
      hash,
    })
    written += 1
  }
  let removed = 0
  for (const name of await fs.readdir(path.join(indexDir(root), 'nodes')).catch(() => [])) {
    if (!name.endsWith('.json')) continue
    if (seen.has(name.replace(/\.json$/, ''))) continue
    await fs.rm(path.join(indexDir(root), 'nodes', name), { force: true })
    removed += 1
  }
  return {
    ok: true,
    markdown: files.length,
    written,
    unchanged,
    removed,
    stale: written + removed,
    // After this run the index matches the markdown by construction.
    consistent: true,
  }
}

// ----------------------------------------------------------------- retrieval

/** 漂移过的节点降权系数：还能召回，但不该压过体检通过的节点。 */
const STALE_WEIGHT = 0.35
/**
 * 被巩固取代的节点：还能召回（追溯"以前是这么想的"），但优先级低于现行结论。
 * 比 stale 高——它是被新证据正常推翻，不是引用失效。
 */
const SUPERSEDED_WEIGHT = 0.5
/** 未裁决的矛盾：能检索到（要看两边原话），但别压过已经定论的节点。 */
const CONFLICT_WEIGHT = 0.6

function tokenize(text) {
  const s = String(text ?? '').toLowerCase()
  const latin = s.match(/[a-z0-9_]{2,}/g) ?? []
  const cjk = []
  const runs = s.match(/[\u3400-\u9fff]+/g) ?? []
  for (const run of runs) {
    for (let i = 0; i < run.length - 1; i += 1) cjk.push(run.slice(i, i + 2))
    if (run.length === 1) cjk.push(run)
  }
  return [...latin, ...cjk]
}

/** BM25 over title + summary + tags (the index is intentionally small). */
export async function search(root, query, limit = 10, options = {}) {
  const entries = await loadIndex(root)
  if (!entries.length) return []
  // 自动合并后的默认口径：现行大点进主检索，被 superseded 的旧小点留给
  // md 文件与索引追溯（正式工具 pdsh_memory_search 另走 superseded=true）。
  const live = options.superseded === true
    ? entries
    : entries.filter((entry) => !String(entry.superseded ?? '').trim())
  if (!live.length) return []
  const terms = [...new Set(tokenize(query))]
  if (!terms.length) return live.slice(0, limit).map((e) => ({ ...e, score: 0 }))
  const docs = live.map((e) => {
    const title = tokenize(e.title)
    const summary = tokenize(e.summary)
    const tags = tokenize((e.tags ?? []).join(' '))
    return { entry: e, title, summary, tags, length: title.length + summary.length + tags.length }
  })
  const avg = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1
  const k1 = 1.4
  const b = 0.72
  const scored = []
  for (const doc of docs) {
    let score = 0
    for (const term of terms) {
      const tf = (list, weight) => list.reduce((n, token) => n + (token === term ? weight : 0), 0)
      const raw = tf(doc.title, 3) + tf(doc.summary, 1) + tf(doc.tags, 2)
      if (!raw) continue
      const df = docs.filter((d) => [...d.title, ...d.summary, ...d.tags].includes(term)).length || 1
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))
      score += (idf * raw * (k1 + 1)) / (raw + k1 * (1 - b + (b * doc.length) / avg))
    }
    if (score > 0) {
      // 正文引用漂移过的节点仍可召回，但排在后面（标记由 pdsh_memory_verify 写）。
      const stale = Boolean(String(doc.entry.stale ?? '').trim())
      // 被巩固取代的旧节点同样降权：能查到，但不该盖过合并后的现行结论。
      const superseded = Boolean(String(doc.entry.superseded ?? '').trim())
      const conflicted = (doc.entry.conflict ?? []).length > 0
      const weight = (stale ? STALE_WEIGHT : 1) * (superseded ? SUPERSEDED_WEIGHT : 1) * (conflicted ? CONFLICT_WEIGHT : 1)
      scored.push({ ...doc.entry, score: score * weight, stale, superseded, conflicted })
    }
  }
  scored.sort((x, y) => y.score - x.score || String(y.created).localeCompare(String(x.created)))
  // 上限放宽到 500（原 50）：看板与深度检索一次拿全，别让「50 条上限」截断结果。
  return scored.slice(0, Math.max(1, Math.min(limit, 500)))
}

// ------------------------------------------------------------ usage feedback

/** 使用反馈台账：检索命中与取全文分开记。「长期命中却从不取全文」= 写了没人用。 */
export const usagePath = (root) => path.join(pdshDir(root), 'usage.json')

export async function loadUsage(root) {
  const raw = await readJson(usagePath(root), null)
  const nodes = raw && typeof raw === 'object' && raw.nodes && typeof raw.nodes === 'object' ? raw.nodes : {}
  return { version: 1, nodes }
}

export async function saveUsage(root, usage) {
  await fs.mkdir(pdshDir(root), { recursive: true })
  await writeJson(usagePath(root), usage)
}

const usageEntry = (entry) => ({
  hits: Math.max(0, Math.round(Number(entry?.hits) || 0)),
  gets: Math.max(0, Math.round(Number(entry?.gets) || 0)),
  lastHitAt: entry?.lastHitAt || null,
  lastGetAt: entry?.lastGetAt || null,
})

/** 台账上限：按最近命中排，只留 keep 条，防膨胀。 */
const trimUsage = (nodes, keep = 2000) => {
  const rows = Object.entries(nodes).sort((a, b) => String(b[1]?.lastHitAt ?? '').localeCompare(String(a[1]?.lastHitAt ?? '')))
  return rows.length <= keep ? nodes : Object.fromEntries(rows.slice(0, keep))
}

/** 记一次检索命中（pdsh_memory_search 的命中 id）。失败不影响检索本身。 */
export async function recordHit(root, ids, { at = nowIso(), keep = 2000 } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))]
  if (!list.length) return { ok: false, recorded: 0 }
  const usage = await loadUsage(root)
  for (const id of list) {
    const prev = usageEntry(usage.nodes[id])
    usage.nodes[id] = { ...prev, hits: prev.hits + 1, lastHitAt: at }
  }
  usage.nodes = trimUsage(usage.nodes, keep)
  await saveUsage(root, usage)
  return { ok: true, recorded: list.length }
}

/** 记一次取全文（pdsh_memory_get）：这是「这条记忆帮上忙」的最强本地信号。 */
export async function recordGet(root, id, { at = nowIso(), keep = 2000 } = {}) {
  const key = String(id ?? '').trim()
  if (!key) return { ok: false, recorded: 0 }
  const usage = await loadUsage(root)
  const prev = usageEntry(usage.nodes[key])
  usage.nodes[key] = { ...prev, gets: prev.gets + 1, lastGetAt: at }
  usage.nodes = trimUsage(usage.nodes, keep)
  await saveUsage(root, usage)
  return { ok: true, recorded: 1 }
}

/**
 * 使用反馈：命中多次却从未取全文 = 检索到也不看，这条记忆没在帮忙。
 * 距最后一次命中超过 staleDays 且无 get 正反馈的 live 节点列为 stale 候选，
 * 由 pdsh_memory_verify {mark:true} 落标记（复用 drift 的 withStaleFlag）。
 */
export function usageFeedback(index, usage, { staleDays = 14, minUnreadHits = 3, now = Date.now() } = {}) {
  const entries = Array.isArray(index) ? index : []
  const nodes = usage?.nodes && typeof usage.nodes === 'object' ? usage.nodes : {}
  const out = []
  for (const entry of entries) {
    if (String(entry.superseded ?? '').trim() || String(entry.stale ?? '').trim()) continue
    const stat = usageEntry(nodes[entry.id])
    const unreadHits = Math.max(0, stat.hits - stat.gets)
    if (stat.hits === 0 || unreadHits < minUnreadHits) continue
    const lastHit = stat.lastHitAt ? Date.parse(stat.lastHitAt) : NaN
    const lastGet = stat.lastGetAt ? Date.parse(stat.lastGetAt) : NaN
    if (!Number.isFinite(lastHit) || now - lastHit < staleDays * 24 * 3600 * 1000) continue
    if (Number.isFinite(lastGet) && lastGet >= lastHit) continue
    out.push({
      id: entry.id,
      title: entry.title,
      hits: stat.hits,
      unreadHits,
      lastHitAt: stat.lastHitAt,
      lastGetAt: stat.lastGetAt,
      verdict: 'stale-candidate',
    })
  }
  return out
}

/**
 * Stable retrieval directory for the system prompt.
 *
 * Distilled bodies stay on disk: the model gets a budgeted table of contents
 * plus the instruction to call pdsh_memory_search / pdsh_memory_get, so recall
 * is model-driven instead of a blind top-k dump.
 */
export async function injectText(root, capTokens, options = {}) {
  // 被巩固取代的节点不进目录：目录要的是"现在的理解"，旧结论检索得到就够了。
  // 未裁决的矛盾也不进：两条相反的话同时进上下文，模型会随机信一条。
  let raw = (await loadIndex(root)).filter(
    (entry) => !String(entry.superseded ?? '').trim() && !(entry.conflict ?? []).length,
  )
  // 垃圾信息去噪（可选）：stale 节点检索仍可召回，但不占注入目录预算。
  // 只在显式开启时生效，且只按索引元数据判定——热路径零额外 IO。
  if (options.filterStale === true) {
    raw = raw.filter((entry) => !(entry.stale === true || String(entry.stale ?? '').trim()))
  }
  // 漫游采集的节点不进注入目录：它们是外部网页的过程线索（summary 带「外部网页漫游采集」，
  // 与 auto-consolidate 的 LEDGER_SUMMARY_RE 同源），不是可蒸馏的知识；检索仍可召回，
  // 只是不要挤占全局注入目录里真记忆的位置。全局注入侧显式开启。
  if (options.excludeRoamLedger === true) {
    raw = raw.filter((entry) => !/外部网页漫游采集/u.test(String(entry.summary ?? '')))
  }
  if (!raw.length) return ''
  // 目录瘦身（确定性）：同标题只留最新一条，再按 injectMaxEntries 截断。
  // 只跟节点集合有关，不跟当前提问有关，所以前缀不会每轮漂。
  const slimmed = options.slim === false
    ? { entries: raw, dropped: 0 }
    : slimDirectory(raw, { maxEntries: Number(options.maxEntries ?? 40) })
  const entries = slimmed.entries
  // 极致压缩（surface 按 config.injectCompact 传进来，默认开）：前言压成两行、
  // 目录只留 id + 标题 + 截断摘要，tags 与完整摘要交给 pdsh_memory_search 检索。
  // 结构上省，而不是词法上省——散文没有可去重的东西，实测规则只能省 0 字节。
  const compact = options.compact === true
  const entryOptions = compact ? { compact: true, summaryChars: options.summaryChars } : {}
  const lines = compact
    ? [
        '## PowerDSH 项目记忆',
        `本仓库已蒸馏 ${entries.length} 条历史任务记忆；不要凭印象回答历史问题，需要时先检索（「pdsh_memory_search」看摘要 → 「pdsh_memory_get {id}」取全文）。`,
        '',
        '目录（近期在前）：',
      ]
    : [
        '## PowerDSH 项目记忆',
        `本仓库已蒸馏 ${entries.length} 条历史任务记忆。不要凭印象回答历史问题——需要时先检索：`,
        '- `pdsh_memory_search {query}` → 返回命中的 id + 摘要（标题/摘要/标签 BM25）',
        '- `pdsh_memory_get {id}` → 取回该节点全文',
        '',
        '目录（近期在前，id · 标题 · 摘要）：',
      ]
  let used = estimateTokens(lines.join('\n'))
  let shown = 0
  for (const entry of entries) {
    const line = formatDirectoryEntry(compact ? withoutDuplicateTitle(entry) : entry, entryOptions)
    const cost = estimateTokens(line) + 1
    if (used + cost > capTokens) break
    lines.push(line)
    used += cost
    shown += 1
  }
  if (!shown) return ''
  const hidden = (entries.length - shown) + (slimmed.dropped || 0)
  if (hidden > 0) {
    lines.push(`（另有 ${hidden} 条未列出，检索可覆盖全部。）`)
  }
  return lines.join('\n')
}

/**
 * 目录行的 id 形如 <date>-<slug(title, 32)>，所以对大多数节点来说 **id 本身就是标题**：
 * 每轮把两者都注入，等于为同一句话付两遍钱。这里只在 id 确实由标题生成时省掉标题，
 * 自定 id（对不上 slug）的节点照旧保留标题——省的是重复，不是信息。
 */
function withoutDuplicateTitle(entry) {
  const title = oneLine(entry?.title)
  const stamp = String(entry?.created ?? '').slice(0, 10)
  if (!title || !stamp) return entry
  return entry.id === `${stamp}-${slug(title, 32)}` ? { ...entry, title: '' } : entry
}

/**
 * Read one node's body straight from its index entry's file.
 *
 * `readNode` re-reads the whole index per call, which is fine for one node and
 * quadratic for an export over hundreds — callers that already hold the entry
 * use this instead.
 */
export async function readNodeBody(root, entry) {
  if (!entry || !entry.file) return null
  const text = await fs.readFile(resolveScopedPath(root, entry.file), 'utf8').catch(() => null)
  return text === null ? null : parseNodeFile(text).body
}

export async function readNode(root, id) {
  const entry = (await loadIndex(root)).find((e) => e.id === id)
  if (!entry) return null
  const file = resolveScopedPath(root, entry.file)
  const text = await fs.readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  return { ...entry, text, ...parseNodeFile(text) }
}

/**
 * One markdown file for the whole store: shareable, grep-able, diffable.
 *
 * Pure: the caller supplies the already-read nodes. Kept separate from the route
 * so the layout can be asserted without touching a repository.
 */
export function renderExport({ project, generatedAt, nodes } = {}) {
  const list = Array.isArray(nodes) ? nodes : []
  const tasks = new Set(list.map((node) => node?.task).filter(Boolean))
  const lines = [
    `# ${project ? `${project} ` : ''}记忆导出`,
    '',
    `- 生成时间：${generatedAt ?? nowIso()}`,
    `- 节点数：${list.length}`,
    `- 涉及任务：${tasks.size}`,
    '',
    '## 目录',
    '',
  ]
  if (!list.length) lines.push('（没有记忆节点）')
  for (const node of list) {
    const tags = (node?.tags ?? []).length ? ` (${node.tags.join(', ')})` : ''
    lines.push(`- [${node?.id}] ${node?.title} — ${node?.summary || '（无摘要）'}${tags}`)
  }
  lines.push('', '## 节点', '')
  if (!list.length) lines.push('（没有记忆节点）', '')
  for (const node of list) {
    lines.push(
      `### ${node?.title}`,
      '',
      `- id：${node?.id}`,
      `- 任务：${node?.task || '—'}`,
      `- 创建：${node?.created || '—'}`,
      `- 标签：${(node?.tags ?? []).join(', ') || '—'}`,
      '',
      `> ${node?.summary || '（无摘要）'}`,
      '',
      String(node?.body ?? '').trim() || '（无正文）',
      '',
    )
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}

// -------------------------------------------------------------------- tasks

export async function startTask(root, { goal, worktree = true }) {
  const state = await loadState(root)
  if (state.activeTask) {
    return { ok: false, reason: 'a task is already active', task: state.activeTask }
  }
  if (!String(goal ?? '').trim()) return { ok: false, reason: 'a task needs a goal' }
  const memoryTip = await revParse(root, `refs/heads/${MEMORY_BRANCH}`)
  if (!memoryTip) return { ok: false, reason: `branch ${MEMORY_BRANCH} is missing; authorize the project first` }
  const seq = Number(state.taskSeq ?? 0) + 1
  const taskId = `task-${String(seq).padStart(3, '0')}`
  // A single path component: `PowerDSH/task-001` would be an illegal ref while
  // `refs/heads/PowerDSH` exists (D/F conflict), and a lowercase sibling of
  // `PowerDSH` collides on case-insensitive filesystems.
  const branch = `${MEMORY_BRANCH}-${taskId}`
  let worktreePath = null
  let reusedBranch = false
  if (worktree) {
    const parking = path.join(path.dirname(path.resolve(root)), '.pdsh-worktrees')
    worktreePath = path.join(parking, `${path.basename(root)}-${taskId}`)
    await fs.mkdir(parking, { recursive: true })
    const branchTip = await revParse(root, `refs/heads/${branch}`)
    reusedBranch = Boolean(branchTip)
    const hasWorktree = await exists(path.join(worktreePath, '.git'))
    if (!hasWorktree) {
      // A branch without a worktree is a leftover: a task that was never closed,
      // or one whose conflict a human resolved by hand. Attach to it instead of
      // recording a directory that does not exist — every later git call inside
      // a missing directory fails, and the failure used to be invisible.
      const args = branchTip
        ? ['worktree', 'add', worktreePath, branch]
        : ['worktree', 'add', '-b', branch, worktreePath, MEMORY_BRANCH]
      const added = await git(root, ...args)
      if (!added.ok) {
        return { ok: false, reason: added.stderr.trim() || added.stdout.trim() || 'git worktree add failed', worktreePath }
      }
    }
  }
  state.taskSeq = seq
  state.activeTask = {
    id: taskId,
    goal: String(goal ?? '').trim(),
    branch,
    worktree: worktreePath,
    baseCommit: memoryTip,
    startedAt: nowIso(),
  }
  await saveState(root, state)
  const journal = await appendJournal(root, taskId, `## 任务开始\n\n目标：${state.activeTask.goal || '（未填写）'}`)
  return {
    ok: true,
    task: state.activeTask,
    journal: path.relative(root, journal),
    ...(reusedBranch ? { reusedBranch: branch } : {}),
  }
}

async function commitWorktreeCode(worktreePath, message) {
  const status = await git(worktreePath, 'status', '--porcelain=v1')
  // `git status` failing means the worktree is gone or broken. Reporting that as
  // "nothing to commit" hides the evidence, so it is surfaced instead.
  if (!status.ok) return { ok: false, reason: status.stderr.trim() || 'git status failed in the task worktree' }
  if (!status.stdout.trim()) return { ok: true, changed: false }
  const add = await git(worktreePath, 'add', '-A')
  if (!add.ok) return { ok: false, reason: add.stderr.trim() }
  const commit = await git(worktreePath, 'commit', '-m', message)
  if (!commit.ok) return { ok: false, reason: commit.stderr.trim() }
  const head = await revParse(worktreePath, 'HEAD')
  return { ok: true, changed: true, commit: head }
}

/**
 * Distil the open task's journal into nodes WITHOUT closing the task.
 *
 * Used before context compaction: the journal is raw material that compaction is
 * about to bury, so the facts are pulled out and committed first. Fail-open —
 * the caller keeps going either way.
 *
 * `mechanicalFirst` pulls the facts out of the journal without a model call
 * (mechanicalJournalNodes in distill.js) and only falls back to `distill` when
 * the whole journal has nothing extractable — the same deal as the turn-scoped
 * path below.
 */
export async function distillJournalNow(
  root,
  task,
  distill,
  { mechanicalFirst = false, mechanicalMinFacts = 2, maxNodes = 4, summary = '' } = {},
) {
  const report = { ok: false, nodes: [], warnings: [] }
  if (!task) return { ...report, reason: 'no-task-or-distiller' }
  try {
    const journal = await readJournalText(root, task.id)
    if (!journal.trim()) return { ...report, reason: 'empty-journal' }
    const line = summary || '（任务中途蒸馏：上下文即将压缩）'
    // 到线蒸馏同样先机械抽取：流水里本来就写着改了哪些文件、跑了什么命令、踩了
    // 什么错、定下什么结论。整份流水都捞不出事实（纯讨论）才升级到模型。
    let produced = null
    if (mechanicalFirst) {
      produced = mechanicalJournalNodes(journal, { max: maxNodes, minFacts: mechanicalMinFacts, summary: line })
      if (produced.length) report.mechanical = true
    }
    if (!produced?.length) {
      if (typeof distill !== 'function') return { ...report, reason: 'no-task-or-distiller' }
      produced = await distill({ task, summary: line, journal })
    }
    if (!Array.isArray(produced) || !produced.length) return { ...report, reason: 'no-nodes' }
    for (const node of produced) report.nodes.push((await writeNode(root, node, task.id)).id)
    await buildIndex(root)
    report.commit = await commitPathsToBranch(
      root,
      MEMORY_BRANCH,
      ['.pdsh'],
      report.mechanical
        ? `pdsh(${task.id}): distill journal before compaction（机械优先，未调模型）`
        : `pdsh(${task.id}): distill journal before compaction`,
    )
    report.ok = true
    return report
  } catch (error) {
    report.warnings.push(`mid-task distill failed: ${error?.message ?? error}`)
    return report
  }
}

/**
 * Distil ONE turn's dialogue into nodes — what reflection uses.
 *
 * Deliberately not `distillJournalNow`: that one takes the whole journal, so a
 * reflective turn every turn would re-summarise the same growing file and pile
 * up duplicates. Here the input is just the turn that went unfinished.
 *
 * Fail-open two ways: if the model path throws, a single mechanical node keeps
 * the trail (titled by the caller, so the same request overwrites itself the
 * same day instead of accumulating).
 *
 * `mechanicalFirst` skips the model entirely when the turn carries enough
 * extractable action facts (files / commands / errors / conclusions) — see
 * mechanicalTurnNode() in distill.js. Prose-only turns still go to the model.
 */
export async function distillTurnNow(root, task, distill, { markdown, summary = '', fallbackTitle = '', mechanicalFirst = false, mechanicalMinFacts = 2 } = {}) {
  const report = { ok: false, nodes: [], warnings: [] }
  const text = String(markdown ?? '').trim()
  if (!task || !text) return { ...report, reason: 'no-task-or-empty-turn' }
  const minFacts = Number(mechanicalMinFacts) > 0 ? Number(mechanicalMinFacts) : 2
  if (mechanicalFirst) {
    const node = mechanicalTurnNode({ markdown: text, summary, fallbackTitle })
    if (node.facts.length >= minFacts) {
      try {
        const written = await upsertNode(root, node, task.id, { mode: 'replace' })
        await buildIndex(root)
        report.nodes.push(written.id)
        report.mechanical = true
        report.mechanicalSkippedModel = true
        report.commit = await commitPathsToBranch(root, MEMORY_BRANCH, ['.pdsh'], `pdsh(${task.id}): 反思蒸馏（机械优先，未调模型）`)
        report.ok = true
        report.reason = null
        return report
      } catch (error) {
        report.warnings.push(`mechanical distill failed: ${error?.message ?? error}`)
      }
    } else {
      report.reason = 'mechanical-thin'
    }
  }
  if (typeof distill === 'function') {
    try {
      const produced = await distill({ task, summary, journal: text })
      if (Array.isArray(produced) && produced.length) {
        for (const node of produced) report.nodes.push((await upsertNode(root, node, task.id, { mode: 'replace' })).id)
        await buildIndex(root)
        report.commit = await commitPathsToBranch(root, MEMORY_BRANCH, ['.pdsh'], `pdsh(${task.id}): 反思蒸馏（这一轮没办完）`)
        report.ok = true
        return report
      }
      report.reason = 'no-nodes'
    } catch (error) {
      report.warnings.push(`reflect distill failed: ${error?.message ?? error}`)
    }
  } else {
    report.reason = 'no-distiller'
  }
  try {
    const title = String(fallbackTitle || `反思：${task.goal || '未完成的指令'}`).slice(0, 40)
    const written = await upsertNode(root, { title, summary: summary || '（这一轮没办完，结论已记下）', tags: ['反思', '未完成'], body: text }, task.id, { mode: 'replace' })
    await buildIndex(root)
    report.nodes.push(written.id)
    report.mechanical = true
    report.ok = true
    report.reason = report.reason || null
    return report
  } catch (error) {
    report.warnings.push(`reflect fallback node failed: ${error?.message ?? error}`)
    report.reason = report.reason || 'write-failed'
    return report
  }
}

export async function finishTask(root, { summary = '', nodes = [], merge = true, commitWorktree = true, distill, writeDedupe = 0.7, requireDistinct = false } = {}) {
  const state = await loadState(root)
  const task = state.activeTask
  if (!task) return { ok: false, reason: 'no active task' }
  const report = { ok: true, task: task.id, nodes: [], commits: {}, journalDeleted: [], tag: null, merge: null, warnings: [] }

  // 0. no nodes supplied + a distill hook: let it read the journal (which is
  //    still on disk here) and produce them. Strictly fail-open: any failure
  //    falls through to the single fallback node below.
  let supplied = Array.isArray(nodes) ? nodes.filter(Boolean) : []
  if (!supplied.length && typeof distill === 'function') {
    try {
      const journal = await readJournalText(root, task.id)
      const produced = await distill({ task, summary, journal })
      if (Array.isArray(produced) && produced.length) {
        supplied = produced
        report.distilled = produced.length
      } else {
        report.warnings.push('distill returned no nodes')
      }
    } catch (error) {
      report.warnings.push(`distill failed: ${error?.message ?? error}`)
    }
  }

  // 0b. 创作闸（fail-closed，写盘前判定）：要求至少一条节点是首次结论——
  //     不与任何现存节点同题（upsertNode 会把它判成 action:'rewrote'）。
  //     纯复述旧结论就不算收尾：直接返回，不提交、不关任务、不留脏状态。
  if (requireDistinct) {
    if (!supplied.length) {
      return { ok: false, reason: 'no-distinct-node', detail: '收尾要求至少一条首次结论，但没有任何节点；请给出本任务首次得出的节点。' }
    }
    const index = await loadIndex(root)
    const distinct = []
    for (const node of supplied) {
      const mine = titleTokens(node.title)
      const score = index.reduce((best, entry) => {
        if (String(entry.superseded ?? '').trim() || (entry.conflict ?? []).length) return best
        return Math.max(best, jaccard(mine, titleTokens(entry.title)))
      }, 0)
      if (score < writeDedupe) distinct.push({ title: node.title, score })
    }
    if (!distinct.length) {
      return {
        ok: false,
        reason: 'no-distinct-node',
        detail: '收尾被拒：所有节点都与现存节点同题（纯复述旧结论）。请补一条本任务首次得出的新结论再收尾。',
      }
    }
    report.distinct = distinct.length
  }

  // 1. distilled nodes (markdown truth + index entries)
  //
  // 写入时查重：和现存节点讲同一件事就改写它，而不是再添一条。事后合并是补救，
  // 写入时就收敛才是习惯——这是「节点只增不减」最根本的修法。
  report.rewritten = []
  for (const node of supplied) {
    try {
      const written = await upsertNode(root, node, task.id, { threshold: writeDedupe })
      report.nodes.push(written.id)
      if (written.action === 'rewrote') report.rewritten.push({ id: written.id, score: written.score })
    } catch (error) {
      report.warnings.push(`node write failed: ${error?.message ?? error}`)
    }
  }
  if (!report.nodes.length) {
    const fallbackTitle = task.goal || `Task ${task.id}`
    const written = await upsertNode(
      root,
      { title: fallbackTitle, summary: summary || '（没有蒸馏节点，仅记录任务结论）', tags: ['auto'], body: summary },
      task.id,
      { threshold: writeDedupe },
    )
    report.nodes.push(written.id)
    if (written.action === 'rewrote') report.rewritten.push({ id: written.id, score: written.score })
    report.warnings.push('no nodes supplied; wrote a single fallback node')
  }

  // 2. task document
  const taskDoc = path.join(tasksDir(root), `${task.id}.md`)
  await writeText(
    taskDoc,
    `# ${task.id}\n\n- 目标：${task.goal || '（未填写）'}\n- 开始：${task.startedAt}\n- 结束：${nowIso()}\n- 分支：${task.branch}\n- 节点：${report.nodes.join(', ')}\n\n## 结论\n\n${summary || '（未填写）'}\n`,
  )

  // 3. append the conclusion, then delete the journal in the same commit
  await appendJournal(root, task.id, `## 任务结束\n\n${summary || '（未填写）'}\n\n蒸馏节点：${report.nodes.join(', ')}`)
  report.journalDeleted = await deleteJournal(root, task.id)

  // 4. project document
  const projectDoc = path.join(pdshDir(root), 'PROJECT.md')
  const current = await fs.readFile(projectDoc, 'utf8').catch(() => '')
  await writeText(
    projectDoc,
    `${current.replace(/\n*$/, '\n\n')}### ${nowIso().slice(0, 10)} · ${task.id} · ${task.goal || '（未填写）'}\n\n${summary || '（未填写）'}\n\n节点：${report.nodes.join(', ')}\n`,
  )

  // 5. code commit inside the task worktree (isolated branch)
  if (commitWorktree && task.worktree) {
    const code = await commitWorktreeCode(task.worktree, `pdsh(${task.id}): ${task.goal || 'task work'}`)
    report.commits.code = code
    if (!code.ok) report.warnings.push(`worktree commit failed: ${code.reason}`)
  }

  // 6. memory commit onto PowerDSH (never touches HEAD/index)
  const memory = await commitPathsToBranch(
    root,
    MEMORY_BRANCH,
    ['.pdsh'],
    `pdsh(${task.id}): distill memory\n\n${summary || task.goal || ''}`.trim(),
  )
  report.commits.memory = memory
  if (!memory.ok) report.warnings.push(`memory commit failed: ${memory.reason}`)

  // 7. merge the task branch back into PowerDSH. A task started with
  // `worktree: false` never gets a branch, so there is nothing to merge: say so
  // in the report instead of emitting a bogus "merge held" warning.
  if (merge) {
    const taskTip = await revParse(root, `refs/heads/${task.branch}`)
    if (!taskTip) {
      report.merge = { ok: true, changed: false, note: 'no-task-branch' }
    } else {
      const merged = await mergeBranchInto(
        root,
        MEMORY_BRANCH,
        task.branch,
        `pdsh: merge ${task.branch}`,
      )
      report.merge = merged
      if (!merged.ok) report.warnings.push(`merge held: ${merged.reason}`)
    }
  }

  // 8. close the task state, then tag what the branch actually points at: the
  // tag must name the tree this task delivered, not the commit before the
  // closing snapshot.
  state.activeTask = null
  state.lastCommit = report.commits.memory?.commit ?? (await revParse(root, `refs/heads/${MEMORY_BRANCH}`))
  state.warnings = [...(state.warnings ?? []), ...report.warnings].slice(-20)
  await saveState(root, state)
  const closing = await commitPathsToBranch(root, MEMORY_BRANCH, ['.pdsh'], `pdsh(${task.id}): close task state`)
  if (!closing.ok) report.warnings.push(`state commit failed: ${closing.reason}`)

  const tip = await revParse(root, `refs/heads/${MEMORY_BRANCH}`)
  if (tip) {
    const tagged = await tagCommit(root, `pdsh/task/${task.id}`, tip, `PowerDSH ${task.id}: ${task.goal || ''}`.trim())
    report.tag = tagged.ok ? `pdsh/task/${task.id}` : null
    if (!tagged.ok) report.warnings.push(`tag failed: ${tagged.reason}`)
  }

  return report
}
