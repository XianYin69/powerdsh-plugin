/**
 * 过程时间线（只追加事件流水）：补上 journal 收尾即删丢掉的「过程」。
 *
 * 改了哪些文件、跑了什么命令、踩过哪些错、何时拍板，都按条追加到
 * `<root>/.pdsh/timeline.jsonl`（全局作用域落 `<DSH_HOME>/powerdsh/timeline.jsonl`）。
 * 每行一个 JSON 对象，seq 单调递增；不改写历史、不进注入目录、不调模型。
 *
 * 三条硬约束：
 *   1) 脱敏在写盘前做：密钥、Bearer、密码、私钥块、用户家目录路径一律替换，
 *      磁盘上不留明文；读回时再过一遍，老数据也不会漏出去。
 *   2) 上限：单条摘要/详情/元数据有长度上限，文件超过 MAX_EVENTS 行只保留最新
 *      一段（腾挪时仍按时间原序）；查询默认只回最近的条目。
 *   3) append-only + 按路径串行写链：并发 append 不丢事件、不互相覆盖 seq。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { nowIso, pdshDir } from './core.js'

/** 常用事件类型；调用方也可用符合 KIND_RE 的自定义类型。 */
export const TIMELINE_KINDS = Object.freeze([
  'turn-start',
  'turn-end',
  'tool',
  'file-edit',
  'command',
  'test',
  'error',
  'decision',
  'issue',
  'task-start',
  'task-done',
  'task-abort',
  'distill',
  'note',
])

const KIND_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export const MAX_EVENTS = 2000
export const MAX_SUMMARY_CHARS = 240
export const MAX_DETAIL_CHARS = 1200
export const MAX_META_KEYS = 16
export const MAX_META_VALUE_CHARS = 160


const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const BEARER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const SECRET_ASSIGN_RE =
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|credential|authorization|private[_-]?key)\b(\s*[:=]\s*)(["']?)([^\s"',;}]{3,})\3/gi
const SECRET_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g

/** 写盘前（及读回时）的脱敏：宁可多遮一点，不把凭据留在流水里。 */
export function redactText(value, { home = os.homedir() } = {}) {
  let text = String(value ?? '')
  if (!text) return ''
  text = text.replace(PRIVATE_KEY_RE, '[REDACTED PRIVATE KEY]')
  text = text.replace(BEARER_RE, '$1 [REDACTED]')
  text = text.replace(SECRET_ASSIGN_RE, '$1$2$3[REDACTED]$3')
  text = text.replace(SECRET_PREFIX_RE, '[REDACTED]')
  const dir = String(home ?? '').trim()
  if (dir.length > 1) {
    text = text.split(dir).join('~')
  }
  return text
}

/** 不传 root 时用项目根（cwd）；'~global' 走全局目录。 */
export function timelinePath(root = process.cwd()) {
  return path.join(pdshDir(root), 'timeline.jsonl')
}

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()
const clip = (v, max) => (v.length > max ? v.slice(0, max) : v)

/** 把任意输入收敛成一条可落盘的事件；无法识别时返回 null。 */
export function normalizeEvent(raw, { seq = 0, home = os.homedir(), now = nowIso } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const kind = oneLine(raw.kind).toLowerCase()
  if (!KIND_RE.test(kind)) return null
  const summary = clip(oneLine(redactText(raw.summary, { home })), MAX_SUMMARY_CHARS)
  if (!summary) return null
  const atRaw = typeof raw.at === 'string' && Number.isFinite(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : now()
  const day = DAY_RE.test(String(raw.day ?? '')) ? String(raw.day) : atRaw.slice(0, 10)
  const detailRaw = String(raw.detail ?? '')
  const detail = detailRaw ? clip(redactText(detailRaw, { home }).trim(), MAX_DETAIL_CHARS) : ''
  const meta = {}
  const source = raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {}
  for (const key of Object.keys(source).slice(0, MAX_META_KEYS)) {
    const value = source[key]
    if (value === null || value === undefined || typeof value === 'object') continue
    meta[clip(oneLine(key), 40)] = clip(oneLine(redactText(value, { home })), MAX_META_VALUE_CHARS)
  }
  const event = {
    seq: Number.isFinite(Number(seq)) ? Math.max(0, Math.floor(Number(seq))) : 0,
    at: atRaw,
    day,
    kind,
    summary,
  }
  for (const field of ['project', 'task', 'session']) {
    const value = oneLine(raw[field])
    if (value) event[field] = clip(value, 80)
  }
  if (detail) event.detail = detail
  if (Object.keys(meta).length) event.meta = meta
  return event
}

/** 按路径串行化写操作，避免并发 append 把 seq 写重或把截断写乱。 */
const chains = new Map()
/** 每个文件的已解析缓存；stat 变了就重读，避免 append 时每行都重新 parse 整个文件。 */
const caches = new Map()

function withChain(file, fn) {
  const prev = chains.get(file) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  chains.set(file, next.then(() => undefined, () => undefined))
  return next
}

async function fileStamp(file) {
  const stat = await fs.stat(file).catch(() => null)
  return stat ? `${stat.size}:${stat.mtimeMs}` : 'missing'
}

/** 读回整个文件并顺手修掉坏行；坏格式不抛错。 */
async function readLines(file) {
  const stamp = await fileStamp(file)
  const cached = caches.get(file)
  if (cached && cached.stamp === stamp) return cached.events
  const text = await fs.readFile(file, 'utf8').catch(() => '')
  const out = []
  if (text) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed = null
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        parsed = null
      }
      const event = normalizeEvent(parsed, { seq: out.length ? out[out.length - 1].seq + 1 : 1 })
      if (event) out.push(event)
    }
  }
  caches.set(file, { stamp, events: out })
  return out
}

