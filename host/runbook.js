/**
 * 失败 → runbook：把重复失败沉淀成可复用处置手册，下次再撞直接命中。
 *
 * 分工：
 *   - host/timeline.js 记「发生过什么」（含 kind='error' 的失败事件）；
 *   - host/links.js 建记忆的 [[id]] 关系；
 *   - 本模块把失败事件归成「指纹」（签名），统计出现次数，到阈值就生成
 *     一份 runbook 草稿（只机械归纳，不调模型、不编造修复步骤），人补充
 *     处置步骤后标记为 verified；下次同指纹失败时命中的是已验证手册。
 *
 * 硬约束：
 *   1) 脱敏复用 timeline.redactText，磁盘不落密钥与家目录明文；
 *   2) 指纹只用错误类型与归一化后的摘要，不吞掉整段报错原文；
 *   3) `captureFailure` 只追加失败事件与计数，绝不自动执行手册里的命令。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, nowIso, pdshDir, readJson, sha1, writeJson } from './core.js'
import { appendEvent, normalizeEvent, readTimeline, redactText } from './timeline.js'

export const RUNBOOK_DIR = 'runbooks'
export const RUNBOOK_VERSION = 1
/** 同一指纹失败满几次就自动沉淀草稿（可由调用方覆盖）。 */
export const DEFAULT_MIN_HITS = 2
export const MAX_RUNBOOKS = 200
export const MAX_SUMMARY_CHARS = 240
export const MAX_STEPS = 20
export const MAX_STEP_CHARS = 400

export const RUNBOOK_STATUSES = Object.freeze(['draft', 'verified', 'retired'])

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
const clip = (value, max) => {
  const text = clean(value)
  return text.length > max ? text.slice(0, max) : text
}

/** 归一化报错摘要：抹掉数字/哈希/临时路径/行号，让同类失败聚到同一指纹。 */
export function normalizeErrorText(value) {
  let text = clean(value).toLowerCase()
  text = text.replace(/\b[0-9a-f]{7,40}\b/g, '<hash>')
  text = text.replace(/\b\d+(?:\.\d+)?[a-z%]*\b/g, '<n>')
  text = text.replace(/(?:[a-z]:)?(?:\/[\w.@-]+){2,}/g, '<path>')
  text = text.replace(/[^\p{L}\p{N}_<>\s.-]+/gu, ' ')
  return clean(text).slice(0, MAX_SUMMARY_CHARS)
}

/** 稳定指纹：kind + 归一化摘要；两者都空时返回 null（不认这条失败）。 */
export function failureFingerprint(raw) {
  const source = typeof raw === 'string' ? { summary: raw } : raw
  const kind = clean(source?.kind ?? 'error').toLowerCase() || 'error'
  const summary = normalizeErrorText(source?.summary ?? source?.error ?? source?.message)
  if (!summary) return null
  return sha1(`${kind}\u0000${summary}`).slice(0, 16)
}

/** runbook 存放路径：<root>/.pdsh/runbooks（全局作用域落 <DSH_HOME>/powerdsh/runbooks）。 */
export function runbookDir(root) {
  return path.join(pdshDir(root), RUNBOOK_DIR)
}

export function runbookPath(root, id) {
  return path.join(runbookDir(root), `${id}.json`)
}

/** 按指纹找文件名，避免 id 里塞非法字符。 */
const fileNameFor = (fingerprint) => `fp-${String(fingerprint).replace(/[^a-z0-9_-]/gi, '')}`

/** 空台账：失败计数与已沉淀手册索引分开存，手册本身一条一个 JSON。 */
export function emptyRunbookLedger() {
  return { version: RUNBOOK_VERSION, counts: {}, seen: {}, runbooks: [], ingestedSeq: 0 }
}

export async function readRunbookLedger(root) {
  const raw = await readJson(path.join(runbookDir(root), 'ledger.json'), null)
  if (!raw || typeof raw !== 'object') return emptyRunbookLedger()
  const counts = raw.counts && typeof raw.counts === 'object' ? raw.counts : {}
  const seen = raw.seen && typeof raw.seen === 'object' ? raw.seen : {}
  const runbooks = Array.isArray(raw.runbooks) ? raw.runbooks.slice(-MAX_RUNBOOKS) : []
  const ingestedSeq = Number(raw.ingestedSeq) || 0
  return { version: RUNBOOK_VERSION, counts, seen, runbooks, ingestedSeq }
}