async function writeLines(file, events) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const text = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  await fs.writeFile(file, text, 'utf8')
  caches.set(file, { stamp: await fileStamp(file), events })
}

/**
 * 追加一条事件。返回脱敏并补齐 seq/day 的事件，输入无效返回 null。
 * 支持 appendEvent(event, opts) 与 appendEvent(kind, summary, opts) 两种写法。
 */
export function appendEvent(eventOrKind, summaryOrOpts, opts = {}) {
  let raw
  let options
  if (typeof eventOrKind === 'string') {
    raw = { kind: eventOrKind, summary: summaryOrOpts }
    options = opts && typeof opts === 'object' ? opts : {}
  } else {
    raw = eventOrKind
    options = summaryOrOpts && typeof summaryOrOpts === 'object' ? summaryOrOpts : {}
  }
  // 选项里的 task/session/project/day/at/detail/meta/home 兼作事件默认值：
  // 调用方（宿主钩子）通常按会话统一传 task/session，不必每条重复塞进事件体。
  const defaults = {}
  for (const key of ['task', 'session', 'project', 'day', 'at', 'detail', 'meta']) {
    if (options[key] !== undefined) defaults[key] = options[key]
  }
  const merged = { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) }
  const file = options.path ?? timelinePath(options.root)
  return withChain(file, async () => {
    const events = await readLines(file)
    const seq = events.length ? events[events.length - 1].seq + 1 : 1
    const event = normalizeEvent(merged, { seq, now: options.now, home: options.home })
    if (!event) return null
    if (events.length >= MAX_EVENTS) {
      await writeLines(file, [...events, event].slice(-MAX_EVENTS))
    } else {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.appendFile(file, `${JSON.stringify(event)}\n`, 'utf8')
      caches.set(file, { stamp: await fileStamp(file), events: [...events, event] })
    }
    return event
  })
}

function matches(event, filter) {
  if (filter.day && event.day !== filter.day) return false
  if (filter.from && event.day < filter.from) return false
  if (filter.to && event.day > filter.to) return false
  if (filter.kinds && filter.kinds.length && !filter.kinds.includes(event.kind)) return false
  if (filter.task && event.task !== filter.task) return false
  if (filter.session && event.session !== filter.session) return false
  if (filter.project && event.project !== filter.project) return false
  if (filter.after !== undefined && event.seq <= filter.after) return false
  return true
}

function buildFilter(options = {}) {
  const kinds = options.kind
    ? [options.kind].flat().map((k) => oneLine(k).toLowerCase()).filter(Boolean)
    : options.kinds
      ? [options.kinds].flat().map((k) => oneLine(k).toLowerCase()).filter(Boolean)
      : []
  const filter = {
    day: DAY_RE.test(String(options.day ?? '')) ? String(options.day) : '',
    from: DAY_RE.test(String(options.from ?? '')) ? String(options.from) : '',
    to: DAY_RE.test(String(options.to ?? '')) ? String(options.to) : '',
    kinds,
    task: oneLine(options.task),
    session: oneLine(options.session),
    project: oneLine(options.project),
    after: Number.isFinite(Number(options.after)) ? Number(options.after) : undefined,
  }
  const limit = options.limit === undefined ? 200 : Math.max(0, Math.floor(Number(options.limit) || 0))
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0))
  return { filter, limit, offset }
}

/**
 * 读取时间线，可按天（day / from..to）、类型（kind / kinds）、任务、会话、游标过滤。
 * 返回 { events, total, latestSeq, path }；events 按追加顺序，total 是过滤后总数。
 */
export async function readTimeline(options = {}) {
  const file = options.path ?? timelinePath(options.root)
  const { filter, limit, offset } = buildFilter(options)
  const events = (await readLines(file)).filter((event) => matches(event, filter))
  return {
    events: events.slice(offset, offset + limit),
    total: events.length,
    latestSeq: events.length ? events[events.length - 1].seq : 0,
    path: file,
  }
}

/** 最近 N 天的起止日期（按 UTC 日期，与事件 day 一致）。 */
export function lastDaysRange(days, now = nowIso) {
  const n = Math.min(365, Math.max(1, Math.floor(Number(days) || 1)))
  const end = new Date(now())
  const start = new Date(end.getTime() - (n - 1) * 86400_000)
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) }
}

/**
 * 机械摘要：按类型与按天计数、涉及的任务，以及可回放的关键事件（error/decision/task-*）。
 * 不调模型、不读外部服务，供周报与 pdsh_digest 直接复用。
 */
export async function timelineDigest(options = {}) {
  const file = options.path ?? timelinePath(options.root)
  const { filter, limit } = buildFilter(options)
  let effective = filter
  if (options.lastDays && !filter.day && !filter.from && !filter.to) {
    effective = { ...filter, ...lastDaysRange(options.lastDays) }
  }
  const all = (await readLines(file)).filter((event) => matches(event, effective))
  const byKind = {}
  const byDay = {}
  const tasks = new Set()
  for (const event of all) {
    byKind[event.kind] = (byKind[event.kind] ?? 0) + 1
    byDay[event.day] = (byDay[event.day] ?? 0) + 1
    if (event.task) tasks.add(event.task)
  }
  const highlights = all
    .filter((e) => e.kind === 'error' || e.kind === 'decision' || e.kind.startsWith('task-'))
    .slice(-Math.min(20, limit || 20))
  const range = effective.day
    ? { day: effective.day }
    : { from: effective.from || (all[0]?.day ?? ''), to: effective.to || (all.at(-1)?.day ?? '') }
  const lines = [
    effective.day ? `# 时间线摘要 ${effective.day}` : `# 时间线摘要 ${range.from}..${range.to}`,
    `共 ${all.length} 条事件；类型：${Object.entries(byKind).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join('、') || '无'}`,
    `涉及任务：${[...tasks].sort().join('、') || '无'}`,
  ]
  for (const event of highlights) lines.push(`- ${event.at} [${event.kind}] ${event.summary}`)
  return {
    range,
    total: all.length,
    byKind,
    byDay,
    tasks: [...tasks].sort(),
    highlights,
    text: lines.join('\n'),
    path: file,
  }
}