async function writeRunbookLedger(root, ledger) {
  await fs.mkdir(runbookDir(root), { recursive: true })
  await writeJson(path.join(runbookDir(root), 'ledger.json'), {
    version: RUNBOOK_VERSION,
    counts: ledger.counts ?? {},
    seen: ledger.seen ?? {},
    runbooks: Array.isArray(ledger.runbooks) ? ledger.runbooks.slice(-MAX_RUNBOOKS) : [],
    ingestedSeq: Number(ledger.ingestedSeq) || 0,
  })
}

/** 读一份手册；不存在返回 null。 */
export async function readRunbook(root, id) {
  const key = String(id ?? '').trim()
  if (!key || !/^[a-z0-9._-]{1,80}$/i.test(key)) return null
  return readJson(runbookPath(root, key), null)
}

/** 列出全部手册，按最近失败时间与命中次数排序。 */
export async function listRunbooks(root, { status = '' } = {}) {
  const ledger = await readRunbookLedger(root)
  const list = []
  for (const id of ledger.runbooks) {
    const book = await readRunbook(root, id)
    if (!book) continue
    if (status && book.status !== status) continue
    list.push(book)
  }
  return list.sort(
    (a, b) => String(b.lastSeenAt ?? '').localeCompare(String(a.lastSeenAt ?? '')) || (b.hits ?? 0) - (a.hits ?? 0)
  )
}

/** 从时间线的 error 事件里抽取失败记录（脱敏已在写盘前做过，读回再过一遍）。 */
export function failuresFromTimeline(events = [], { home } = {}) {
  const out = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.kind !== 'error') continue
    const summary = clip(redactText(event.summary, { home }), MAX_SUMMARY_CHARS)
    const fingerprint = failureFingerprint({ kind: 'error', summary })
    if (!fingerprint) continue
    out.push({
      seq: Number(event.seq) || 0,
      at: event.at,
      day: event.day,
      task: event.task ?? '',
      session: event.session ?? '',
      summary,
      detail: event.detail ?? '',
      fingerprint,
    })
  }
  return out
}

function runbookTitle(summary, fingerprint) {
  return clip(summary, 72) || `失败处置手册 ${fingerprint.slice(0, 8)}`
}

/**
 * 沉淀一份草稿手册（同一指纹只建一次，重复调用只更新计数与最近一次摘要）。
 * 默认只产出「症状 / 触发指纹 / 待补处置步骤」，不编造修复方案。
 */
export function draftRunbook(fingerprint, failure, { now = nowIso, status = 'draft' } = {}) {
  const summary = clip(failure?.summary, MAX_SUMMARY_CHARS)
  const steps = Array.isArray(failure?.steps)
    ? failure.steps.slice(0, MAX_STEPS).map((step) => clip(step, MAX_STEP_CHARS)).filter(Boolean)
    : []
  return {
    version: RUNBOOK_VERSION,
    id: fileNameFor(fingerprint),
    fingerprint,
    status: RUNBOOK_STATUSES.includes(status) ? status : 'draft',
    title: runbookTitle(summary, fingerprint),
    summary,
    kind: 'error',
    hits: 1,
    firstSeenAt: failure?.at || now(),
    lastSeenAt: failure?.at || now(),
    tasks: failure?.task ? [String(failure.task)] : [],
    samples: summary ? [summary] : [],
    steps,
    note: clip(failure?.note, 400),
    createdAt: now(),
    updatedAt: now(),
  }
}

/**
 * 记录一次失败，必要时自动沉淀手册。
 *
 * @param {string} root 项目根（或 GLOBAL_SCOPE）
 * @param {object|string} raw 失败描述（字符串当作 summary）
 * @param {{ minHits?: number, now?: () => string, timeline?: boolean, home?: string }} options
 * @returns {Promise<{ fingerprint: string|null, hits: number, event: object|null,
 *   runbook: object|null, created: boolean, graded: boolean }>}
 */
export async function captureFailure(root, raw, options = {}) {
  const input = typeof raw === 'string' ? { kind: 'error', summary: raw } : raw
  const summary = clip(redactText(input?.summary ?? input?.error ?? input?.message, { home: options.home }), MAX_SUMMARY_CHARS)
  if (!summary) {
    return { fingerprint: null, hits: 0, event: null, runbook: null, created: false, graded: false }
  }
  const fingerprint = failureFingerprint({ kind: 'error', summary })
  const now = options.now ?? nowIso
  const event = options.timeline === false
    ? normalizeEvent(
        { kind: 'error', summary, detail: input?.detail, task: input?.task, session: input?.session, at: input?.at },
        { now }
      )
    : await appendEvent(
        {
          kind: 'error',
          summary,
          detail: input?.detail,
          task: input?.task,
          session: input?.session,
          at: input?.at,
          meta: { fingerprint },
        },
        { root, now, home: options.home }
      )

  const ledger = await readRunbookLedger(root)
  const minHits = Math.max(1, Math.floor(Number(options.minHits ?? DEFAULT_MIN_HITS)) || DEFAULT_MIN_HITS)
  const hits = (Number(ledger.counts[fingerprint]) || 0) + 1
  ledger.counts[fingerprint] = hits
  const at = event?.at || now()
  ledger.seen[fingerprint] = at
  // 已经在这里计过数的 error 事件，别再让 ingestTimelineFailures 计第二次。
  if (event?.seq) ledger.ingestedSeq = Math.max(Number(ledger.ingestedSeq) || 0, Number(event.seq))

  let runbook = null
  let created = false
  let graded = false
  if (hits >= minHits) {
    const pathToBook = runbookPath(root, fileNameFor(fingerprint))
    const existing = await readJson(pathToBook, null)
    if (existing) {
      runbook = {
        ...existing,
        hits,
        lastSeenAt: at,
        samples: [...new Set([...(existing.samples ?? []), summary])].slice(-5),
        tasks: [...new Set([...(existing.tasks ?? []), ...(input?.task ? [String(input.task)] : [])])].slice(-20),
        updatedAt: now(),
      }
    } else {
      runbook = draftRunbook(fingerprint, { ...input, summary, at, hits }, { now })
      runbook.hits = hits
      created = true
      if (!ledger.runbooks.includes(runbook.id)) ledger.runbooks.push(runbook.id)
    }
    await writeRunbookLedger(root, ledger)
    await writeJson(pathToBook, runbook)
    graded = true
  } else {
    await writeRunbookLedger(root, ledger)
  }
  return { fingerprint, hits, event, runbook, created, graded }
}

/**
 * 从已有时间线批量回补失败记录（幂等：相同指纹按次数累加，不重复生成手册）。
 * 适合接在 host/timeline.js 上线后的历史数据上。
 */
export async function ingestTimelineFailures(root, options = {}) {
  const { events } = await readTimeline({ root, kind: 'error', limit: 1000 })
  const ledger = await readRunbookLedger(root)
  // 幂等：只吃 seq 大于上次游标的事件，重复调用不会把命中数翻倍。
  const since = Math.max(0, Number(ledger.ingestedSeq) || 0)
  const fresh = (Array.isArray(events) ? events : []).filter((event) => (Number(event?.seq) || 0) > since)
  const failures = failuresFromTimeline(fresh, { home: options.home })
  const minHits = Math.max(1, Math.floor(Number(options.minHits ?? DEFAULT_MIN_HITS)) || DEFAULT_MIN_HITS)
  let created = 0
  let updated = 0
  for (const failure of failures) {
    ledger.counts[failure.fingerprint] = (Number(ledger.counts[failure.fingerprint]) || 0) + 1
    ledger.seen[failure.fingerprint] = failure.at || nowIso()
    if (ledger.counts[failure.fingerprint] < minHits) continue
    const id = fileNameFor(failure.fingerprint)
    const existing = await readJson(runbookPath(root, id), null)
    if (!existing) {
      const book = draftRunbook(failure.fingerprint, failure)
      book.hits = ledger.counts[failure.fingerprint]
      book.samples = [failure.summary].filter(Boolean)
      await writeJson(runbookPath(root, id), book)
      if (!ledger.runbooks.includes(id)) ledger.runbooks.push(id)
      created += 1
    } else {
      await writeJson(runbookPath(root, id), {
        ...existing,
        hits: ledger.counts[failure.fingerprint],
        lastSeenAt: failure.at || existing.lastSeenAt,
        samples: [...new Set([...(existing.samples ?? []), failure.summary])].slice(-5),
        tasks: [...new Set([...(existing.tasks ?? []), ...(failure.task ? [failure.task] : [])])].slice(-20),
        updatedAt: nowIso(),
      })
      updated += 1
    }
  }
  const latest = fresh.reduce((max, event) => Math.max(max, Number(event?.seq) || 0), since)
  ledger.ingestedSeq = latest
  await writeRunbookLedger(root, ledger)
  return { failures: failures.length, created, updated, fingerprints: Object.keys(ledger.counts).length, ingestedSeq: latest }
}

/** 命中查询：优先已验证手册，其次草稿；没到阈值时返回 null。 */
export async function findRunbook(root, raw, { minHits = DEFAULT_MIN_HITS } = {}) {
  const fingerprint = failureFingerprint(raw)
  if (!fingerprint) return null
  const ledger = await readRunbookLedger(root)
  if ((Number(ledger.counts[fingerprint]) || 0) < minHits) return null
  const book = await readRunbook(root, fileNameFor(fingerprint))
  if (!book || book.status === 'retired') return null
  return { ...book, hits: Number(ledger.counts[fingerprint]) || book.hits }
}

/** 更新人工补充的处置步骤与状态（draft → verified / retired）。 */
export async function updateRunbook(root, id, patch = {}) {
  const book = await readRunbook(root, id)
  if (!book) return null
  const status = patch.status ? clean(patch.status).toLowerCase() : book.status
  if (status && !RUNBOOK_STATUSES.includes(status)) return null
  const steps = Array.isArray(patch.steps)
    ? patch.steps.slice(0, MAX_STEPS).map((step) => clip(step, MAX_STEP_CHARS)).filter(Boolean)
    : book.steps
  const next = {
    ...book,
    status: status || book.status,
    steps,
    note: patch.note !== undefined ? clip(patch.note, 400) : book.note,
    title: patch.title !== undefined ? clip(patch.title, 120) : book.title,
    updatedAt: nowIso(),
  }
  await writeJson(runbookPath(root, book.id), next)
  const ledger = await readRunbookLedger(root)
  if (!ledger.runbooks.includes(book.id)) ledger.runbooks.push(book.id)
  await writeRunbookLedger(root, ledger)
  return next
}

/** 删除一份手册（不删失败计数，避免下次又从零开始）。 */
export async function deleteRunbook(root, id) {
  const book = await readRunbook(root, id)
  if (!book) return false
  await fs.rm(runbookPath(root, book.id), { force: true })
  const ledger = await readRunbookLedger(root)
  ledger.runbooks = ledger.runbooks.filter((item) => item !== book.id)
  await writeRunbookLedger(root, ledger)
  return true
}

/** 渲染成可注入的 Markdown（供下次同类失败时直接贴给模型或人）。 */
export function renderRunbook(book) {
  if (!book) return ''
  const lines = [
    `# 失败处置手册：${book.title}`,
    '',
    `- 指纹：\`${book.fingerprint}\``,
    `- 状态：${book.status}  命中：${book.hits}  最近：${book.lastSeenAt ?? ''}`,
    `- 症状：${book.summary}`,
    '',
    '## 处置步骤',
    '',
  ]
  const steps = Array.isArray(book.steps) ? book.steps : []
  if (!steps.length) lines.push('（草稿，待人工补充处置步骤）')
  for (let i = 0; i < steps.length; i += 1) lines.push(`${i + 1}. ${steps[i]}`)
  if (book.note) lines.push('', `> ${book.note}`)
  return `${lines.join('\n')}\n`
}

/** 机械摘要：手册数量、待补草稿、已验证与命中排行。 */
export function runbookDigest(books = []) {
  const list = Array.isArray(books) ? books : []
  const byStatus = { draft: 0, verified: 0, retired: 0 }
  for (const book of list) if (book?.status in byStatus) byStatus[book.status] += 1
  const top = [...list]
    .sort((a, b) => (b.hits ?? 0) - (a.hits ?? 0) || String(a.id).localeCompare(String(b.id)))
    .slice(0, 10)
    .map((book) => ({ id: book.id, title: book.title, status: book.status, hits: book.hits }))
  return { total: list.length, ...byStatus, top }
}

/** 全局作用域的便捷别名（与 project 共用同一套读写，root 传 GLOBAL_SCOPE 即可）。 */
export const globalRunbookPath = () => path.join(dshHome(), 'powerdsh', RUNBOOK_DIR, 'ledger.json')
